import type { Pool } from 'pg';
import { getMetaString } from '../db/meta.js';
import { readSnapshot, type Db } from '../db/pool.js';
import { tokenizeText } from '../norm/normalize.js';
import { contentTokens } from '../norm/stopwords.js';
import { embeddingFromConfig, vectorLiteral, type EmbeddingClient } from '../providers/embedding.js';
import { collectionSql, dateRangeSql } from './filters.js';
import type { DateRange } from './page.js';
import { LEXICAL_WITHOUT_ENCODER, rrf } from './search.js';
import { COMMENT_LABELS, type CommentLabel } from '../prompts/comment-labels.js';
import type { CommentLabels } from './comments-label.js';

/**
 * Recherche dans les commentaires YouTube des vidéos du corpus (`comments`, migration 0013) : mêmes
 * moyens que la recherche des vidéos — BM25 pour les mots, vecteurs pour le sens, fusion RRF — sur un
 * corpus à part. Un commentaire est la parole d'un spectateur (ou une réponse de la chaîne) : il dit ce
 * que les gens écrivent sous une vidéo, jamais ce que la vidéo dit ou montre.
 *
 * Sans question, c'est une liste filtrée et triée (les plus récents, les plus aimés) avec son compte exact.
 */

export type CommentSort = 'relevance' | 'recent' | 'likes';

export interface CommentSearchInput {
  /** Question ou mots cherchés. Absente : liste triée des commentaires qui passent les filtres. */
  query?: string;
  /** Collection (chaîne) des vidéos. */
  collection?: string;
  videoId?: string;
  /** Pseudo (avec ou sans « @ », casse indifférente) ou identifiant de chaîne de l'auteur. */
  author?: string;
  /** Qui a écrit : les spectateurs, ou la chaîne qui a publié la vidéo. Absent : tous. */
  from?: 'viewers' | 'channel';
  /** Dates de publication des commentaires, AAAA-MM-JJ, bornes comprises. */
  dateRange?: DateRange;
  /**
   * Étiquettes exigées, toutes à la fois (`comments.labels`, posées par le modèle de décision) : seuls les
   * commentaires étiquetés dont la probabilité atteint le seuil pour chacune.
   */
  labels?: CommentLabel[];
  /** Seuil de probabilité d'une étiquette, de 0,05 à 0,95 (défaut 0,5). */
  labelThreshold?: number;
  /** Défaut : `relevance` avec une question, `recent` sans. */
  sort?: CommentSort;
  /** Défaut 20, 50 au plus. */
  limit?: number;
}

export interface CommentHit {
  commentId: string;
  videoId: string;
  videoTitle: string;
  collection: string;
  /** Lien vers le commentaire sous sa vidéo. */
  url: string;
  author: string;
  authorChannelId: string | null;
  byChannelOwner: boolean;
  text: string;
  likes: number;
  publishedAt: string;
  /** Probabilité de chaque étiquette ; `null` tant que le commentaire n'est pas étiqueté. */
  labels: CommentLabels | null;
  /** Pour une réponse : le commentaire de tête de son fil. */
  parent: { commentId: string; author: string; text: string } | null;
  /** Réponses du fil de ce commentaire, et parmi elles celles de la chaîne. */
  replies: number;
  channelReplies: Array<{ commentId: string; text: string; publishedAt: string }>;
  /** Liste qui l'a trouvé : les mots, le sens, ou les deux ; `null` pour une liste triée. */
  matched: 'mots' | 'sens' | 'mots et sens' | null;
  /** Score de fusion : un classement relatif, jamais une confiance. */
  score: number | null;
}

export interface CommentSearchData {
  comments: CommentHit[];
  /** Liste triée : nombre exact de commentaires qui passent les filtres. `null` pour une recherche classée. */
  matching: number | null;
  degraded: boolean;
  degradedReason: string | null;
  candidates: { lexical: number; semantic: number };
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const CANDIDATES = 200;
export const DEFAULT_LABEL_THRESHOLD = 0.5;

/** Seuil d'étiquette demandé, ramené entre 0,05 et 0,95. */
export function labelThreshold(value: number | undefined): number {
  return Number.isFinite(value) ? Math.min(0.95, Math.max(0.05, value!)) : DEFAULT_LABEL_THRESHOLD;
}

/** Condition SQL « le commentaire `c` porte cette étiquette » ; le seuil est le paramètre `thresholdParam`. */
// En `numeric` des deux côtés : en réel simple, 0,95 enregistré passerait sous un seuil de 0,95.
const hasLabel = (label: CommentLabel, thresholdParam: number) => `(c.labels->>'${label}')::numeric >= $${thresholdParam}::numeric`;
/**
 * Poids par liste de la recherche des vidéos : 40 pour les mots, 30 pour une liste de sens (elle en a deux,
 * ici une seule). À rang égal, un commentaire qui porte les mots passe donc devant un commentaire seulement
 * proche par le sens. Repris tels quels, pas encore mesurés sur de vrais commentaires.
 */
const LEXICAL_WEIGHT = 40;
const SEMANTIC_WEIGHT = 30;

export function commentLink(videoId: string, commentId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}&lc=${encodeURIComponent(commentId)}`;
}

/** Filtres sur le commentaire `c` et sa vidéo `v` ; complète `params`. */
function filterSql(input: CommentSearchInput, params: unknown[]): string {
  const clauses = [collectionSql(input.collection, params)];
  if (input.videoId) {
    params.push(input.videoId);
    clauses.push(`AND c.video_id = $${params.length}`);
  }
  if (input.author?.trim()) {
    params.push(input.author.trim());
    clauses.push(`AND (c.author_channel_id = $${params.length} OR lower(ltrim(c.author, '@')) = lower(ltrim($${params.length}, '@')))`);
  }
  if (input.from) clauses.push(`AND c.by_channel_owner = ${input.from === 'channel' ? 'true' : 'false'}`);
  const labels = [...new Set(input.labels ?? [])];
  if (labels.some((label) => !COMMENT_LABELS.includes(label))) throw new Error(`étiquette inconnue (attendu : ${COMMENT_LABELS.join(', ')})`);
  if (labels.length > 0) {
    params.push(labelThreshold(input.labelThreshold));
    for (const label of labels) clauses.push(`AND ${hasLabel(label, params.length)}`);
  }
  // `dateRangeSql` valide les bornes et compare des jours : le jour (UTC) du commentaire prend la place de la date de la vidéo.
  clauses.push(dateRangeSql(input.dateRange, params, 'c').replaceAll('c.published_at', "(c.published_at AT TIME ZONE 'UTC')::date"));
  return clauses.join(' ');
}

/** Commentaires qui portent tous les mots, complétés par ceux qui en portent au moins un, classés par score BM25. */
async function lexicalComments(db: Db, tokens: string[], input: CommentSearchInput): Promise<number[]> {
  if (tokens.length === 0) return [];
  const params: unknown[] = [tokens.join(' ')];
  const filters = filterSql(input, params);
  const { rows } = await db.query<{ id: string }>(
    `WITH strict AS (
       SELECT c.id, pdb.score(c.id) AS score
       FROM comments c JOIN videos v USING (video_id)
       WHERE c.text &&& $1 ${filters}
     ),
     loose AS (
       SELECT c.id, pdb.score(c.id) AS score
       FROM comments c JOIN videos v USING (video_id)
       WHERE c.text ||| $1 ${filters}
         AND c.id NOT IN (SELECT id FROM strict)
     )
     SELECT id FROM (SELECT * FROM strict UNION ALL SELECT * FROM loose) x
     ORDER BY score DESC, id
     LIMIT ${CANDIDATES}`,
    params,
  );
  return rows.map((r) => Number(r.id));
}

/** Commentaires les plus proches de la question par leur vecteur (titre de la vidéo, fil, texte). */
async function semanticComments(db: Db, queryVector: number[], input: CommentSearchInput): Promise<number[]> {
  const params: unknown[] = [vectorLiteral(queryVector)];
  const filters = filterSql(input, params);
  const { rows } = await db.query<{ id: string }>(
    `SELECT c.id
     FROM comments c JOIN videos v USING (video_id)
     WHERE c.embedding IS NOT NULL ${filters}
     ORDER BY c.embedding <=> $1::halfvec
     LIMIT ${CANDIDATES}`,
    params,
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Liste triée, les plus récents ou les plus aimés d'abord, et son compte exact. Avec des mots, seuls les
 * commentaires qui les portent tous : « combien de commentaires parlent de… » devient un décompte de la base.
 */
async function listedComments(
  db: Db,
  words: string[],
  input: CommentSearchInput,
  sort: 'recent' | 'likes',
  limit: number,
): Promise<{ ids: number[]; matching: number }> {
  const params: unknown[] = words.length > 0 ? [words.join(' ')] : [];
  const match = words.length > 0 ? 'c.text &&& $1' : 'true';
  const filters = filterSql(input, params);
  const order = sort === 'likes' ? 'c.likes DESC, c.published_at DESC, c.id' : 'c.published_at DESC, c.id';
  const { rows } = await db.query<{ id: string }>(
    `SELECT c.id FROM comments c JOIN videos v USING (video_id) WHERE ${match} ${filters} ORDER BY ${order} LIMIT ${limit}`,
    params,
  );
  const { rows: counted } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM comments c JOIN videos v USING (video_id) WHERE ${match} ${filters}`,
    params,
  );
  return { ids: rows.map((r) => Number(r.id)), matching: Number(counted[0]?.n ?? 0) };
}

type Details = Omit<CommentHit, 'matched' | 'score'>;

/** Les commentaires demandés avec leur vidéo et leur fil : commentaire de tête, nombre de réponses, réponses de la chaîne. */
async function details(db: Db, ids: number[]): Promise<Map<number, Details>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<{
    id: string;
    comment_id: string;
    video_id: string;
    title: string;
    collection: string;
    parent_id: string | null;
    author: string;
    author_channel_id: string | null;
    by_channel_owner: boolean;
    text: string;
    likes: number;
    published_at: string;
    labels: CommentLabels | null;
    parent_author: string | null;
    parent_text: string | null;
    replies: string;
    channel_replies: Array<{ commentId: string; text: string; publishedAt: string }> | null;
  }>(
    `SELECT c.id, c.comment_id, c.video_id, v.title, v.collection, c.parent_id, c.author, c.author_channel_id,
            c.by_channel_owner, c.text, c.likes, c.labels,
            to_char(c.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
            p.author AS parent_author, p.text AS parent_text,
            (SELECT count(*) FROM comments r WHERE r.parent_id = coalesce(c.parent_id, c.comment_id)) AS replies,
            (SELECT json_agg(json_build_object(
                      'commentId', r.comment_id, 'text', r.text,
                      'publishedAt', to_char(r.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
                    ORDER BY r.published_at, r.id)
             FROM comments r
             WHERE r.parent_id = coalesce(c.parent_id, c.comment_id) AND r.by_channel_owner AND r.id <> c.id) AS channel_replies
     FROM comments c
     JOIN videos v USING (video_id)
     LEFT JOIN comments p ON p.comment_id = c.parent_id
     WHERE c.id = ANY($1::bigint[])`,
    [ids],
  );
  return new Map(
    rows.map((r) => [
      Number(r.id),
      {
        commentId: r.comment_id,
        videoId: r.video_id,
        videoTitle: r.title,
        collection: r.collection,
        url: commentLink(r.video_id, r.comment_id),
        author: r.author,
        authorChannelId: r.author_channel_id,
        byChannelOwner: r.by_channel_owner,
        text: r.text,
        likes: r.likes,
        publishedAt: r.published_at,
        labels: r.labels,
        parent: r.parent_id !== null && r.parent_text !== null ? { commentId: r.parent_id, author: r.parent_author ?? '', text: r.parent_text } : null,
        replies: Number(r.replies),
        channelReplies: r.channel_replies ?? [],
      },
    ]),
  );
}

export async function chercherCommentaires(
  pool: Pool,
  input: CommentSearchInput,
  options: { embedder?: EmbeddingClient | null } = {},
): Promise<{ data: CommentSearchData }> {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(input.limit ?? DEFAULT_LIMIT)));
  const query = input.query?.trim() ?? '';
  const sort: CommentSort = input.sort ?? (query ? 'relevance' : 'recent');
  if (sort === 'relevance' && !query) throw new Error('le tri par pertinence demande une question (query)');

  if (sort !== 'relevance') {
    // Liste triée. Avec une question : seulement les commentaires qui portent tous ses mots.
    return readSnapshot(pool, async (db) => {
      const words = contentTokens([...new Set(tokenizeText(query).tokens)]);
      if (query && words.length === 0) throw new Error('la question ne porte aucun mot à chercher : la retirer pour une liste triée');
      const listed = await listedComments(db, words, input, sort, limit);
      const found = await details(db, listed.ids);
      return {
        data: {
          comments: listed.ids.flatMap((id) => (found.has(id) ? [{ ...found.get(id)!, matched: words.length > 0 ? ('mots' as const) : null, score: null }] : [])),
          matching: listed.matching,
          degraded: false,
          degradedReason: null,
          candidates: { lexical: 0, semantic: 0 },
        },
      };
    });
  }

  const tokens = [...new Set(tokenizeText(query).tokens)];
  const words = contentTokens(tokens);
  // Encodage de la question hors transaction (aucun appel modèle dans l'instantané).
  const embedder = options.embedder === undefined ? embeddingFromConfig(pool) : options.embedder;
  const publishedModel = await getMetaString(pool, 'embedding_model');
  let queryVector: number[] | null = null;
  let semanticIssue: string | null = null;
  if (!embedder) {
    semanticIssue = LEXICAL_WITHOUT_ENCODER;
  } else if (publishedModel === null) {
    semanticIssue = 'aucun embedding publié (lancer npm run embed) : lexical seul';
  } else if (publishedModel !== embedder.model) {
    semanticIssue = `modèle configuré « ${embedder.model} » ≠ modèle indexé « ${publishedModel} » : lexical seul, réindexation requise`;
  } else {
    try {
      queryVector = (await embedder.embed([query], 'query'))[0] ?? null;
    } catch (err) {
      semanticIssue = `encodeur indisponible (${err instanceof Error ? err.message : String(err)}) : lexical seul`;
    }
  }

  return readSnapshot(pool, async (db) => {
    const lexical = await lexicalComments(db, words.length > 0 ? words : tokens, input);
    const semantic = queryVector === null ? [] : await semanticComments(db, queryVector, input);
    const { rows: coverage } = await db.query<{ pending: string }>('SELECT count(*) AS pending FROM comments WHERE embedding IS NULL');
    const pending = Number(coverage[0]?.pending ?? 0);
    const fused = rrf([
      { weight: LEXICAL_WEIGHT, ids: lexical },
      { weight: SEMANTIC_WEIGHT, ids: semantic },
    ]).slice(0, limit);
    const found = await details(db, fused.map(([id]) => id));
    const byWords = new Set(lexical);
    const bySense = new Set(semantic);
    const partial = queryVector !== null && pending > 0;
    return {
      data: {
        comments: fused.flatMap(([id, score]) => {
          const hit = found.get(id);
          if (!hit) return [];
          const matched = byWords.has(id) && bySense.has(id) ? ('mots et sens' as const) : byWords.has(id) ? ('mots' as const) : ('sens' as const);
          return [{ ...hit, matched, score }];
        }),
        matching: null,
        degraded: semanticIssue !== null || partial,
        degradedReason: semanticIssue ?? (partial ? `${pending} commentaire(s) sans vecteur : couverture sémantique partielle` : null),
        candidates: { lexical: lexical.length, semantic: semantic.length },
      },
    };
  });
}

export interface CommentCounts {
  /** Commentaires qui passent les filtres, et personnes distinctes qui les ont écrits. */
  total: number;
  authors: number;
  /** Parmi eux, ceux que le modèle de décision a étiquetés : les comptes par étiquette portent sur eux seuls. */
  labeled: number;
  threshold: number;
  byLabel: Record<CommentLabel, { comments: number; authors: number }>;
}

/**
 * Décompte par étiquette des commentaires qui passent les filtres (et, avec une question, qui en portent
 * tous les mots) : combien de commentaires, et de combien de personnes distinctes. Un calcul de la base sur
 * les probabilités enregistrées ; sa justesse est celle du modèle de décision au seuil choisi.
 */
export async function compterCommentaires(pool: Pool, input: Omit<CommentSearchInput, 'sort' | 'limit'>): Promise<{ data: CommentCounts }> {
  const query = input.query?.trim() ?? '';
  const words = contentTokens([...new Set(tokenizeText(query).tokens)]);
  if (query && words.length === 0) throw new Error('la question ne porte aucun mot à chercher : la retirer pour compter tous les commentaires');
  const threshold = labelThreshold(input.labelThreshold);
  return readSnapshot(pool, async (db) => {
    const params: unknown[] = words.length > 0 ? [words.join(' ')] : [];
    const match = words.length > 0 ? 'c.text &&& $1' : 'true';
    const filters = filterSql({ ...input, labelThreshold: threshold }, params);
    params.push(threshold);
    const at = params.length;
    // L'identifiant de chaîne compte les personnes ; à défaut, le pseudo.
    const person = 'coalesce(c.author_channel_id, c.author)';
    const { rows } = await db.query<Record<string, string>>(
      `SELECT count(*) AS total, count(DISTINCT ${person}) AS authors, count(*) FILTER (WHERE c.labels IS NOT NULL) AS labeled,
              ${COMMENT_LABELS.map(
                (label) =>
                  `count(*) FILTER (WHERE ${hasLabel(label, at)}) AS ${label}, count(DISTINCT ${person}) FILTER (WHERE ${hasLabel(label, at)}) AS ${label}_authors`,
              ).join(', ')}
       FROM comments c JOIN videos v USING (video_id)
       WHERE ${match} ${filters}`,
      params,
    );
    const row = rows[0] ?? {};
    return {
      data: {
        total: Number(row.total ?? 0),
        authors: Number(row.authors ?? 0),
        labeled: Number(row.labeled ?? 0),
        threshold,
        byLabel: Object.fromEntries(
          COMMENT_LABELS.map((label) => [label, { comments: Number(row[label] ?? 0), authors: Number(row[`${label}_authors`] ?? 0) }]),
        ) as CommentCounts['byLabel'],
      },
    };
  });
}
