import type { Pool } from 'pg';
import { readSnapshot } from '../db/pool.js';
import { tokenizeText } from '../norm/normalize.js';
import { contentTokens } from '../norm/stopwords.js';
import type { DescriptionBlock } from './description.js';
import { collectionSql } from './filters.js';
import { textHash } from './hashes.js';
import { vectorLiteral } from '../providers/embedding.js';

/**
 * Recherche classée dans les descriptions des vidéos, pour qu'elles soient des preuves comme les paroles et
 * les plans. Une description répète les mêmes lignes d'une vidéo à l'autre (crédits, liens, codes) : les
 * lignes identiques forment UN candidat, qui garde la liste de ses vidéos. Le classement (BM25) est calculé
 * en mémoire sur ces candidats : quelques milliers de lignes courtes, aucun index à construire.
 */

export interface DescriptionHit {
  /** Bloc de la vidéo la plus récente qui porte cette ligne. */
  sourceId: string;
  videoId: string;
  title: string;
  publishedAt: string | null;
  text: string;
  section: string | null;
  urls: string[];
  /** Vidéos qui portent la même ligne, de la plus ancienne à la plus récente. */
  videos: Array<{ sourceId: string; videoId: string; title: string; publishedAt: string | null }>;
  score: number;
  /** Part des mots de la question retrouvés dans la ligne, pondérée par leur rareté (0 à 1). */
  coverage: number;
}

interface Candidate {
  text: string;
  section: string | null;
  urls: string[];
  /** Occurrences de chaque mot (formes repliées), intitulé de section compris. */
  counts: Map<string, number>;
  length: number;
  /** Empreinte du texte encodé (`description_lines.text_hash`). */
  hash: string;
  blocks: Array<{ sourceId: string; videoId: string; title: string; publishedAt: string | null }>;
}

interface Index {
  candidates: Candidate[];
  documentFrequency: Map<string, number>;
  averageLength: number;
}

/** Singulier et pluriel se rejoignent (« vignettes » / « vignette ») ; rien d'autre n'est rapproché. */
function fold(token: string): string {
  return token.length > 3 ? token.replace(/[sx]$/, '') : token;
}

/** Mots d'une ligne. Une ligne qui porte une adresse répond aussi à qui demande « le lien ». */
function wordsOf(text: string, hasUrl: boolean): string[] {
  const words = tokenizeText(text.replace(/https?:\/\/\S+/g, ' ')).tokens.map(fold);
  return hasUrl ? [...words, 'lien', 'url'] : words;
}

/** Texte encodé d'une ligne : son intitulé de rubrique lui donne son sens (« Matériel — La caméra »), ses adresses n'en ont pas. */
export function encodedText(text: string, section: string | null): string {
  const line = text.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${section ? `${section} — ` : ''}${line}`.slice(0, 600);
}

/** Lignes distinctes à encoder, pour toutes les vidéos données. */
export function descriptionLines(videos: Parameters<typeof buildDescriptionIndex>[0]): Array<{ hash: string; text: string }> {
  const lines = new Map<string, string>();
  for (const video of videos) {
    for (const block of video.blocks) {
      const text = encodedText(block.text.trim(), block.section);
      if (tokenizeText(text).tokens.length > 0) lines.set(textHash(text), text);
    }
  }
  return [...lines].map(([hash, text]) => ({ hash, text }));
}

export function buildDescriptionIndex(
  videos: Array<{ videoId: string; title: string; publishedAt: string | null; blocks: DescriptionBlock[] }>,
): Index {
  const byText = new Map<string, Candidate>();
  for (const video of videos) {
    for (const block of video.blocks) {
      const text = block.text.trim();
      const key = tokenizeText(text).tokens.join(' ') + '|' + block.urls.join(' ');
      if (key === '|') continue;
      let candidate = byText.get(key);
      if (!candidate) {
        const words = [...wordsOf(text, block.urls.length > 0), ...(block.section ? wordsOf(block.section, false) : [])];
        const counts = new Map<string, number>();
        for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
        candidate = { text, section: block.section, urls: block.urls, counts, length: words.length, hash: textHash(encodedText(text, block.section)), blocks: [] };
        byText.set(key, candidate);
      }
      candidate.blocks.push({ sourceId: block.id, videoId: video.videoId, title: video.title, publishedAt: video.publishedAt });
    }
  }
  const candidates = [...byText.values()];
  const documentFrequency = new Map<string, number>();
  for (const candidate of candidates) for (const word of candidate.counts.keys()) documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
  const averageLength = candidates.reduce((sum, c) => sum + c.length, 0) / Math.max(1, candidates.length);
  return { candidates, documentFrequency, averageLength };
}

type Ranked = DescriptionHit & { hash: string };
const RRF_K = 60;
const K1 = 1.2;
const B = 0.75;

export function searchDescriptionIndex(
  index: Index,
  question: string,
  options: {
    limit: number; minCoverage: number; videoIds?: ReadonlySet<string> | undefined;
    /** Lignes proches de la question par le sens (empreintes), la plus proche d'abord. */
    semantic?: readonly string[] | undefined;
  },
): DescriptionHit[] {
  const asked = [...new Set(contentTokens(tokenizeText(question).tokens).map(fold))];
  const semanticRank = new Map((options.semantic ?? []).map((hash, i) => [hash, i]));
  if (asked.length === 0 && semanticRank.size === 0) return [];
  const total = index.candidates.length;
  const idf = (word: string) => Math.log(1 + (total - (index.documentFrequency.get(word) ?? 0) + 0.5) / ((index.documentFrequency.get(word) ?? 0) + 0.5));
  const weights = asked.map((word) => [word, idf(word)] as const);
  const mass = weights.reduce((sum, [, weight]) => sum + weight, 0);
  const hits: Ranked[] = [];
  for (const candidate of index.candidates) {
    let score = 0;
    let found = 0;
    for (const [word, weight] of weights) {
      const count = candidate.counts.get(word);
      if (!count) continue;
      found += weight;
      score += weight * (count * (K1 + 1)) / (count + K1 * (1 - B + B * candidate.length / index.averageLength));
    }
    const near = semanticRank.has(candidate.hash);
    if (!near && (found === 0 || found / mass < options.minCoverage)) continue;
    const blocks = options.videoIds ? candidate.blocks.filter((b) => options.videoIds!.has(b.videoId)) : candidate.blocks;
    if (blocks.length === 0) continue;
    const latest = blocks.at(-1)!;
    hits.push({
      ...latest, text: candidate.text, section: candidate.section, urls: candidate.urls,
      videos: blocks,
      score, coverage: mass > 0 ? found / mass : 0, hash: candidate.hash,
    });
  }
  const byWords = (a: Ranked, b: Ranked) => b.score - a.score || b.videos.length - a.videos.length || a.text.localeCompare(b.text);
  const plain = (ranked: Ranked[]): DescriptionHit[] => ranked.slice(0, options.limit).map(({ hash: _hash, ...hit }) => hit);
  if (semanticRank.size === 0) return plain(hits.sort(byWords));
  // Fusion des deux classements (RRF) : une ligne trouvée par les mots ET par le sens passe devant.
  const wordRank = new Map(hits.filter((h) => h.score > 0).sort(byWords).map((h, i) => [h, i]));
  const fused = (h: Ranked) => (wordRank.has(h) ? 1 / (RRF_K + wordRank.get(h)!) : 0) + (semanticRank.has(h.hash) ? 1 / (RRF_K + semanticRank.get(h.hash)!) : 0);
  return plain(hits.sort((a, b) => fused(b) - fused(a) || byWords(a, b)));
}

const cache = new Map<string, Index>();

/** Lignes de description les mieux classées pour la question, dans l'état du corpus `corpusVersion` (sinon `null`). */
export async function chercherDescriptions(
  pool: Pool,
  question: string,
  options: {
    limit: number; minCoverage: number; collection?: string | undefined; videoIds?: string[] | undefined; corpusVersion?: string | undefined;
    /** Vecteur de la question, et écart minimal (en écarts-types) d'une ligne à l'ensemble pour compter comme proche. */
    queryVector?: number[] | null | undefined; minDeviation?: number | undefined;
  },
): Promise<DescriptionHit[] | null> {
  return readSnapshot(pool, async (db, versions) => {
    if (options.corpusVersion !== undefined && versions.corpusVersion !== options.corpusVersion) return null;
    const key = `${versions.corpusVersion}|${options.collection ?? ''}`;
    let index = cache.get(key);
    if (!index) {
      const params: unknown[] = [];
      const { rows } = await db.query<{ video_id: string; title: string; published_at: string | null; description_blocks: DescriptionBlock[] }>(
        `SELECT v.video_id, v.title, v.published_at::text AS published_at, v.description_blocks
         FROM videos v WHERE true ${collectionSql(options.collection, params)}
         ORDER BY v.published_at NULLS FIRST, v.video_id`,
        params,
      );
      index = buildDescriptionIndex(rows.map((row) => ({ videoId: row.video_id, title: row.title, publishedAt: row.published_at, blocks: row.description_blocks ?? [] })));
      // Un seul état par collection : l'index d'une version périmée ne sert plus.
      for (const stale of [...cache.keys()]) if (stale.endsWith(`|${options.collection ?? ''}`)) cache.delete(stale);
      cache.set(key, index);
    }
    let semantic: string[] | undefined;
    if (options.queryVector) {
      // Toutes les lignes sont comparées : quelques milliers, sans index. L'écart à la moyenne ne dépend pas
      // de l'échelle des similarités, qui change d'un encodeur à l'autre.
      const { rows } = await db.query<{ text_hash: string; deviation: number | null }>(
        `WITH s AS (SELECT text_hash, 1 - (embedding <=> $1::halfvec) AS sim FROM description_lines WHERE embedding IS NOT NULL)
         SELECT text_hash, ((sim - avg(sim) OVER ()) / nullif(stddev_pop(sim) OVER (), 0))::float8 AS deviation
         FROM s ORDER BY sim DESC LIMIT 50`,
        [vectorLiteral(options.queryVector)],
      );
      semantic = rows.filter((row) => (row.deviation ?? 0) >= (options.minDeviation ?? 0)).map((row) => row.text_hash);
    }
    return searchDescriptionIndex(index, question, {
      limit: options.limit, minCoverage: options.minCoverage, semantic,
      videoIds: options.videoIds ? new Set(options.videoIds) : undefined,
    });
  });
}

/** Description entière de quelques vidéos, ligne à ligne et dans l'ordre, sans leurs chapitres (`maxChars` par vidéo). */
export async function lireDescriptions(
  pool: Pool, videoIds: string[], maxChars: number, corpusVersion?: string,
): Promise<Array<{ sourceId: string; videoId: string; title: string; publishedAt: string | null; text: string; section: string | null; urls: string[] }> | null> {
  return readSnapshot(pool, async (db, versions) => {
    if (corpusVersion !== undefined && versions.corpusVersion !== corpusVersion) return null;
    const { rows } = await db.query<{ video_id: string; title: string; published_at: string | null; description_blocks: DescriptionBlock[] }>(
      `SELECT video_id, title, published_at::text AS published_at, description_blocks FROM videos
       WHERE video_id = ANY($1::text[]) ORDER BY published_at NULLS FIRST, video_id`,
      [videoIds],
    );
    return rows.flatMap((row) => {
      let left = maxChars;
      return (row.description_blocks ?? []).flatMap((block) => {
        const text = block.text.trim();
        if (block.chapter || !text || text.length > left) return [];
        left -= text.length;
        return [{ sourceId: block.id, videoId: row.video_id, title: row.title, publishedAt: row.published_at, text, section: block.section, urls: block.urls }];
      });
    });
  });
}
