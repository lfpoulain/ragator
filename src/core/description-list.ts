import type { Pool } from 'pg';
import { videoLink } from '../links.js';
import { getMetaString } from '../db/meta.js';
import type { EmbeddingClient } from '../providers/embedding.js';
import type { LlmClient } from '../providers/llm.js';
import { chercherDescriptions, type DescriptionHit } from './description-search.js';
import { sourceOf, type AnswerSource } from './sources.js';

/**
 * Liste tirée des descriptions, pour une question qui attend des vidéos (générale, décompte, ou précise
 * mais dont la réponse tient à plusieurs vidéos : « quelle vidéo Alice a montée ? ») :
 * « quelles vidéos Alice a-t-elle montées ? », « les vidéos avec un fichier à télécharger ». Une ligne de
 * description vaut pour toutes les vidéos qui la portent : le modèle dit quelles lignes énoncent ce que la
 * question demande, le code liste leurs vidéos. Aucun rôle, aucun intitulé n'est connu d'avance.
 */

/** Lignes soumises au modèle, et seuils plus larges que pour une question précise : c'est lui qui trie. */
const CANDIDATE_LINES = 30;
const MIN_COVERAGE = 0.3;
const MIN_DEVIATION = 6;
/** Question précise : une liste d'une seule vidéo n'ajouterait rien à sa réponse. */
const PRECISE_MIN_VIDEOS = 2;
const PRECISE_NOTE = `Cette question peut n'attendre qu'une réponse courte. Ne retiens des lignes que si elle demande des vidéos (quelle vidéo, lesquelles, combien) ; si elle demande autre chose (qui, quoi, comment, où, un lien), ne retiens aucune ligne.`;

export const DESCRIPTION_LIST_PROMPT = `Tu reçois une question et des lignes relevées dans les descriptions de vidéos. Chaque ligne figure dans la description d'une ou plusieurs vidéos.
Indique les lignes qui énoncent, telles quelles, ce que la question demande pour les vidéos qui les portent : la même personne dans le même rôle, la même chose, le même lien.
Une ligne qui dit aussi autre chose compte, si elle contient ce qui est demandé : deux rôles dont celui demandé, plusieurs personnes dont celle demandée.
Une ligne voisine ne compte pas : une autre personne, un autre rôle, un autre objet, un chapitre qui reprend seulement un mot.
Si la question demande autre chose que ce qu'une description peut dire (ce qui est fait, dit ou montré dans la vidéo), ne retiens aucune ligne.
Réponds en JSON : {"lignes": ["l2", "l5"]}, ou {"lignes": []}.`;

export interface DescriptionList {
  answer: string;
  sources: AnswerSource[];
  videoIds: string[];
}

export function parseSelectedLines(raw: string, count: number): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    const lines = (parsed as { lignes?: unknown }).lignes;
    if (!Array.isArray(lines)) return [];
    return [...new Set(lines.flatMap((id) => {
      const match = typeof id === 'string' ? /^l(\d+)$/.exec(id.trim()) : null;
      const index = match ? Number(match[1]) - 1 : -1;
      return index >= 0 && index < count ? [index] : [];
    }))];
  } catch {
    return [];
  }
}

/** Réponse construite par le code à partir des lignes retenues : chaque vidéo, sa ligne, de la plus ancienne à la plus récente. */
export function renderDescriptionList(hits: DescriptionHit[]): DescriptionList | null {
  const byVideo = new Map<string, { title: string; publishedAt: string | null; lines: Array<{ sourceId: string; text: string; urls: string[] }> }>();
  for (const hit of hits) {
    for (const video of hit.videos) {
      const entry = byVideo.get(video.videoId) ?? { title: video.title, publishedAt: video.publishedAt, lines: [] };
      entry.lines.push({ sourceId: video.sourceId, text: hit.text, urls: hit.urls });
      byVideo.set(video.videoId, entry);
    }
  }
  if (byVideo.size === 0) return null;
  const videos = [...byVideo].sort((a, b) => (a[1].publishedAt ?? '9999').localeCompare(b[1].publishedAt ?? '9999') || a[0].localeCompare(b[0]));
  const sources = videos.flatMap(([videoId, video]) => video.lines.map((line) =>
    sourceOf({ sourceId: line.sourceId, videoId, title: video.title, publishedAt: video.publishedAt, kind: 'description' }, null, null, line.text, line.urls)));
  const answer = [
    `D’après les descriptions des vidéos : ${videos.length} vidéo(s), de la plus ancienne à la plus récente.`,
    ...videos.map(([videoId, video]) => `- ${video.publishedAt ?? 'date inconnue'} « ${video.title} » — ${video.lines.map((l) => l.text).join(' ; ')}\n  ${videoLink(videoId)}`),
  ].join('\n');
  return { answer, sources, videoIds: videos.map(([videoId]) => videoId) };
}

export async function listFromDescriptions(
  pool: Pool,
  llm: LlmClient,
  question: string,
  options: {
    collection?: string | undefined; videoIds?: string[] | undefined; embedder?: EmbeddingClient | null | undefined; corpus?: string | null | undefined;
    /** Question précise : la liste n'est gardée que si elle demande des vidéos et que plusieurs y répondent. */
    precise?: boolean | undefined;
  },
): Promise<DescriptionList | null> {
  const embedder = options.embedder ?? null;
  const queryVector = embedder && (await getMetaString(pool, 'embedding_model')) === embedder.model
    ? await embedder.embed([question], 'query').then((vectors) => vectors[0] ?? null).catch(() => null) : null;
  const hits = await chercherDescriptions(pool, question, {
    limit: CANDIDATE_LINES, minCoverage: MIN_COVERAGE, minDeviation: MIN_DEVIATION, queryVector,
    collection: options.collection, videoIds: options.videoIds,
  });
  if (!hits || hits.length === 0) return null;
  // Trop peu de vidéos derrière les lignes relevées pour qu'une liste soit gardée : pas d'appel au modèle.
  if (options.precise && new Set(hits.flatMap((hit) => hit.videos.map((v) => v.videoId))).size < PRECISE_MIN_VIDEOS) return null;
  const ids = hits.map((_, i) => `l${i + 1}`);
  const user = [
    ...(options.corpus ? [options.corpus] : []),
    `Question : ${question}`,
    ...(options.precise ? [PRECISE_NOTE] : []),
    'Lignes :',
    ...hits.map((hit, i) => `[${ids[i]}] (${hit.videos.length} vidéo(s)) ${hit.section ? `[${hit.section}] ` : ''}${hit.text.slice(0, 300)}`),
  ].join('\n');
  const raw = await llm.chat(DESCRIPTION_LIST_PROMPT, user, {
    maxTokens: 250, temperature: 0,
    jsonSchema: {
      name: 'lignes_de_description',
      schema: {
        type: 'object', additionalProperties: false, required: ['lignes'],
        properties: { lignes: { type: 'array', maxItems: ids.length, items: { type: 'string', enum: ids } } },
      },
    },
  });
  const list = renderDescriptionList(parseSelectedLines(raw, hits.length).map((index) => hits[index]!));
  return options.precise && list && list.videoIds.length < PRECISE_MIN_VIDEOS ? null : list;
}
