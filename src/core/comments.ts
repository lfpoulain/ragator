import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import { canonicalJson, sha256, textHash } from './hashes.js';
import { parseCorpusJson, schemaIssues } from './validate.js';

/**
 * Commentaires YouTube des vidéos du corpus. L'outil amont (yt2md) écrit un fichier
 * `comments--<id>.json` par vidéo, à côté de son `video--<id>.json` (`schemas/comments.schema.json`) ;
 * Ragator ne contacte jamais YouTube.
 *
 * Le fichier décrit l'état des commentaires d'une vidéo à l'instant de la collecte. S'il se dit
 * `complete`, un commentaire qui n'y figure plus est retiré de la base (supprimé sur YouTube) ;
 * sinon il ne fait qu'ajouter et mettre à jour. Les commentaires forment un corpus à part : rien de
 * ce module n'entre dans la recherche des vidéos ni dans leurs versions d'index.
 */

/** Un fichier de commentaires par vidéo. */
export const COMMENTS_FILENAME = /^comments--[A-Za-z0-9_-]{11}\.json$/;
/** Version de ce que l'ingestion écrit : la changer réingère tous les fichiers à la prochaine mise à jour. */
const COMMENTS_DERIVATION_VERSION = '1';
const MAX_ISSUES = 20;
const BATCH_SIZE = 1000;
/** Longueurs gardées dans le texte encodé : le commentaire de tête d'une réponse, puis le commentaire. */
const EMBED_PARENT_CHARS = 300;
const EMBED_TEXT_CHARS = 2000;

export interface CorpusComment {
  /** Identifiant YouTube du commentaire. */
  id: string;
  /** Réponse : identifiant du commentaire de premier niveau de son fil ; `null` pour celui-ci. */
  parentId: string | null;
  /** Pseudo affiché par YouTube. */
  author: string;
  authorChannelId: string | null;
  /** Écrit par la chaîne qui a publié la vidéo. */
  byChannelOwner: boolean;
  text: string;
  likes: number;
  publishedAt: string;
  /** YouTube le rend aussi pour un commentaire jamais modifié, égal à `publishedAt` : comparer les deux dates. */
  updatedAt: string | null;
}

export interface CommentsDocument {
  schemaVersion: '1.0';
  videoId: string;
  /** Instant de la collecte. */
  fetchedAt: string;
  /** Le fichier porte tous les commentaires publics de la vidéo à cet instant. */
  complete: boolean;
  comments: CorpusComment[];
}

export type CommentsValidation = { ok: true; doc: CommentsDocument } | { ok: false; issues: string[] };

/** Un document qui porte une liste `comments` et aucune transcription est un fichier de commentaires. */
export function looksLikeCommentsDocument(doc: unknown): boolean {
  if (typeof doc !== 'object' || doc === null) return false;
  const fields = doc as Record<string, unknown>;
  return Array.isArray(fields.comments) && !('transcript' in fields);
}

export function validateCommentsDocument(doc: unknown): CommentsValidation {
  const fromSchema = schemaIssues('comments.schema.json', doc);
  if (fromSchema.length > 0) return { ok: false, issues: fromSchema.slice(0, MAX_ISSUES) };
  const valid = doc as CommentsDocument;
  const issues: string[] = [];
  const topLevel = new Set<string>();
  const seen = new Set<string>();
  for (const comment of valid.comments) {
    if (seen.has(comment.id)) issues.push(`identifiant de commentaire dupliqué : ${comment.id}`);
    seen.add(comment.id);
    if (comment.parentId === null) topLevel.add(comment.id);
  }
  // YouTube n'a qu'un niveau de réponses : le parent d'une réponse est toujours le commentaire de tête du fil.
  for (const comment of valid.comments) {
    if (comment.parentId !== null && !topLevel.has(comment.parentId)) {
      issues.push(`réponse ${comment.id} : son parent ${comment.parentId} n’est pas un commentaire de premier niveau du fichier`);
    }
  }
  return issues.length > 0 ? { ok: false, issues: issues.slice(0, MAX_ISSUES) } : { ok: true, doc: valid };
}

export interface CommentRow {
  commentId: string;
  parentId: string | null;
  author: string;
  authorChannelId: string | null;
  byChannelOwner: boolean;
  text: string;
  likes: number;
  publishedAt: string;
  updatedAt: string | null;
  textHash: string;
}

/** PostgreSQL refuse l'octet nul dans un texte, et un texte public peut en contenir. */
const clean = (value: string) => value.replaceAll('\u0000', '');

/**
 * Lignes à écrire et empreinte du contenu. L'empreinte ignore l'instant de la collecte et l'ordre des
 * commentaires : deux collectes qui rendent les mêmes commentaires sont le même contenu.
 */
export function prepareComments(doc: CommentsDocument): { rows: CommentRow[]; contentHash: string } {
  const rows = doc.comments
    .map((comment) => {
      const text = clean(comment.text);
      return {
        commentId: comment.id,
        parentId: comment.parentId,
        author: clean(comment.author),
        authorChannelId: comment.authorChannelId,
        byChannelOwner: comment.byChannelOwner,
        text,
        likes: comment.likes,
        publishedAt: comment.publishedAt,
        updatedAt: comment.updatedAt,
        textHash: textHash(text),
      };
    })
    .sort((a, b) => (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
  const contentHash = sha256(
    canonicalJson({ derivation: COMMENTS_DERIVATION_VERSION, videoId: doc.videoId, complete: doc.complete, comments: rows }),
  );
  return { rows, contentHash };
}

/**
 * Texte encodé d'un commentaire. Un commentaire court ne dit pas de quoi il parle : le titre de sa vidéo
 * le situe, et une réponse (« pareil chez moi ») n'a de sens qu'avec le commentaire auquel elle répond.
 */
export function commentEmbedText(videoTitle: string, parentText: string | null, text: string): string {
  const lines = [videoTitle];
  if (parentText !== null) lines.push(`> ${parentText.replace(/\s+/g, ' ').trim().slice(0, EMBED_PARENT_CHARS)}`);
  lines.push(text.slice(0, EMBED_TEXT_CHARS));
  return lines.join('\n');
}

/** `waiting` : la vidéo n'est pas encore dans le corpus, le fichier sera repris à une prochaine mise à jour. */
export type CommentsIngestStatus = 'ingested' | 'unchanged' | 'waiting';

export interface CommentsIngestResult {
  file: string;
  videoId: string;
  status: CommentsIngestStatus;
  /** Commentaires du fichier. */
  comments: number;
  added: number;
  /** Commentaires dont le texte a changé. */
  edited: number;
  /** Commentaires retirés parce qu'un fichier complet ne les porte plus. */
  removed: number;
}

export interface CommentsIngestReport {
  results: CommentsIngestResult[];
  failures: Array<{ file: string; error: string }>;
}

export async function ingestCommentsDocument(pool: Pool, fileLabel: string, raw: string): Promise<CommentsIngestResult> {
  let parsed: unknown;
  try {
    parsed = parseCorpusJson(raw);
  } catch (err) {
    throw new Error(`[${fileLabel}] JSON illisible : ${err instanceof Error ? err.message : String(err)}`);
  }
  const validated = validateCommentsDocument(parsed);
  if (!validated.ok) throw new Error(`[${fileLabel}] ${validated.issues.join(' ; ')}`);
  const { doc } = validated;
  const prepared = prepareComments(doc);
  const result = (status: CommentsIngestStatus, counts = { added: 0, edited: 0, removed: 0 }): CommentsIngestResult => ({
    file: fileLabel,
    videoId: doc.videoId,
    status,
    comments: prepared.rows.length,
    ...counts,
  });

  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ragator:comments'))");
    const { rows: videos } = await client.query<{ title: string }>('SELECT title FROM videos WHERE video_id = $1', [doc.videoId]);
    const title = videos[0]?.title;
    if (title === undefined) return result('waiting');
    // Le titre entre dans le texte encodé : s'il change, le fichier est réingéré et ses vecteurs refaits.
    const contentHash = sha256(`${prepared.contentHash}\n${title}`);
    const texts = new Map(prepared.rows.map((row) => [row.commentId, row.text]));
    const rows = prepared.rows.map((row) => {
      const embedText = commentEmbedText(title, row.parentId === null ? null : (texts.get(row.parentId) ?? null), row.text);
      return { ...row, embedText, embedHash: textHash(embedText) };
    });

    const { rows: files } = await client.query<{ content_hash: string }>(
      'SELECT content_hash FROM comment_files WHERE video_id = $1',
      [doc.videoId],
    );
    if (files[0]?.content_hash === contentHash) {
      // Mêmes commentaires : seule la date de la dernière collecte avance.
      await client.query('UPDATE comment_files SET fetched_at = greatest(fetched_at, $2::timestamptz) WHERE video_id = $1', [
        doc.videoId,
        doc.fetchedAt,
      ]);
      return result('unchanged');
    }

    const { rows: existing } = await client.query<{ comment_id: string; text_hash: string }>(
      'SELECT comment_id, text_hash FROM comments WHERE video_id = $1',
      [doc.videoId],
    );
    const known = new Map(existing.map((row) => [row.comment_id, row.text_hash]));
    const counts = { added: 0, edited: 0, removed: 0 };
    for (const row of rows) {
      const previous = known.get(row.commentId);
      if (previous === undefined) counts.added += 1;
      else if (previous !== row.textHash) counts.edited += 1;
    }

    for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
      const batch = rows.slice(offset, offset + BATCH_SIZE);
      await client.query(
        `INSERT INTO comments (comment_id, video_id, parent_id, author, author_channel_id, by_channel_owner,
                               text, likes, published_at, updated_at, text_hash, embed_text, embed_hash)
         SELECT c.comment_id, $1::text, c.parent_id, c.author, c.author_channel_id, c.by_channel_owner,
                c.text, c.likes, c.published_at, c.updated_at, c.text_hash, c.embed_text, c.embed_hash
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[],
                     $7::text[], $8::integer[], $9::timestamptz[], $10::timestamptz[], $11::text[],
                     $12::text[], $13::text[])
              AS c(comment_id, parent_id, author, author_channel_id, by_channel_owner,
                   text, likes, published_at, updated_at, text_hash, embed_text, embed_hash)
         ON CONFLICT (comment_id) DO UPDATE SET
           video_id = EXCLUDED.video_id,
           parent_id = EXCLUDED.parent_id,
           author = EXCLUDED.author,
           author_channel_id = EXCLUDED.author_channel_id,
           by_channel_owner = EXCLUDED.by_channel_owner,
           text = EXCLUDED.text,
           likes = EXCLUDED.likes,
           published_at = EXCLUDED.published_at,
           updated_at = EXCLUDED.updated_at,
           text_hash = EXCLUDED.text_hash,
           embed_text = EXCLUDED.embed_text,
           embed_hash = EXCLUDED.embed_hash,
           embedding = CASE WHEN comments.embed_hash = EXCLUDED.embed_hash THEN comments.embedding ELSE NULL END,
           -- Les étiquettes lisent le même texte que le vecteur (titre, fil, commentaire) : elles tombent avec lui.
           labels = CASE WHEN comments.embed_hash = EXCLUDED.embed_hash THEN comments.labels ELSE NULL END,
           labels_version = CASE WHEN comments.embed_hash = EXCLUDED.embed_hash THEN comments.labels_version ELSE NULL END,
           labels_model = CASE WHEN comments.embed_hash = EXCLUDED.embed_hash THEN comments.labels_model ELSE NULL END`,
        [
          doc.videoId,
          batch.map((row) => row.commentId),
          batch.map((row) => row.parentId),
          batch.map((row) => row.author),
          batch.map((row) => row.authorChannelId),
          batch.map((row) => row.byChannelOwner),
          batch.map((row) => row.text),
          batch.map((row) => row.likes),
          batch.map((row) => row.publishedAt),
          batch.map((row) => row.updatedAt),
          batch.map((row) => row.textHash),
          batch.map((row) => row.embedText),
          batch.map((row) => row.embedHash),
        ],
      );
    }

    if (doc.complete) {
      const removed = await client.query('DELETE FROM comments WHERE video_id = $1 AND NOT (comment_id = ANY($2::text[]))', [
        doc.videoId,
        rows.map((row) => row.commentId),
      ]);
      counts.removed = removed.rowCount ?? 0;
    }

    await client.query(
      `INSERT INTO comment_files (video_id, content_hash, fetched_at, complete)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (video_id) DO UPDATE SET
         content_hash = EXCLUDED.content_hash,
         fetched_at = EXCLUDED.fetched_at,
         complete = EXCLUDED.complete,
         ingested_at = now()`,
      [doc.videoId, contentHash, doc.fetchedAt, doc.complete],
    );
    return result('ingested', counts);
  });
}

/** Fichiers de commentaires d'un dossier, ou le fichier lui-même s'il en porte le nom ; rien pour un chemin absent. */
export function listCommentsFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isDirectory()) {
    return readdirSync(path)
      .filter((name) => COMMENTS_FILENAME.test(name))
      .sort()
      .map((name) => join(path, name));
  }
  return COMMENTS_FILENAME.test(basename(path)) ? [path] : [];
}

/** Ingère les fichiers de commentaires des dossiers et fichiers donnés ; un fichier invalide n'arrête pas les autres. */
export async function ingestCommentsPaths(pool: Pool, paths: string[]): Promise<CommentsIngestReport> {
  const report: CommentsIngestReport = { results: [], failures: [] };
  for (const file of paths.flatMap(listCommentsFiles)) {
    try {
      report.results.push(await ingestCommentsDocument(pool, file, readFileSync(file, 'utf8')));
    } catch (err) {
      report.failures.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}
