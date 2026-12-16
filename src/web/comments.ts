import type { Pool } from 'pg';
import { resolveCollection } from '../core/collections.js';
import {
  chercherCommentaires,
  compterCommentaires,
  type CommentCounts,
  type CommentSearchData,
  type CommentSearchInput,
  type CommentSort,
} from '../core/comments-search.js';
import { tokenizeText } from '../norm/normalize.js';
import { contentTokens } from '../norm/stopwords.js';
import { COMMENT_LABELS, type CommentLabel } from '../prompts/comment-labels.js';
import type { EmbeddingClient } from '../providers/embedding.js';

/**
 * Onglet « Commentaires » de l'interface : une recherche (classée ou triée) et, pour les mêmes filtres, le
 * décompte par étiquette. Réservé à l'interface principale : aucune route d'invité n'y mène.
 */

const MAX_QUERY_CHARS = 500;
const SORTS: readonly CommentSort[] = ['relevance', 'recent', 'likes'];
const text = (value: unknown, max = 200): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** Filtres lus dans le corps de la requête ; une valeur inattendue est une erreur, jamais ignorée en silence. */
export async function commentsInput(pool: Pool, body: unknown): Promise<CommentSearchInput> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('filtres attendus');
  const raw = body as Record<string, unknown>;
  const input: CommentSearchInput = {};
  const query = text(raw.query, MAX_QUERY_CHARS);
  if (query) input.query = query;
  if (raw.sort !== undefined && raw.sort !== '') {
    if (!SORTS.includes(raw.sort as CommentSort)) throw new Error('tri inconnu');
    input.sort = raw.sort as CommentSort;
  }
  if (raw.from !== undefined && raw.from !== '') {
    if (raw.from !== 'viewers' && raw.from !== 'channel') throw new Error('origine inconnue');
    input.from = raw.from;
  }
  const author = text(raw.author);
  if (author) input.author = author;
  const videoId = text(raw.videoId);
  if (videoId) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error('identifiant de vidéo invalide');
    input.videoId = videoId;
  }
  const collection = text(raw.collection);
  if (collection) input.collection = await resolveCollection(pool, collection);
  if (raw.labels !== undefined) {
    if (!Array.isArray(raw.labels) || raw.labels.some((label) => !COMMENT_LABELS.includes(label as CommentLabel))) throw new Error('étiquette inconnue');
    if (raw.labels.length > 0) input.labels = raw.labels as CommentLabel[];
  }
  if (raw.labelThreshold !== undefined) {
    if (typeof raw.labelThreshold !== 'number' || !Number.isFinite(raw.labelThreshold)) throw new Error('seuil invalide');
    input.labelThreshold = raw.labelThreshold;
  }
  const from = text(raw.dateFrom, 10);
  const to = text(raw.dateTo, 10);
  if (from || to) input.dateRange = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1) throw new Error('limite invalide');
    input.limit = raw.limit;
  }
  return input;
}

export interface CommentsAnswer {
  search: CommentSearchData;
  /**
   * Décompte pour les mêmes filtres ; avec une question, parmi les commentaires qui en portent tous les mots.
   * `null` quand la question n'a aucun mot à compter (seulement des mots vides).
   */
  counts: CommentCounts | null;
}

export async function answerComments(pool: Pool, body: unknown, options: { embedder?: EmbeddingClient | null } = {}): Promise<CommentsAnswer> {
  const input = await commentsInput(pool, body);
  const { sort: _sort, limit: _limit, ...filters } = input;
  const countable = !input.query || contentTokens(tokenizeText(input.query).tokens).length > 0;
  const [search, counts] = await Promise.all([
    chercherCommentaires(pool, input, options),
    countable ? compterCommentaires(pool, filters) : null,
  ]);
  return { search: search.data, counts: counts?.data ?? null };
}
