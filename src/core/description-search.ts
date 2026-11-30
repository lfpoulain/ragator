import type { Pool } from 'pg';
import { readSnapshot } from '../db/pool.js';
import { tokenizeText } from '../norm/normalize.js';
import { contentTokens } from '../norm/stopwords.js';
import type { DescriptionBlock } from './description.js';
import { collectionSql } from './filters.js';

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
  videos: Array<{ videoId: string; publishedAt: string | null }>;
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
        candidate = { text, section: block.section, urls: block.urls, counts, length: words.length, blocks: [] };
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

const K1 = 1.2;
const B = 0.75;

export function searchDescriptionIndex(
  index: Index,
  question: string,
  options: { limit: number; minCoverage: number; videoIds?: ReadonlySet<string> | undefined },
): DescriptionHit[] {
  const asked = [...new Set(contentTokens(tokenizeText(question).tokens).map(fold))];
  if (asked.length === 0) return [];
  const total = index.candidates.length;
  const idf = (word: string) => Math.log(1 + (total - (index.documentFrequency.get(word) ?? 0) + 0.5) / ((index.documentFrequency.get(word) ?? 0) + 0.5));
  const weights = asked.map((word) => [word, idf(word)] as const);
  const mass = weights.reduce((sum, [, weight]) => sum + weight, 0);
  const hits: DescriptionHit[] = [];
  for (const candidate of index.candidates) {
    let score = 0;
    let found = 0;
    for (const [word, weight] of weights) {
      const count = candidate.counts.get(word);
      if (!count) continue;
      found += weight;
      score += weight * (count * (K1 + 1)) / (count + K1 * (1 - B + B * candidate.length / index.averageLength));
    }
    if (found === 0 || found / mass < options.minCoverage) continue;
    const blocks = options.videoIds ? candidate.blocks.filter((b) => options.videoIds!.has(b.videoId)) : candidate.blocks;
    if (blocks.length === 0) continue;
    const latest = blocks.at(-1)!;
    hits.push({
      ...latest, text: candidate.text, section: candidate.section, urls: candidate.urls,
      videos: blocks.map((b) => ({ videoId: b.videoId, publishedAt: b.publishedAt })),
      score, coverage: found / mass,
    });
  }
  return hits
    .sort((a, b) => b.score - a.score || b.videos.length - a.videos.length || a.text.localeCompare(b.text))
    .slice(0, options.limit);
}

const cache = new Map<string, Index>();

/** Lignes de description les mieux classées pour la question, dans l'état du corpus `corpusVersion` (sinon `null`). */
export async function chercherDescriptions(
  pool: Pool,
  question: string,
  options: { limit: number; minCoverage: number; collection?: string | undefined; videoIds?: string[] | undefined; corpusVersion?: string | undefined },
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
    return searchDescriptionIndex(index, question, {
      limit: options.limit, minCoverage: options.minCoverage,
      videoIds: options.videoIds ? new Set(options.videoIds) : undefined,
    });
  });
}
