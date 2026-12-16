import { basename } from 'node:path';
import type { Pool } from 'pg';
import { getConfig } from '../config.js';
import { canConnect, closePool, getPool } from '../db/pool.js';
import { prewarmVectorIndexes } from '../db/vector-index.js';
import { migrate } from '../db/migrate.js';
import { COMMENTS_FILENAME, ingestCommentsPaths } from '../core/comments.js';
import { chercherCommentaires, compterCommentaires, type CommentSort } from '../core/comments-search.js';
import { COMMENT_LABEL_NAMES, commentLabelOf } from '../prompts/comment-labels.js';
import { ingestPaths } from '../core/ingest.js';
import { embedPending, resetEmbeddings } from '../core/embed.js';
import { enrichPending } from '../core/enrich.js';
import { commentsSummary, updateCorpus } from '../core/update.js';
import { stats } from '../core/stats.js';
import { enrichLlmFromConfig } from '../providers/llm.js';
import { createWebServer } from '../web/server.js';
import { listCollections, resolveCollection } from '../core/collections.js';
import { readQuestionLog } from '../db/question-log.js';
import { ask } from './ask.js';
import { chat } from './chat.js';
import { printCommentCounts, printComments, printStats } from './print.js';
import { Args } from './args.js';
import { applyStoredSettings } from '../settings.js';

const USAGE = `Ragator — commandes :

Base et corpus
  npm run db:migrate                          applique les migrations
  npm run update [-- --surveiller <minutes>]  ingestion + enrichissement + vecteurs des vidéos nouvelles ou modifiées
  npm run ingest [-- <fichier|dossier>…]      étape 1 seule : ingestion des vidéos et des commentaires (défaut : CORPUS_DIR)
  npm run enrich [-- --videos N]              étape 2 seule : contexte et mots-clés des blocs de 30 s (LLM)
  npm run embed [-- --reset]                  étape 3 seule : vecteurs manquants et index HNSW (--reset : changement de modèle)
  npm run stats [-- --json]                   état du corpus indexé

Questions
  npm run ask -- "question" [--approfondi|--court|--extractif] [--sources N] [--collection clé] [--json]
  npm run chat [-- --detaille --collection clé] conversation avec relances (« et dans cette vidéo ? »)
  npm run collections                         chaînes du corpus (--collection limite une question à l'une d'elles)
  npm run comments [-- "question" --video id --collection clé --auteur pseudo --de spectateurs|chaine --tri pertinence|recents|aimes --depuis AAAA-MM-JJ --jusqu AAAA-MM-JJ --etiquette positif,question --seuil 0.5 --compter --limite N --json]
                                              commentaires YouTube : recherche par les mots et le sens, liste triée avec son compte exact, ou (--compter) décompte par étiquette
  npm run journal [-- --echecs --jours N]     questions posées (web, ligne de commande) ; --echecs : refus, rien de cité, erreurs
  npm run web [-- --port 3210 --mettre-a-jour] interface web locale (http://127.0.0.1:3210), recherche et administration
  npm run --silent mcp                        serveur MCP en stdio, pour un client IA`;

async function withDatabase(work: (pool: Pool) => Promise<number>): Promise<number> {
  if (!(await canConnect())) {
    console.error('PostgreSQL injoignable : vérifier DATABASE_URL (ou lancer `npm run db:up`).');
    return 2;
  }
  const pool = getPool();
  try {
    // Réglages enregistrés depuis l'interface (mode, clé, modèle) ; ils priment sur .env.
    if (process.argv[2] !== 'db:migrate') await applyStoredSettings(pool);
    return await work(pool);
  } finally {
    await closePool(pool);
  }
}

const commands: Record<string, (args: Args) => Promise<number>> = {
  'db:migrate': () =>
    withDatabase(async (pool) => {
      const result = await migrate(pool);
      for (const name of result.applied) console.log(`appliquée      : ${name}`);
      for (const name of result.alreadyApplied) console.log(`déjà appliquée : ${name}`);
      return 0;
    }),

  update: (args) =>
    withDatabase(async (pool) => {
      const minutes = args.int('--surveiller');
      const once = async () => {
        const started = Date.now();
        if (minutes !== undefined) await applyStoredSettings(pool);
        const report = await updateCorpus(pool, { llm: enrichLlmFromConfig(pool), log: (line) => console.log(line) });
        console.log(
          `[${new Date().toLocaleTimeString('fr-FR')}] ${report.ingested.length} vidéo(s) ingérée(s), ${report.enriched} bloc(s) enrichi(s), ` +
            `${report.embedded} vecteur(s), ${report.failures.length} échec(s) — ${((Date.now() - started) / 1000).toFixed(0)} s`,
        );
        if (report.comments.videos > 0) console.log(`  commentaires : ${commentsSummary(report.comments)}`);
        if (report.labeled > 0) console.log(`  ${report.labeled} commentaire(s) étiqueté(s)`);
        for (const note of report.notes) console.log(`  ${note}`);
        if (report.refused) console.error(`ARRÊT : ${report.refused.summary}`);
        return report.state === 'done' ? 0 : 1;
      };
      if (minutes === undefined) return once();
      console.log(`Surveillance de ${getConfig().corpusDir} toutes les ${minutes} min (Ctrl+C pour arrêter).`);
      for (;;) {
        try {
          await once();
        } catch (err) {
          console.error(`mise à jour en échec : ${err instanceof Error ? err.message : String(err)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, minutes * 60_000));
      }
    }),

  ingest: (args) =>
    withDatabase(async (pool) => {
      const paths = args.positional();
      const targets = paths.length > 0 ? paths : [getConfig().corpusDir];
      // Un fichier de commentaires nommé sur la ligne de commande n'est pas une vidéo ; un dossier porte les deux.
      const report = await ingestPaths(pool, targets.filter((path) => !COMMENTS_FILENAME.test(basename(path))));
      for (const r of report.results) {
        console.log(`${r.status.padEnd(10)} ${r.videoId}  entrées=${r.entries} fenêtres=${r.windows}${r.durationEstimated ? ' durée_estimée' : ''}`);
      }
      const comments = await ingestCommentsPaths(pool, targets);
      for (const r of comments.results) {
        console.log(`${r.status.padEnd(10)} ${r.videoId}  commentaires=${r.comments} ajoutés=${r.added} modifiés=${r.edited} retirés=${r.removed}`);
      }
      const failures = [...report.failures, ...comments.failures];
      for (const failure of failures) console.error(`ÉCHEC      ${failure.file}\n           ${failure.error}`);
      console.log(`\n${report.results.length + comments.results.length} fichier(s) traité(s), ${failures.length} échec(s).`);
      return failures.length > 0 ? 1 : 0;
    }),

  enrich: (args) =>
    withDatabase(async (pool) => {
      const llm = enrichLlmFromConfig(pool);
      if (!llm || !(await llm.available())) {
        console.error('Aucun modèle (mode à choisir dans Réglages) : rien à enrichir.');
        return 2;
      }
      const maxVideos = args.int('--videos');
      console.log(`Enrichissement des blocs avec ${llm.model}…`);
      const result = await enrichPending(pool, llm, {
        onProgress: (line) => console.log(line),
        ...(maxVideos === undefined ? {} : { maxVideos }),
      });
      console.log(
        `${result.chunks} bloc(s) enrichi(s) sur ${result.videos} vidéo(s), ${result.failedGroups} groupe(s) en échec, ` +
          `${result.pendingChunks} bloc(s) restant(s).` +
          (result.chunks > 0 ? ' Recalculer leurs vecteurs : npm run embed' : ''),
      );
      if (result.refused) console.error(`ARRÊT : ${result.refused.summary}`);
      return result.failedGroups > 0 || result.refused ? 1 : 0;
    }),

  embed: (args) =>
    withDatabase(async (pool) => {
      if (args.has('--reset')) {
        await resetEmbeddings(pool);
        console.log('Vecteurs et modèle effacés. Relancer « npm run embed » pour réindexer.');
        return 0;
      }
      const result = await embedPending(pool, { onProgress: (done, total) => process.stdout.write(`\rembeddings : ${done}/${total}`) });
      if (result.embedded > 0) process.stdout.write('\n');
      console.log(
        `${result.embedded} texte(s) encodé(s) avec ${result.model} ; ${result.pending} en attente.` +
          (result.complete ? ' Terminé.' : ' Interrompu : relancer pour continuer.') +
          (result.vectorIndexCreated ? ' Index HNSW construit.' : ''),
      );
      return 0;
    }),

  stats: (args) =>
    withDatabase(async (pool) => {
      const page = await stats(pool);
      if (args.has('--json')) console.log(JSON.stringify(page, null, 2));
      else printStats(page);
      return 0;
    }),

  collections: (args) =>
    withDatabase(async (pool) => {
      const list = await listCollections(pool);
      if (args.has('--json')) console.log(JSON.stringify(list, null, 2));
      else for (const c of list) console.log(`${c.key.padEnd(28)} ${String(c.videos).padStart(5)} vidéo(s)  ${c.channel}`);
      return 0;
    }),

  comments: (args) =>
    withDatabase(async (pool) => {
      const valued = ['--video', '--collection', '--auteur', '--de', '--tri', '--depuis', '--jusqu', '--limite', '--etiquette', '--seuil'];
      const query = args.positional(valued).join(' ').trim();
      const sorts: Record<string, CommentSort> = { pertinence: 'relevance', recents: 'recent', aimes: 'likes' };
      const sort = args.value('--tri');
      const from = args.value('--de');
      if (sort !== undefined && !sorts[sort]) throw new Error('--tri attend pertinence, recents ou aimes');
      if (from !== undefined && from !== 'spectateurs' && from !== 'chaine') throw new Error('--de attend spectateurs ou chaine');
      const collection = args.value('--collection');
      const dateFrom = args.value('--depuis');
      const dateTo = args.value('--jusqu');
      const limit = args.int('--limite');
      const labels = (args.value('--etiquette') ?? '').split(',').filter((name) => name.trim()).map((name) => {
        const label = commentLabelOf(name);
        if (!label) throw new Error(`--etiquette attend ${Object.values(COMMENT_LABEL_NAMES).join(', ')} (reçu « ${name} »)`);
        return label;
      });
      const threshold = args.value('--seuil') === undefined ? undefined : Number(args.value('--seuil'));
      if (threshold !== undefined && !(threshold > 0 && threshold < 1)) throw new Error('--seuil attend une probabilité entre 0 et 1');
      const filters = {
        ...(query ? { query } : {}),
        ...(from ? { from: from === 'chaine' ? ('channel' as const) : ('viewers' as const) } : {}),
        ...(collection ? { collection: await resolveCollection(pool, collection) } : {}),
        ...(args.value('--video') ? { videoId: args.value('--video')! } : {}),
        ...(args.value('--auteur') ? { author: args.value('--auteur')! } : {}),
        ...(dateFrom || dateTo ? { dateRange: { ...(dateFrom ? { from: dateFrom } : {}), ...(dateTo ? { to: dateTo } : {}) } } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        ...(threshold !== undefined ? { labelThreshold: threshold } : {}),
      };
      if (args.has('--compter')) {
        const counts = await compterCommentaires(pool, filters);
        if (args.has('--json')) console.log(JSON.stringify(counts.data, null, 2));
        else printCommentCounts(counts.data);
        return 0;
      }
      const { data } = await chercherCommentaires(pool, {
        ...filters,
        ...(sort ? { sort: sorts[sort]! } : {}),
        ...(limit ? { limit } : {}),
      });
      if (args.has('--json')) console.log(JSON.stringify(data, null, 2));
      else printComments(data);
      return 0;
    }),

  journal: (args) =>
    withDatabase(async (pool) => {
      const days = args.int('--jours');
      const limit = args.int('--limite');
      const list = await readQuestionLog(pool, {
        failures: args.has('--echecs'),
        ...(days === undefined ? {} : { days }),
        ...(limit === undefined ? {} : { limit }),
      });
      if (args.has('--json')) {
        console.log(JSON.stringify(list, null, 2));
        return 0;
      }
      for (const q of list) {
        const issue = q.error
          ? `ERREUR ${q.error}`
          : q.refused
            ? 'REFUS'
            : q.citedVideos.length === 0 && q.route !== 'clarifier' && q.route !== 'lister'
              ? 'RIEN DE CITÉ'
              : `${q.citedVideos.length} vidéo(s)`;
        console.log(
          `${q.askedAt.slice(0, 16)} ${q.origin.padEnd(3)} ${(q.route ?? '—').padEnd(9)} ${issue}${q.degradedReason ? ` [dégradé : ${q.degradedReason}]` : ''}` +
            `${q.collection ? ` (${q.collection})` : ''}
    ${q.question}${q.resolved ? `
    → ${q.resolved}` : ''}`,
        );
      }
      console.log(`
${list.length} question(s)${args.has('--echecs') ? ' en échec probable' : ''}.`);
      return 0;
    }),

  ask: (args) => {
    const question = args.positional(['--sources', '--collection']).join(' ').trim();
    if (!question) {
      console.error('Usage : npm run ask -- "question" [--court|--extractif] [--sources N] [--collection clé] [--json]');
      return Promise.resolve(1);
    }
    return withDatabase((pool) => ask(pool, question, args));
  },

  chat: (args) => withDatabase((pool) => chat(pool, args)),

  web: (args) =>
    withDatabase(async (pool) => {
      const port = args.int('--port') ?? 3210;
      // Dans le conteneur, WEB_HOST=0.0.0.0 : le port est publié par compose.yml (3210).
      const host = process.env.WEB_HOST || '127.0.0.1';
      // --mettre-a-jour : mise à jour du corpus au démarrage (conteneur tout-en-un), suivie dans l'administration.
      const server = createWebServer(pool, { updateOnStart: args.has('--mettre-a-jour') });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      console.log(`Ragator : http://127.0.0.1:${port}. Ctrl+C pour arrêter.`);
      // Index vectoriels et tables chargés en mémoire, sans retarder le démarrage : les premières questions n'attendent pas le disque.
      void prewarmVectorIndexes(pool).then((loaded) => {
        if (loaded.length > 0) console.log(`Recherche vectorielle chargée en mémoire : ${loaded.join(', ')}.`);
      });
      // Le serveur tourne jusqu'à l'arrêt du processus ; la base reste ouverte d'ici là.
      await new Promise<void>((resolve) => {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close(() => resolve()));
      });
      return 0;
    }),

};

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const run = command === undefined ? undefined : commands[command];
  if (!run) {
    console.log(USAGE);
    return 1;
  }
  return run(new Args(rest));
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
