import type { Page } from '../core/page.js';
import type { CommentSearchData } from '../core/comments-search.js';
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
    console.log(`\n${c.publishedAt.slice(0, 10)}  ${who}  ♥ ${c.likes}${c.matched ? `  [${c.matched}]` : ''}  — ${c.videoTitle}`);
    if (c.parent) console.log(`  en réponse à ${c.parent.author} : ${oneLine(c.parent.text, 160)}`);
    console.log(`  ${oneLine(c.text, 400)}`);
    for (const reply of c.channelReplies.slice(0, 2)) console.log(`  ↳ réponse de la chaîne : ${oneLine(reply.text, 200)}`);
    console.log(`  ${c.url}`);
  }
  if (data.comments.length === 0) console.log('Aucun commentaire.');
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
    console.log(`commentaires   : ${d.comments.total} sur ${d.comments.videos} vidéo(s), dernière collecte ${d.comments.lastFetchedAt ?? '?'}`);
  }
  for (const job of d.jobs) console.log(`jobs           : ${job.type} ${job.state} × ${job.count}`);
}
