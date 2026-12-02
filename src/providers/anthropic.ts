import Anthropic from '@anthropic-ai/sdk';
import type { ModelFetch } from './configured-fetch.js';
import type { ChatOptions, LlmClient, LlmUsage } from './llm.js';
import { accountRefusal } from './retry.js';

/**
 * Réponses par l'API d'Anthropic (SDK officiel `@anthropic-ai/sdk`), au même contrat que les autres
 * fournisseurs : un message système, un message utilisateur, une sortie JSON contrainte par un schéma.
 *
 * Différences avec l'API au format OpenAI, traitées ici pour que le reste du code les ignore :
 * - la réflexion ne se coupe pas sur les modèles récents : l'effort `low` en tient lieu, et `max_tokens`
 *   (qui compte aussi la réflexion) reçoit une marge au-dessus de la longueur demandée ;
 * - `temperature` n'est plus acceptée : elle n'est pas transmise ;
 * - les schémas sont compilés puis gardés 24 h : une liste fermée d'identifiants propre à chaque question
 *   ferait recompiler à chaque appel. Elle est retirée (voir `portableSchema`) ; le code valide déjà chaque
 *   identifiant rendu ;
 * - un refus de sécurité (`stop_reason: "refusal"`) est repris par le modèle de repli du serveur quand le
 *   modèle le permet (`fallbacks: "default"`).
 */

const API_URL = 'https://api.anthropic.com';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';
/** Marge de sortie pour la réflexion, au-dessus de la longueur de réponse demandée. */
const THINKING_HEADROOM_TOKENS = 3000;
const AVAILABLE_TTL_MS = 5 * 60_000;
/** Modèles qui acceptent le repli côté serveur sur refus ; ailleurs le paramètre n'est pas envoyé. */
const SERVER_FALLBACK = /^claude-(?:fable-5-[12]|opus-5(?:-5)?|sonnet-5-5)$/;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Au-delà, une liste fermée est propre à la requête (identifiants de sources), pas au schéma. */
const MAX_PORTABLE_ENUM = 24;
const UNSUPPORTED_KEYWORDS = new Set(['minItems', 'maxItems', 'pattern', 'minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength']);

/** Schéma accepté par les sorties structurées d'Anthropic, et stable d'une requête à l'autre. */
export function portableSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portableSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) continue;
    if (key === 'enum' && Array.isArray(value) && value.length > MAX_PORTABLE_ENUM) continue;
    out[key] = portableSchema(value);
  }
  // « type: [a, b] » s'écrit en alternatives.
  if (Array.isArray(out.type)) {
    const { type, ...rest } = out;
    return { anyOf: (type as unknown[]).map((t) => ({ ...rest, type: t })) };
  }
  return out;
}

export function createAnthropicClient(
  model: string,
  apiKey: string,
  options: { timeoutMs?: number; request?: ModelFetch } = {},
): LlmClient {
  const { request } = options;
  const client = new Anthropic({
    apiKey,
    timeout: options.timeoutMs ?? 120_000,
    maxRetries: 2,
    // Même garde que les autres fournisseurs : la destination est revérifiée à chaque envoi.
    ...(request ? { fetch: (url: string | URL | Request, init?: RequestInit) => request(url instanceof Request ? url.url : String(url), init ?? {}) } : {}),
  });
  const usage: LlmUsage = { calls: 0, input: 0, cachedInput: 0, output: 0, cost: 0 };
  let availableUntil = 0;
  const withFallback = SERVER_FALLBACK.test(model);
  return {
    model,
    usage,
    async chat(system: string, user: string, chatOptions: ChatOptions = {}) {
      let response: Anthropic.Beta.BetaMessage;
      try {
        response = await client.beta.messages.create({
          model,
          max_tokens: (chatOptions.maxTokens ?? 800) + THINKING_HEADROOM_TOKENS,
          system,
          messages: [{ role: 'user', content: user }],
          output_config: {
            effort: 'low',
            ...(chatOptions.jsonSchema ? { format: { type: 'json_schema' as const, schema: portableSchema(chatOptions.jsonSchema.schema) as Record<string, unknown> } } : {}),
          },
          ...(withFallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
        });
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
          throw accountRefusal(401, API_URL, err.message) ?? err;
        }
        if (err instanceof Anthropic.APIError) throw new Error(`LLM HTTP ${err.status ?? '?'} : ${err.message.slice(0, 200)}`);
        throw err;
      }
      usage.calls += 1;
      usage.input += response.usage.input_tokens + (response.usage.cache_read_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0);
      usage.cachedInput += response.usage.cache_read_input_tokens ?? 0;
      usage.output += response.usage.output_tokens;
      // Toute la chaîne de repli a refusé : hors schéma, signalé à part comme chez les autres fournisseurs.
      if (response.stop_reason === 'refusal') {
        throw new Error(`LLM : refus du modèle (${response.stop_details?.category ?? 'sans catégorie'})`);
      }
      const text = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('').trim();
      if (!text) throw new Error('LLM : réponse sans contenu texte');
      return text;
    },
    async available() {
      if (Date.now() < availableUntil) return true;
      try {
        await client.models.retrieve(model);
        availableUntil = Date.now() + AVAILABLE_TTL_MS;
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Vérifie une clé Anthropic avant de l'enregistrer : `null` si elle est acceptée, sinon la raison du refus. */
export async function checkAnthropicKey(apiKey: string): Promise<string | null> {
  try {
    await new Anthropic({ apiKey, timeout: 10_000, maxRetries: 0 }).models.list({ limit: 1 });
    return null;
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return 'clé refusée par Anthropic';
    return `Anthropic injoignable : ${err instanceof Error ? err.message : String(err)}`;
  }
}
