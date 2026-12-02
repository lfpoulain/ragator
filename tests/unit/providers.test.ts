import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { portableSchema } from '../../src/providers/anthropic.js';
import { openAiJudge } from '../../src/providers/judge.js';

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe('fournisseur par rôle', () => {
  it('chaque rôle suit le mode, sauf réglage contraire', () => {
    const base = loadConfig(env({ OPENROUTER_API_KEY: 'or' }), {});
    expect(base.providers).toEqual({ llm: 'openrouter', judge: 'openrouter', embedding: 'openrouter' });
    expect(base.llm).toMatchObject({ api: 'openai', model: 'openai/gpt-6-luna' });
    expect(base.judge).toMatchObject({ kind: 'jev', label: 'd1.3-ultra', model: 'liquid/d1.3-ultra', threshold: 0.3 });
  });

  it('OpenAI sert les réponses et le juge ; les vecteurs restent ceux du mode', () => {
    const config = loadConfig(env({ OPENROUTER_API_KEY: 'or', OPENAI_API_KEY: 'oa' }), { llmProvider: 'openai', judgeProvider: 'openai' });
    expect(config.llm).toMatchObject({ api: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oa', model: 'gpt-6-luna' });
    expect(config.judge).toMatchObject({ kind: 'openai', model: 'gpt-6-luna', apiKey: 'oa' });
    expect(config.embedding).toMatchObject({ apiKey: 'or', model: 'perplexity/pplx-embed-v1-4b' });
  });

  it('Anthropic sert les réponses ; le juge vient d’OpenAI, d’OpenRouter (modèle au choix) ou de la machine', () => {
    const keys = env({ OPENROUTER_API_KEY: 'or', OPENAI_API_KEY: 'oa', ANTHROPIC_API_KEY: 'an' });
    const claude = loadConfig(keys, { llmProvider: 'anthropic' });
    expect(claude.llm).toMatchObject({ api: 'anthropic', apiKey: 'an', model: 'claude-haiku-5-5', speculate: false });
    expect(claude.judge?.kind).toBe('jev');
    expect(loadConfig(keys, { llmProvider: 'anthropic', judgeProvider: 'openai' }).judge?.kind).toBe('openai');
    expect(loadConfig(keys, { llmProvider: 'anthropic', judgeProvider: 'local', embeddingProvider: 'local' })).toMatchObject({
      judge: { kind: 'local', threshold: 0.4 }, embedding: { apiKey: 'local' } });
    expect(loadConfig(keys, { llmProvider: 'anthropic', judgeModel: 'liquid/d1.2' }).judge).toMatchObject({ model: 'liquid/d1.2', label: 'd1.2' });
    expect(loadConfig(keys, { llmProvider: 'anthropic', anthropicModel: 'claude-haiku-5-5' }).llm?.model).toBe('claude-haiku-5-5');
  });

  it('sans la clé de son fournisseur, un rôle n’a pas de modèle ; les autres restent servis', () => {
    const config = loadConfig(env({ OPENROUTER_API_KEY: 'or' }), { llmProvider: 'anthropic' });
    expect(config.llm).toBeNull();
    expect(config.judge).not.toBeNull();
    // Mode local : aucune clé demandée, même si une clé distante traîne dans l'environnement.
    expect(loadConfig(env({ RAGATOR_MODE: 'local' }), {}).llm).toMatchObject({ apiKey: 'local' });
    expect(() => loadConfig(env({ RAGATOR_LLM_PROVIDER: 'mistral' }), {})).toThrow('RAGATOR_LLM_PROVIDER');
  });
});

describe('juge par l’API Decisions d’OpenAI', () => {
  const judgeWith = (answer: unknown, seen: Array<{ url: string; body: Record<string, unknown> }> = []) => openAiJudge({
    baseUrl: 'https://api.openai.com/v1', apiKey: 'oa', model: 'gpt-6-luna', retryDelaysMs: [],
    request: async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ model: 'gpt-6-luna', answers: [answer], usage: { input_tokens: 10 } }), { status: 200 });
    },
  });

  it('pose une question « predicate » par vidéo et lit sa probabilité', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const judge = judgeWith({ type: 'predicate', name: 'decision', probability: 0.82 }, seen);
    expect(await judge.judge('Quand peignent-ils ?', [{ title: 'Le meuble', text: 'On peint le meuble en blanc.' }])).toEqual([0.82]);
    expect(seen[0]!.url).toBe('https://api.openai.com/v1/decisions');
    expect(seen[0]!.body).toMatchObject({ model: 'gpt-6-luna', questions: [{ type: 'predicate', name: 'decision' }] });
    expect(String(seen[0]!.body.input)).toContain('question: Quand peignent-ils ?');
  });

  it('une question refusée garde la vidéo « à vérifier » ; une réponse sans probabilité est une erreur', async () => {
    expect(await judgeWith({ type: 'refusal', name: 'decision' }).judge('q', [{ title: 't', text: 'x' }])).toEqual([0.45]);
    await expect(judgeWith({ type: 'choice' }).judge('q', [{ title: 't', text: 'x' }])).rejects.toThrow('sans probabilité');
  });
});

describe('schéma envoyé à Anthropic', () => {
  it('retire les contraintes non prises en charge et les listes fermées propres à une requête', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `s${i + 1}`);
    const schema = { type: 'object', additionalProperties: false, required: ['claims'], properties: {
      nature: { type: 'string', enum: ['sujet', 'en_passant'] },
      preuve: { type: ['string', 'null'] },
      claims: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: ids, pattern: '^\\S+$' } },
    } };
    expect(portableSchema(schema)).toEqual({ type: 'object', additionalProperties: false, required: ['claims'], properties: {
      nature: { type: 'string', enum: ['sujet', 'en_passant'] },
      preuve: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      claims: { type: 'array', items: { type: 'string' } },
    } });
    // Le schéma d'origine n'est pas modifié : il sert aussi aux autres fournisseurs.
    expect(schema.properties.claims.minItems).toBe(1);
  });
});

describe('réglages de comportement : l’interface l’emporte sur la variable', () => {
  it('seuil du juge, agent en tête et quota des invités', async () => {
    const { agentLeadsSetting, guestHourlySetting, setStoredSettings, DEFAULT_GUEST_HOURLY } = await import('../../src/config.js');
    const env = { OPENROUTER_API_KEY: 'sk-or-test', RAGATOR_MODE: 'openrouter', JUDGE_THRESHOLD: '0.2' } as NodeJS.ProcessEnv;
    expect(loadConfig(env, {}).judge?.threshold).toBe(0.2);
    expect(loadConfig(env, { judgeThreshold: '0.55' }).judge?.threshold).toBe(0.55);
    try {
      setStoredSettings({});
      expect(agentLeadsSetting({})).toBe(false);
      expect(agentLeadsSetting({ RAGATOR_AGENT_PLAN: '1' })).toBe(true);
      expect(guestHourlySetting({})).toBe(DEFAULT_GUEST_HOURLY);
      expect(guestHourlySetting({ RAGATOR_GUEST_HOURLY: '12' })).toBe(12);
      setStoredSettings({ agentLeads: '0', guestHourly: '5' });
      expect(agentLeadsSetting({ RAGATOR_AGENT_PLAN: '1' })).toBe(false);
      expect(guestHourlySetting({ RAGATOR_GUEST_HOURLY: '12' })).toBe(5);
      setStoredSettings({ agentLeads: '1' });
      expect(agentLeadsSetting({})).toBe(true);
    } finally {
      setStoredSettings({});
    }
  });
});
