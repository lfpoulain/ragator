import type { Pool } from 'pg';
import { COMMENT_LABEL_QUESTIONS, COMMENT_LABELS, COMMENT_LABELS_VERSION, commentState, type CommentLabel } from '../prompts/comment-labels.js';
import { ModelSettingsChangedError } from '../providers/configured-fetch.js';
import type { Decider } from '../providers/judge.js';
import { AccountRefusedError } from '../providers/retry.js';
import { mapConcurrent } from './concurrent.js';

/**
 * Étiquetage des commentaires par le modèle de décision : pour chaque commentaire sans étiquettes, un appel
 * qui pose toutes les questions de `comment-labels.ts` et rend une probabilité par question. Les
 * probabilités sont gardées telles quelles (`comments.labels`) ; le seuil se choisit à la lecture.
 *
 * L'état des lignes fait foi, comme pour l'enrichissement et les vecteurs : chaque lot est écrit dès qu'il
 * est décidé, une interruption reprend là où elle s'est arrêtée, et un commentaire modifié entre-temps
 * n'est pas écrit. Un refus du compte (crédit épuisé, clé refusée) arrête tout au premier appel.
 */

export type CommentLabels = Record<CommentLabel, number>;

export interface LabelOptions {
  /** Commentaires traités au plus dans cet appel (reprise par simple relance). */
  maxComments?: number;
  onProgress?: (line: string) => void;
}

export interface LabelResult {
  labeled: number;
  /** Commentaires dont la décision a échoué : repris à la prochaine mise à jour. */
  failed: number;
  pending: number;
  /** Coût facturé par le fournisseur pour cet appel, en dollars (0 quand il ne le communique pas). */
  cost: number;
  refused: AccountRefusedError | null;
}

const LOCK = "hashtext('ragator:comment-labels')";
/** Décisions lues et écrites par lot, en multiple du nombre de décisions simultanées. */
const BATCHES_PER_WRITE = 8;

const round = (p: number) => Math.round(p * 1000) / 1000;

export async function pendingLabels(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM comments WHERE labels IS NULL');
  return Number(rows[0]?.n ?? 0);
}

export async function labelPending(pool: Pool, decider: Decider, options: LabelOptions = {}): Promise<LabelResult> {
  const lockClient = await pool.connect();
  try {
    const { rows: lock } = await lockClient.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${LOCK}) AS locked`);
    if (!lock[0]?.locked) throw new Error('un autre étiquetage des commentaires est déjà en cours');

    // Questions changées depuis le dernier étiquetage : les anciennes probabilités ne répondent plus aux mêmes questions.
    await pool.query(
      'UPDATE comments SET labels = NULL, labels_version = NULL, labels_model = NULL WHERE labels IS NOT NULL AND labels_version <> $1',
      [COMMENT_LABELS_VERSION],
    );

    const result: LabelResult = { labeled: 0, failed: 0, pending: 0, cost: 0, refused: null };
    const costBefore = decider.usage.cost;
    const batchSize = Math.max(1, decider.parallel) * BATCHES_PER_WRITE;
    let changed: ModelSettingsChangedError | undefined;
    let lastId = '0';
    let seen = 0;

    for (;;) {
      const room = options.maxComments === undefined ? batchSize : Math.min(batchSize, options.maxComments - seen);
      if (room <= 0) break;
      // Par identifiant croissant : un commentaire en échec n'est essayé qu'une fois par passage.
      const { rows: batch } = await pool.query<{ id: string; text: string; embed_hash: string; title: string; parent_text: string | null }>(
        `SELECT c.id, c.text, c.embed_hash, v.title, p.text AS parent_text
         FROM comments c
         JOIN videos v USING (video_id)
         LEFT JOIN comments p ON p.comment_id = c.parent_id
         WHERE c.labels IS NULL AND c.id > $1
         ORDER BY c.id
         LIMIT $2`,
        [lastId, room],
      );
      if (batch.length === 0) break;
      lastId = batch.at(-1)!.id;
      seen += batch.length;

      const decided = await mapConcurrent(batch, Math.max(1, decider.parallel), async (comment): Promise<CommentLabels | null> => {
        if (result.refused || changed) return null;
        // Rien à lire : aucune étiquette, sans appel.
        if (comment.text.trim() === '') return Object.fromEntries(COMMENT_LABELS.map((label) => [label, 0])) as CommentLabels;
        try {
          const probabilities = await decider.decide(commentState(comment.title, comment.parent_text, comment.text), COMMENT_LABEL_QUESTIONS);
          return Object.fromEntries(COMMENT_LABELS.map((label) => [label, round(probabilities[label]!)])) as CommentLabels;
        } catch (err) {
          if (err instanceof ModelSettingsChangedError) changed = err;
          else if (err instanceof AccountRefusedError) {
            if (!result.refused) options.onProgress?.(`étiquetage arrêté : ${err.message}`);
            result.refused ??= err;
          } else {
            result.failed += 1;
            if (result.failed <= 3) options.onProgress?.(`échec d’une décision : ${err instanceof Error ? err.message : String(err)}`);
          }
          return null;
        }
      });

      const written = batch.flatMap((comment, index) => (decided[index] ? [{ comment, labels: decided[index]! }] : []));
      if (written.length > 0) {
        const update = await pool.query(
          `UPDATE comments c SET labels = x.labels::jsonb, labels_version = $4, labels_model = $5
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS x(id, embed_hash, labels)
           WHERE c.id = x.id AND c.embed_hash = x.embed_hash AND c.labels IS NULL`,
          [
            written.map((w) => w.comment.id),
            written.map((w) => w.comment.embed_hash),
            written.map((w) => JSON.stringify(w.labels)),
            COMMENT_LABELS_VERSION,
            decider.model,
          ],
        );
        result.labeled += update.rowCount ?? 0;
        options.onProgress?.(`${result.labeled} commentaire(s) étiqueté(s)`);
      }
      if (result.refused || changed) break;
      // Un lot entier en échec : le fournisseur ne répond plus, inutile d'essayer les suivants un par un.
      if (written.length === 0) {
        options.onProgress?.('étiquetage interrompu : aucune décision n’aboutit');
        break;
      }
    }

    result.cost = decider.usage.cost - costBefore;
    result.pending = await pendingLabels(pool);
    if (changed) throw changed;
    return result;
  } finally {
    await lockClient.query(`SELECT pg_advisory_unlock(${LOCK})`).catch(() => {});
    lockClient.release();
  }
}
