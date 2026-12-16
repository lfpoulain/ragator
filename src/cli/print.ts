import type { Page } from '../core/page.js';
import { DEFAULT_LABEL_THRESHOLD, type CommentCounts, type CommentSearchData } from '../core/comments-search.js';
import { COMMENT_LABEL_NAMES, COMMENT_LABELS } from '../prompts/comment-labels.js';
import type { StatsData } from '../core/stats.js';

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

export function printComments(data: CommentSearchData): void {
  if (data.degradedReason) console.log(`(${data.degradedReason})`);
  if (data.matching !== null) console.log(`${data.matching} commentaire(s) au total, ${data.comments.length} affiché(s)`);
  for (const c of data.comments) {
    const who = c.byChannelOwner ? `${c.author} (la chaîne)` : c.author;
    const tags = c.labels ? COMMENT_LABELS.filter((label) => c.labels![label] >= DEFAULT_LABEL_THRESHOLD).map((label) => COMMENT_LABEL_NAMES[label]) : [];
    console.log(`\n${c.publishedAt.slice(0, 10)}  ${who}  ♥ ${c.likes}${c.matched ? `  [${c.matched}]` : ''}${tags.length ? `  {${tags.join(', ')}}` : ''}  — ${c.videoTitle}`);
    if (c.parent) console.log(`  en réponse à ${c.parent.author} : ${oneLine(c.parent.text, 160)}`);
    console.log(`  ${oneLine(c.text, 400)}`);
    for (const reply of c.channelReplies.slice(0, 2)) console.log(`  ↳ réponse de la chaîne : ${oneLine(reply.text, 200)}`);
    console.log(`  ${c.url}`);
  }
  if (data.comments.length === 0) console.log('Aucun commentaire.');
}

export function printCommentCounts(data: CommentCounts): void {
  console.log(`${data.total} commentaire(s) de ${data.authors} personne(s), dont ${data.labeled} étiqueté(s) — seuil ${data.threshold}`);
  for (const label of COMMENT_LABELS) {
    const { comments, authors } = data.byLabel[label];
    const share = data.labeled > 0 ? ` (${Math.round((100 * comments) / data.labeled)} %)` : '';
    console.log(`  ${COMMENT_LABEL_NAMES[label].padEnd(11)} ${String(comments).padStart(7)}${share}  de ${authors} personne(s)`);
  }
}

export function printStats(page: Page<StatsData>): void {
  const d = page.data;
  const e = d.embeddings;
  console.log(`corpus_version : ${page.corpusVersion}`);
  console.log(`index_version  : ${page.indexVersion}`);
  console.log(
    `vidéos         : ${d.videos} (durée totale ${d.totalDurationS} s, ${d.estimatedDurations} estimée(s), ${d.unknownPublicationDates} date(s) inconnue(s))`,
  );
  console.log(`entrées        : ${d.entries.parole + d.entries.visuel} (paroles ${d.entries.parole}, plans ${d.entries.visuel})`);
  console.log(`dates          : ${d.dateRange.from ?? '?'} → ${d.dateRange.to ?? '?'}`);
  console.log(`blocs de 30 s  : ${d.chunks.total} (${d.chunks.enriched} enrichis, ${d.chunks.pendingEnrichment} à enrichir)`);
  console.log(`taille indexée : ${(d.indexedBytes / (1024 * 1024)).toFixed(1)} Mo`);
  console.log(
    `embeddings     : ${e.done} faits, ${e.pending} en attente (entrées ${e.entries.done}/${e.entries.done + e.entries.pending}, ` +
      `blocs ${e.chunks.done}/${e.chunks.done + e.chunks.pending}, vidéos ${e.videos.done}/${e.videos.done + e.videos.pending}) — modèle ${e.model ?? 'aucun'}, index HNSW ${e.vectorIndex ? 'présent' : 'absent'}`,
  );
  if (d.comments.videos > 0) {
    console.log(`commentaires   : ${d.comments.total} sur ${d.comments.videos} vidéo(s), dernière collecte ${d.comments.lastFetchedAt ?? '?'}` +
      ` (${d.comments.pendingVectors} vecteur(s) et ${d.comments.pendingLabels} étiquetage(s) en attente)`);
  }
  for (const job of d.jobs) console.log(`jobs           : ${job.type} ${job.state} × ${job.count}`);
}
