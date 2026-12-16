import type { Pool } from 'pg';
import { getConfig } from '../config.js';
import { embeddingFromConfig, type EmbeddingClient } from '../providers/embedding.js';
import type { LlmClient } from '../providers/llm.js';
import { AccountRefusedError } from '../providers/retry.js';
import { embedPending } from './embed.js';
import { enrichPending } from './enrich.js';
import { ingestPaths } from './ingest.js';
import { ingestCommentsPaths } from './comments.js';
import { labelPending, pendingLabels } from './comments-label.js';
import { deciderFromConfig, type Decider } from '../providers/judge.js';
import { stats } from './stats.js';

export interface UpdateReport {
  state: 'done' | 'partial' | 'error';
  /** Fichiers nouveaux ou modifiés, ingérés. */
  ingested: string[];
  failures: Array<{ file: string; error: string }>;
  /**
   * Fichiers de commentaires ingérés (`comments--<id>.json`) : vidéos touchées, commentaires ajoutés, modifiés
   * et retirés ; `waiting` : fichiers dont la vidéo n'est pas encore dans le corpus.
   */
  comments: { videos: number; added: number; edited: number; removed: number; waiting: number };
  /** Blocs de 30 s enrichis (0 sans LLM). */
  enriched: number;
  /** Vecteurs calculés (entrées et blocs). */
  embedded: number;
  /** Commentaires étiquetés par le modèle de décision. */
  labeled: number;
  /** Étapes sautées ou incomplètes, à relancer. */
  notes: string[];
  /** Premier refus du compte (crédit épuisé, clé refusée) : la mise à jour est en échec tant qu'il dure. */
  refused: AccountRefusedError | null;
}

/** « 3 vidéo(s), 12 ajouté(s), 1 modifié(s), 2 retiré(s) » : le bilan des commentaires d'une mise à jour. */
export function commentsSummary(comments: UpdateReport['comments']): string {
  return `${comments.videos} vidéo(s), ${comments.added} ajouté(s), ${comments.edited} modifié(s), ${comments.removed} retiré(s)`;
}

/**
 * Mise à jour complète du corpus en une commande : ingestion idempotente du
 * dossier, vidéos puis commentaires (seuls les fichiers nouveaux ou modifiés
 * sont réécrits), puis enrichissement des blocs par le LLM, puis vecteurs
 * manquants, puis étiquettes des commentaires par le modèle de décision. L'ordre évite
 * d'encoder deux fois un bloc : l'enrichissement efface son vecteur. Chaque
 * étape reprend ce qui reste ; une étape indisponible est notée, pas bloquante.
 * Un refus du compte (crédit épuisé, clé refusée) arrête l'étape en cours et
 * remonte dans `refused` : rien ne s'écrira avant une action humaine.
 */
export async function updateCorpus(
  pool: Pool,
  options: {
    dir?: string;
    llm: LlmClient | null;
    /** Encodeur des vecteurs ; défaut : configuration (mode local ou OpenRouter), `null` : étape sautée. */
    embedder?: EmbeddingClient | null;
    /** Modèle de décision qui étiquette les commentaires ; défaut : le juge configuré, `null` : étape sautée. */
    decider?: Decider | null;
    log?: (line: string) => void;
  },
): Promise<UpdateReport> {
  const log = options.log ?? (() => {});
  const config = getConfig();
  const report: UpdateReport = { state: 'done', ingested: [], failures: [], comments: { videos: 0, added: 0, edited: 0, removed: 0, waiting: 0 }, enriched: 0, embedded: 0, labeled: 0, notes: [], refused: null };
  const partial = (note: string) => {
    report.state = 'partial';
    report.notes.push(note);
  };

  const dir = options.dir ?? config.corpusDir;
  const ingest = await ingestPaths(pool, [dir]);
  report.ingested = ingest.results.filter((r) => r.status === 'ingested').map((r) => r.videoId);
  report.failures = ingest.failures;
  if (report.ingested.length > 0) log(`ingestion : ${report.ingested.length} vidéo(s) nouvelle(s) ou modifiée(s)`);
  for (const failure of ingest.failures) log(`ÉCHEC ${failure.file} : ${failure.error}`);

  // Après les vidéos : un fichier de commentaires attend que sa vidéo soit dans le corpus.
  const comments = await ingestCommentsPaths(pool, [dir]);
  for (const result of comments.results) {
    if (result.status === 'waiting') report.comments.waiting += 1;
    if (result.status !== 'ingested') continue;
    report.comments.videos += 1;
    report.comments.added += result.added;
    report.comments.edited += result.edited;
    report.comments.removed += result.removed;
  }
  report.failures.push(...comments.failures);
  for (const failure of comments.failures) log(`ÉCHEC ${failure.file} : ${failure.error}`);
  if (report.comments.videos > 0) log(`commentaires : ${commentsSummary(report.comments)}`);
  if (report.comments.waiting > 0) {
    report.notes.push(`commentaires : ${report.comments.waiting} fichier(s) en attente de leur vidéo`);
  }

  if (options.llm && (await options.llm.available())) {
    const enrich = await enrichPending(pool, options.llm, { onProgress: log });
    report.enriched = enrich.chunks;
    if (enrich.refused) {
      report.refused = enrich.refused;
      report.notes.push(`enrichissement arrêté : ${enrich.refused.message}`);
    }
    if (enrich.failedGroups || enrich.pendingChunks) {
      partial(`enrichissement : ${enrich.pendingChunks} bloc(s) en attente, ${enrich.failedGroups} groupe(s) en échec`);
    }
  } else if (options.llm) {
    const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM chunks WHERE enrichment IS NULL');
    const pending = Number(rows[0]!.n);
    if (pending) partial(`LLM indisponible : ${pending} bloc(s) à enrichir`);
  } else {
    report.notes.push('enrichissement sauté : aucun LLM disponible');
  }

  const embedder = options.embedder === undefined ? embeddingFromConfig(pool) : options.embedder;
  if (embedder) {
    try {
      log('vecteurs : textes manquants, puis index vectoriels s’ils manquent (plusieurs minutes pour un corpus complet)');
      const embed = await embedPending(pool, { embedder });
      report.embedded = embed.embedded;
      if (embed.vectorIndexCreated) log('index vectoriels construits');
      if (!embed.complete) partial(`vecteurs : ${embed.pending} en attente`);
    } catch (err) {
      if (err instanceof AccountRefusedError) {
        report.refused ??= err;
        report.notes.push(`vecteurs arrêtés : ${err.message}`);
      } else {
        const { data } = await stats(pool);
        partial(`vecteurs : ${data.embeddings.pending} en attente — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    report.notes.push('vecteurs sautés : aucun encodeur (mode à choisir dans Réglages)');
  }
  // En dernier : la recherche (vecteurs) n'attend pas les étiquettes, qui ne servent qu'aux filtres et aux comptes.
  const toLabel = await pendingLabels(pool);
  if (toLabel > 0) {
    const decider = options.decider === undefined ? deciderFromConfig(pool) : options.decider;
    if (decider) {
      log(`étiquettes : ${toLabel} commentaire(s) à étiqueter par le modèle de décision`);
      const labels = await labelPending(pool, decider, { onProgress: log });
      report.labeled = labels.labeled;
      if (labels.cost > 0) log(`étiquettes : ${labels.cost.toFixed(4)} $ facturés`);
      if (labels.refused) {
        report.refused ??= labels.refused;
        report.notes.push(`étiquettes arrêtées : ${labels.refused.message}`);
      } else if (labels.pending > 0) {
        partial(`étiquettes : ${labels.pending} commentaire(s) en attente, ${labels.failed} décision(s) en échec`);
      }
    } else {
      report.notes.push(`étiquettes sautées : aucun modèle de décision (${toLabel} commentaire(s) en attente)`);
    }
  }
  if (report.refused || report.failures.length > 0) report.state = 'error';
  return report;
}
