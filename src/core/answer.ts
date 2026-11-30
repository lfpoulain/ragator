import type { Pool } from 'pg';
import { classify, type Route, type RoutedQuery } from './classify.js';
import type { RouteProposal } from './route.js';
import { tokenizeText } from '../norm/normalize.js';
import { MAX_HISTORY_TURNS, resolveFollowUp, sceneRefs, type SceneRef, type Turn } from './followup.js';
import { answerFromScenes } from './scene-memory.js';
import { chercher, type SearchResult } from './search.js';
import { rankByVideo } from './video-rank.js';
import { gestureOperation } from './operation.js';
import { mentionsActionTargets } from './requirements.js';
import { timestampedLink } from '../links.js';
import { analyzeQuestion, type QuestionAnalysis } from './analyze.js';
import { buildPassages, CorpusChangedError, evidenceBudgetChars } from './passages.js';
import { chercherPlan } from './search-plans.js';
import { expandQuery, type ExpansionResult } from './expansion.js';
import { extractParsedCitations, renderClaims, validateClaims, type AnswerMode, type Claim } from './citations.js';
import { chercherDescriptions, lireDescriptions } from './description-search.js';
import { listFromDescriptions, type DescriptionList } from './description-list.js';
import { answerExhaustive } from './exhaustive.js';
import { answerByVideo, retrievedClues } from './general.js';
import { ACTION_SYSTEM_PROMPT, SPECULATIVE_SYSTEM_PROMPT, actionNeighborhood, assessAction, corroboratedAlternative, uncertainAction } from './action-proof.js';
import { chronologicalRequirements, reviewOccurrence, scanChronologically, type FirstTimeResult } from './first-time.js';
import { corpusLine } from './collections.js';
import { namedProjectVideos } from './projects.js';
import { readSeries } from './series.js';
import { judgeFromConfig, type RelevanceJudge } from '../providers/judge.js';
import { entrySource, extractiveAnswer, groupSources, sourceOf, type AnswerSource } from './sources.js';
import { llmFromConfig, type LlmClient } from '../providers/llm.js';
import { embeddingFromConfig, type EmbeddingClient } from '../providers/embedding.js';
import { getMetaString } from '../db/meta.js';
import { buildUserPrompt, PROMPT_VERSION, REFUSAL, SYSTEM_PROMPT, SYSTEM_PROMPT_PROOF, answerSchema, type IdOf, type PromptItem, type PromptWindow } from '../prompts/answer.js';
import type { Kind, Scope } from './page.js';
import { getConfig } from '../config.js';

export type { AnswerMode, AnswerSource, Claim };

/**
 * Comment les preuves ont été trouvées, affiché sous la réponse : `vecteurs`, recherche classée (mots et
 * vecteurs) ; `mots`, recherche classée par mots seuls (plans, descriptions, ou vecteurs indisponibles) ;
 * `corpus`, lecture exhaustive du corpus (décompte exact, première / dernière mention) ; `chronologique`,
 * lecture du corpus puis juge moment par moment (« la première / dernière fois qu'ils… ») ; `série`, les
 * vidéos d'une série nommée par la question (« les vidéos de la régie ») lues en entier.
 */
export type Retrieval = 'vecteurs' | 'mots' | 'corpus' | 'chronologique' | 'série' | 'scènes citées';

export interface AnswerResult {
  question: string;
  /** Question effectivement traitée, après résolution d'une relance. */
  resolvedQuestion: string;
  route: Route;
  mode: AnswerMode;
  /** Analyse de la question par LLM, quand elle a eu lieu : mots-clés gardés, repli ou écarts. */
  analysis: {
    source: 'llm' | 'règles';
    action: boolean | null;
    keywords: string[];
    note: string | null;
    /** Marques ou modèles imposés, et objet d'une « première / dernière fois » (parcours chronologique). */
    required: string[];
    actionTargets: string[][];
    subject: string | null;
    /** Série nommée par la question et ses vidéos (filtre de la recherche). */
    series: { terms: string[]; videoIds: string[] } | null;
  } | null;
  answer: string;
  refused: boolean;
  /**
   * Affirmations validées, chacune appuyée sur au moins une source fournie ;
   * `relevance` : probabilité de pertinence de la vidéo selon JEV (questions générales).
   */
  claims: Claim[];
  citedSourceIds: string[];
  invalidCitations: string[];
  sources: AnswerSource[];
  /** Scènes auxquelles répond une relance. Une parole voisine peut fournir sa preuve. */
  sceneAnchors?: SceneRef[];
  /** Une relance peut accepter de consulter les autres épisodes du projet. */
  offeredEpisodeSearch?: boolean;
  /** Réponse approfondie (src/core/agent.ts) : recherches complémentaires faites, et si la synthèse a tenu. */
  agent?: { steps: Array<{ outil: 'chercher' | 'lire'; requête: string; sources: number }>; composed: boolean };
  /** Vidéos dont des passages ont été transmis au LLM (ou listés), dans l'ordre de pertinence. */
  consideredVideoIds: string[];
  /** Comment les preuves ont été trouvées ; `null` sans recherche (demande de précision). */
  retrieval: Retrieval | null;
  /** Décompte exact de la route `lister`, rendu par le code. */
  exhaustive: { term: string; scope: Scope; totalVideos: number; totalEntries: number; listedVideos: number } | null;
  expansion: ExpansionResult | null;
  degraded: boolean;
  degradedReason: string | null;
  model: string | null;
  promptVersion: string;
  corpusVersion: string;
  indexVersion: string;
  timings: { searchMs: number; llmMs: number; totalMs: number };
}

export interface AnswerInput {
  question: string;
  /** `extractif` : aucune génération, les preuves sont rendues telles quelles. */
  mode?: AnswerMode;
  /** Fenêtres candidates demandées à la recherche (défaut 50, 100 pour une question générale) ; le budget décide des passages transmis. */
  maxEvidence?: number;
  /** Expansion de requête autorisée (défaut vrai, toujours faux en extractif). */
  expand?: boolean;
  /** Échanges précédents du même fil (voir `turnOf`), 5 au plus : références seulement, jamais preuves. */
  history?: Turn[];
  /** Collection (créateur de contenu) à laquelle se limiter ; absente : toutes. */
  collection?: string;
  /** Circuit choisi par l'agent de la réponse approfondie, à la place de l'aiguillage. */
  forced?: ForcedRoute;
}

/** Les trois circuits qu'un agent peut demander : décompte exact, question précise, question générale. */
export interface ForcedRoute {
  circuit: 'compter' | 'trouver' | 'parcourir';
  /** Mot ou nom à compter (`compter`). */
  term?: string;
  order?: 'premiere' | 'derniere' | null;
}

export interface AnswerOptions {
  /** Fournisseur de discussion ; `null` force le repli extractif. Défaut : configuration. */
  llm?: LlmClient | null;
  /** Encodeur des questions pour `chercher` ; `null` force le lexical. Défaut : configuration. */
  embedder?: EmbeddingClient | null;
  /** LLM de l'analyse de la question ; défaut : celui de la réponse, jamais en mode extractif. `null` force les règles. */
  analyzer?: LlmClient | null;
  /** Juge de pertinence des questions générales ; défaut : JEV si `OPENROUTER_API_KEY`. */
  judge?: RelevanceJudge | null;
  /** Seuil de probabilité du juge ; défaut : `JUDGE_THRESHOLD`. */
  judgeThreshold?: number;
  /** Progression, pour un affichage au fil de l'eau (interface web) ; la réponse finale reste celle rendue. */
  onProgress?: (progress: AnswerProgress) => void;
  /** Réponse approfondie : l'agent choisit lui-même les circuits à partir de la question. Défaut : `RAGATOR_AGENT_PLAN=1`. */
  agentLeads?: boolean;
}

/**
 * Étapes d'une réponse en cours. `lignes` : affirmations d'un lot de rédaction déjà validées (questions
 * générales), dans l'ordre où les lots finissent ; la réponse finale les reprend dans l'ordre définitif.
 */
export type AnswerProgress =
  | { étape: 'analyse' }
  | { étape: 'recherche' }
  | { étape: 'jugement'; vidéos: number }
  | { étape: 'rédaction'; lots: number }
  | { étape: 'réponse' }
  | { étape: 'approfondissement'; outil: 'chercher' | 'lire'; requête: string }
  | { étape: 'synthèse' }
  | { étape: 'lignes'; answer: string; sources: AnswerSource[] };

/**
 * Fenêtres candidates demandées à la recherche ; le budget du modèle décide
 * des passages transmis, le LLM trie. Question précise : 50, un contexte
 * ciblé. Question générale : 100, pour ne perdre aucune vidéo (92 % des vidéos
 * attendues sont dans les 100 premières fenêtres, 82 % dans les 50).
 */
const FOCUSED_CANDIDATES = 50;
/** Budget de preuves d'une question précise (≈ contexte de 12 288 tokens) : 84-86 % de citations précises dès ce budget. */
const FOCUSED_BUDGET_CHARS = 25_000;
const GENERAL_CANDIDATES = 100;
/**
 * Questions générales : 1 000 fenêtres de la recherche profonde (~1 s), puis
 * vidéos classées par score cumulé (`rankByVideo`). Avec JEV : 2 fenêtres par
 * vidéo (le juge a besoin de contexte), toutes les vidéos candidates, jugées par
 * vagues (`JUDGE_WAVES`). En extractif : 1 fenêtre par vidéo, le budget tranche.
 */
const BY_VIDEO_DEPTH = 1000;
/** Essais de recherche quand le corpus change pendant la réponse (ingestion concurrente). */
const MAX_SEARCH_ATTEMPTS = 3;
const BY_VIDEO = {
  extractive: { perVideo: 1, maxVideos: 150 },
  judged: { perVideo: 2, maxVideos: Number.POSITIVE_INFINITY },
} as const;

/** Tokens réservés à la réponse : une question générale liste une affirmation par vidéo. */
function outputTokens(mode: AnswerMode, general: boolean): number {
  if (general) return 2000;
  const tokens = mode === 'court' ? 400 : 1000;
  // Petit modèle (`llm.proof`) : chaque affirmation porte aussi sa preuve recopiée (mesuré : sortie la plus
  // longue au ras des 400 tokens du mode court).
  return getConfig().llm?.proof ? Math.round(tokens * 1.5) : tokens;
}

interface Gathered {
  items: PromptItem[];
  windows: PromptWindow[];
  /** Sources citables, les plus pertinentes d'abord. */
  sources: Map<string, AnswerSource>;
  /** Lignes classées par la recherche, en excluant les lignes voisines ajoutées pour le contexte. */
  rankedIds?: ReadonlySet<string>;
  corpusVersion: string;
  indexVersion: string;
  degradedReason: string | null;
  note: string | null;
  expansion: ExpansionResult | null;
  retrieval: Retrieval;
}

function forcedProposal(forced: ForcedRoute): RouteProposal {
  const term = forced.term ? tokenizeText(forced.term).tokens.join(' ') : null;
  return {
    route: forced.circuit === 'compter' ? 'lister' : 'chercher',
    general: forced.circuit === 'parcourir',
    order: forced.circuit === 'trouver' ? null : (forced.order ?? null),
    term: term || null,
    alternatives: [],
  };
}

// ---------------------------------------------------------------------------
// Collecte des preuves, une fonction par route
// ---------------------------------------------------------------------------

async function gatherSearch(
  pool: Pool,
  question: string,
  routed: RoutedQuery,
  input: { maxEvidence: number | undefined; expand: boolean; mode: AnswerMode; wide: boolean },
  llm: LlmClient | null,
  embedder: EmbeddingClient | null | undefined,
  kind?: Kind,
  analysis: QuestionAnalysis | null = null,
): Promise<Gathered> {
  // Mots-clés et HyDE de l'analyse : questions générales seulement (une question précise est déjà à 98 %
  // au top 5 : des passages voisins font répondre le modèle au lieu de refuser).
  const broaden = routed.general && analysis !== null;
  const keywords = broaden ? analysis.keywords : [];
  const expansion =
    keywords.length === 0 && input.mode !== 'extractif' && input.expand && kind === undefined
      ? await expandQuery(pool, question, llm, routed.collection)
      : null;
  const wide = routed.general && input.wide && input.maxEvidence === undefined;
  const toolUse = wide && routed.scope !== 'ecran' && analysis?.actionTargets.length ? gestureOperation(analysis.gesture) : null;
  const focusToolScene = toolUse ? (window: SearchResult): SearchResult | undefined => {
    // Les descriptions complètes et leurs titres seront relus dans le même état du corpus.
    // Une entrée qui établit déjà le geste dans son propre texte peut guider le cadrage des 90 s.
    const entry = window.evidence.find((e) =>
      e.kind === (routed.scope === 'paroles' ? 'parole' : 'visuel') &&
      e.startS >= window.startS && toolUse.shown(e.text) &&
      mentionsActionTargets(analysis?.actionTargets ?? [], [e.text]));
    if (entry) return { ...window, bestEntry: entry, link: timestampedLink(window.videoId, entry.startS) };
  } : undefined;
  const searchInput: Parameters<typeof chercher>[1] = {
    // Série nommée par la question : la recherche porte sur le reste de la question, dans ses vidéos.
    query: (routed.videoIds && analysis?.series?.query) || question,
    limit: input.maxEvidence ?? (routed.general ? GENERAL_CANDIDATES : FOCUSED_CANDIDATES),
  };
  if (routed.videoId) searchInput.videoId = routed.videoId;
  if (routed.videoIds) searchInput.videoIds = routed.videoIds;
  if (routed.collection) searchInput.collection = routed.collection;
  if (kind) searchInput.kind = kind;
  // Tous les mots-clés en UNE liste lexicale (poids 40) : ils élargissent sans noyer la question.
  if (keywords.length > 0) searchInput.variants = [keywords.join(' ')];
  else if (expansion?.triggered) searchInput.variants = expansion.variants;
  if (broaden && analysis.hypothetical) searchInput.hypothetical = analysis.hypothetical;
  // Enrichissement des blocs : questions générales seulement (voir SearchOptions.enrichment).
  // Le texte entier des fenêtres ne sert pas ici : les passages transmis sont relus ligne à ligne.
  const searchOptions = { ...(embedder === undefined ? {} : { embedder }), enrichment: routed.general, windowText: false };
  const byVideo = routed.general && input.maxEvidence === undefined;
  // Question précise : au-delà de ~25 000 caractères, aucun gain mesuré, seulement de la latence.
  // Question générale jugée : aucun budget global, chaque lot de vidéos est un appel séparé.
  const budget = evidenceBudgetChars(outputTokens(input.mode, routed.general));
  const passageBudget = wide ? Number.POSITIVE_INFINITY : routed.general ? budget : Math.min(budget, FOCUSED_BUDGET_CHARS);
  let page: Awaited<ReturnType<typeof chercher>>;
  let results: SearchResult[];
  let passages: Awaited<ReturnType<typeof buildPassages>>;
  let changedNote: string | null = null;
  // Recherche et passages doivent venir du même état du corpus : une ingestion entre les deux relance la
  // recherche ; au troisième essai, les passages sont gardés tels quels et la réponse le signale.
  for (let attempt = 1; ; attempt++) {
    if (byVideo) {
      // Recherche par vidéo : une passe profonde, puis les meilleures fenêtres des meilleures vidéos.
      page = await chercher(pool, { ...searchInput, limit: BY_VIDEO_DEPTH }, { ...searchOptions, deep: true });
      results = rankByVideo(page.data.results, wide ? BY_VIDEO.judged : BY_VIDEO.extractive, focusToolScene);
    } else {
      page = await chercher(pool, searchInput, searchOptions);
      results = page.data.results;
      if (kind === 'visuel' && analysis?.observed && routed.scope === 'tout' && !results.length) {
        return gatherSearch(pool, question, routed, input, llm, embedder, undefined, analysis);
      }
    }
    try {
      passages = await buildPassages(
        pool,
        results,
        passageBudget,
        attempt < MAX_SEARCH_ATTEMPTS ? page.corpusVersion : undefined,
        wide ? 'complet' : 'mixte',
        kind === 'visuel',
      );
      if (attempt === MAX_SEARCH_ATTEMPTS) changedNote = 'corpus modifié pendant la réponse (mise à jour en cours)';
      break;
    } catch (err) {
      if (!(err instanceof CorpusChangedError)) throw err;
    }
  }
  const evidenceIds = new Set(results.flatMap((r) => [r.bestEntry.sourceId, ...r.evidence.map((e) => e.sourceId)]));
  const sources = new Map<string, AnswerSource>();
  const items = !routed.general && kind === undefined ? await descriptionItems(pool, question, routed, page.corpusVersion, embedder) : [];
  // Preuves d'abord (par pertinence), puis toute autre ligne transmise, citable elle aussi.
  for (const pass of [true, false]) {
    for (const passage of passages) {
      for (const entry of passage.entries) {
        if (evidenceIds.has(entry.sourceId) === pass && !sources.has(entry.sourceId)) {
          sources.set(entry.sourceId, entrySource(entry, passage));
        }
      }
    }
  }
  // Les lignes de description viennent après les passages : elles complètent, sans prendre leur place.
  for (const item of items) if (!sources.has(item.sourceId)) sources.set(item.sourceId, item.source);
  return {
    items: items.map(({ source: _source, ...item }) => item),
    windows: passages.map((p) => ({ videoId: p.videoId, title: p.title, publishedAt: p.publishedAt, startS: p.startS, endS: p.endS, entries: p.entries })),
    sources,
    rankedIds: evidenceIds,
    corpusVersion: page.corpusVersion,
    indexVersion: page.indexVersion,
    degradedReason: [page.data.degraded ? page.data.degradedReason : null, changedNote].filter(Boolean).join(' ; ') || null,
    note: null,
    expansion,
    retrieval: page.data.candidates.semantic > 0 ? 'vecteurs' : 'mots',
  };
}

/** Lignes de description jointes à une question précise, et part minimale de la question qu'elles doivent couvrir. */
const DESCRIPTION_LINES = 5;
const DESCRIPTION_MIN_COVERAGE = 0.5;
const DESCRIPTION_MAX_CHARS = 400;
/** Écart minimal (en écarts-types) entre une ligne et l'ensemble des lignes pour qu'elle compte comme proche par le sens. */
const DESCRIPTION_MIN_DEVIATION = 8;
/** Question précise refusée : la description des vidéos visées est lue en entier, jusqu'à ce nombre de vidéos (caractères par vidéo). */
const DESCRIPTION_READ_VIDEOS = 3;
const DESCRIPTION_READ_CHARS = 4_000;

/**
 * Voie des descriptions pour une question précise : les lignes les mieux classées, une par texte distinct.
 * Une ligne répétée d'une vidéo à l'autre (un crédit, un lien) dit dans combien de vidéos elle figure.
 */
async function descriptionItems(
  pool: Pool, question: string, routed: RoutedQuery, corpusVersion: string, given: EmbeddingClient | null | undefined,
): Promise<Array<PromptItem & { source: AnswerSource }>> {
  const scoped = routed.videoIds ?? (routed.videoId ? [routed.videoId] : undefined);
  // Le sens, quand l'encodeur réglé est celui des vecteurs publiés ; sinon les mots seuls.
  const embedder = given === undefined ? embeddingFromConfig(pool) : given;
  const queryVector = embedder && (await getMetaString(pool, 'embedding_model')) === embedder.model
    ? await embedder.embed([question], 'query').then((vectors) => vectors[0] ?? null).catch(() => null) : null;
  const hits = await chercherDescriptions(pool, question, {
    limit: DESCRIPTION_LINES, minCoverage: DESCRIPTION_MIN_COVERAGE, collection: routed.collection ?? undefined, videoIds: scoped, corpusVersion,
    queryVector, minDeviation: DESCRIPTION_MIN_DEVIATION,
  });
  return (hits ?? []).map((hit) => {
    const years = [...new Set([hit.videos[0]!.publishedAt, hit.videos.at(-1)!.publishedAt].flatMap((d) => d ? [d.slice(0, 4)] : []))];
    const shared = hit.videos.length > 1 ? ` — même ligne dans ${hit.videos.length} vidéos${years.length ? ` (${years.join(' à ')})` : ''}` : '';
    const line = hit.text.length > DESCRIPTION_MAX_CHARS ? `${hit.text.slice(0, DESCRIPTION_MAX_CHARS)}…` : hit.text;
    const base = { sourceId: hit.sourceId, videoId: hit.videoId, title: hit.title, publishedAt: hit.publishedAt, kind: 'description' as const };
    return { ...base, startS: null, endS: null, text: `${hit.section ? `[${hit.section}] ` : ''}${line}${shared}`, uncertainties: [], source: sourceOf(base, null, null, hit.text, hit.urls) };
  });
}

/** Preuves du parcours chronologique, suivies des pistes moins certaines. */
function gatheredFromScan(scan: FirstTimeResult): Gathered {
  const sources = new Map<string, AnswerSource>();
  // La vidéo retenue, et les vidéos plus anciennes (ou récentes) signalées en « éventuellement ».
  const passages = [...(scan.confirmed?.passages ?? []), ...scan.earlier.flatMap((e) => e.passages)];
  for (const passage of passages) {
    for (const entry of passage.entries) if (!sources.has(entry.sourceId)) sources.set(entry.sourceId, entrySource(entry, passage));
  }
  return {
    items: [],
    windows: passages.map((p) => ({ videoId: p.videoId, title: p.title, publishedAt: p.publishedAt, startS: p.startS, endS: p.endS, entries: p.entries })),
    sources,
    corpusVersion: scan.corpusVersion,
    indexVersion: scan.indexVersion,
    degradedReason: null,
    note: scan.confirmed ? null : 'Ces extraits constituent des pistes. Aucun passage examiné ne confirme la relation demandée.',
    expansion: null,
    retrieval: 'chronologique',
  };
}

/**
 * Série nommée par la question (« quand voit-on une femme dans les vidéos de la régie ? ») : ses vidéos
 * lues en entier, dans la portée de la question (plans seuls pour « on voit », « apparaît »), si elles
 * tiennent dans le contexte du modèle. La réponse peut être n'importe où dans la série, et rien ne la
 * signale à la recherche classée : « femme » ne ramenait pas le plan « … avec une collaboratrice et
 * l'un d'eux » (une vidéo de démonstration), ni par les mots ni par les vecteurs. `null` si le tout dépasse le budget :
 * la recherche classée, limitée à la série, prend le relais.
 */
async function gatherSeries(pool: Pool, routed: RoutedQuery, mode: AnswerMode): Promise<Gathered | null> {
  if (!routed.videoIds) return null;
  const kind: Kind | undefined = routed.scope === 'visuel' || routed.scope === 'ecran' ? 'visuel' : routed.scope === 'paroles' ? 'parole' : undefined;
  // Tout le contexte du modèle, sans le plafond des questions précises : ici, rien n'est classé.
  const read = await readSeries(pool, routed.videoIds, kind, evidenceBudgetChars(outputTokens(mode, false)), routed.collection ?? null);
  if (!read) return null;
  const sources = new Map<string, AnswerSource>();
  for (const passage of read.passages) {
    for (const entry of passage.entries) if (!sources.has(entry.sourceId)) sources.set(entry.sourceId, entrySource(entry, passage));
  }
  return {
    items: [],
    windows: read.passages.map((p) => ({ videoId: p.videoId, title: p.title, publishedAt: p.publishedAt, startS: p.startS, endS: p.endS, entries: p.entries })),
    sources,
    corpusVersion: read.corpusVersion,
    indexVersion: read.indexVersion,
    degradedReason: null,
    note:
      kind === 'visuel'
        ? 'Ces vidéos sont lues en entier, plans seuls ; ce sont des descriptions automatiques de plans : elles ne valent pas vérification de l’image.'
        : 'Ces vidéos sont lues en entier.',
    expansion: null,
    retrieval: 'série',
  };
}

/** Identifiants courts présentés au modèle, et leur correspondance vers les vraies sources. */
interface Aliases {
  idOf: IdOf;
  /** `s12` → identifiant réel de la source. */
  sourceOf: Map<string, string>;
  ids: string[];
}

/** Numérote `s1`, `s2`… les sources dans l'ordre où le modèle les lit (passages, puis extraits isolés). */
function aliasSources(gathered: Pick<Gathered, 'windows' | 'items'>): Aliases {
  const aliasOf = new Map<string, string>();
  const sourceOf = new Map<string, string>();
  const add = (sourceId: string) => {
    if (aliasOf.has(sourceId)) return;
    const alias = `s${aliasOf.size + 1}`;
    aliasOf.set(sourceId, alias);
    sourceOf.set(alias, sourceId);
  };
  for (const window of gathered.windows) for (const entry of window.entries) add(entry.sourceId);
  for (const item of gathered.items) add(item.sourceId);
  return { idOf: (sourceId) => aliasOf.get(sourceId) ?? sourceId, sourceOf, ids: [...sourceOf.keys()] };
}

/** Pour un geste matériel, l'incrustation seule ne dit pas ce qui a été appliqué à l'objet.
 * Le rédacteur et la validation lisent la même description, avec son identifiant original. */
function observedEvidence(gathered: Gathered): Gathered {
  const description = (text: string) => text.split(' | ÉCRAN : ')[0]!;
  return { ...gathered,
    windows: gathered.windows.map(w => ({ ...w, entries: w.entries.map(e => e.screenText?.length ? { ...e, screenText: null } : e) })),
    items: gathered.items.map(item => item.kind === 'visuel' ? { ...item, text: description(item.text) } : item),
    sources: new Map([...gathered.sources].map(([id, s]) => [id, s.kind === 'visuel' ? { ...s, excerpt: description(s.excerpt) } : s])),
  };
}

function writeFocused(
  llm: LlmClient,
  mode: 'court' | 'détaillé',
  question: string,
  action: boolean | 'conditional',
  evidence: Pick<Gathered, 'items' | 'windows' | 'note'>,
  aliases: Aliases,
  corpus: string | null,
  observed = false,
) {
  const proof = action || (getConfig().llm?.proof ?? false);
  let system = proof ? SYSTEM_PROMPT_PROOF : SYSTEM_PROMPT;
  if (action === true) system = ACTION_SYSTEM_PROMPT;
  if (action === 'conditional') system = SPECULATIVE_SYSTEM_PROMPT;
  if (observed) system += '\nPrivilégie le plan qui décrit le geste sur l’objet demandé, la personne qui le fait ou la vérification effective de son résultat. Une annonce, une inscription voisine ou un autre objet dans la même vidéo ne démontre pas ce geste.';
  if (/\bcombien\b/iu.test(question)) {
    system += '\nRéponds à la quantité demandée en une affirmation. Choisis en priorité la ligne de bilan qui donne explicitement le total et son unité, en chiffres ou en lettres. Un comptage d’extraits ou un rang dans une succession ne suffit pas à établir ce total. Si aucune ligne ne donne la valeur, signale que le total reste inconnu.';
  }
  return llm.chat(
    system,
    buildUserPrompt({ ...evidence, mode, question, corpus }, aliases.idOf),
    { maxTokens: outputTokens(mode, false), jsonSchema: answerSchema(aliases.ids, proof, action !== false), ...(observed ? { temperature: 0 } : {}) },
  );
}

/** Dans un projet identifié, les plans peuvent montrer en une ligne un geste peu commenté.
 * Si le plan ne l'établit pas, la lecture habituelle reprend avec les paroles et leur contexte. */
async function readDemonstration(llm: LlmClient, mode: 'court' | 'détaillé', question: string,
  evidence: Gathered, aliases: Aliases, corpus: string | null): Promise<string | null> {
  const seen = new Set<string>();
  const windows = evidence.windows.map(w => ({ ...w, entries: w.entries.filter(e => {
    if (e.kind !== 'visuel' || seen.has(e.sourceId)) return false;
    seen.add(e.sourceId);
    return true;
  }) })).filter(w => w.entries.length);
  if (!windows.length || seen.size === evidence.sources.size) return null;
  const visual = { windows, items: [], note: 'Quel plan montre précisément le geste demandé sur le bon objet ? Donne le détail qui répond à la question et recopie sa preuve dans la description du plan. Si seules des préparations ou un autre geste sont visibles, refuse.' };
  const ids = [...seen].map(aliases.idOf);
  const raw = await writeFocused(llm, mode, question, true, visual, { ...aliases, ids }, corpus, true);
  const claims = validateClaims(raw, evidence.sources, mode, aliases.sourceOf);
  return !claims.refused && claims.claims.length && claims.claims.every(c => c.preuve && c.sourceIds.every(id => seen.has(id))) ? raw : null;
}

async function gatherPlans(
  pool: Pool,
  question: string,
  routed: RoutedQuery,
  input: { maxEvidence: number | undefined; expand: boolean; mode: AnswerMode; wide: boolean },
  llm: LlmClient | null,
  embedder: EmbeddingClient | null | undefined,
): Promise<Gathered> {
  const planInput: Parameters<typeof chercherPlan>[1] = { query: routed.term ?? question, limit: input.maxEvidence ?? 12 };
  if (routed.collection) planInput.collection = routed.collection;
  if (routed.videoId) planInput.videoId = routed.videoId;
  if (routed.videoIds) planInput.videoIds = routed.videoIds;
  const page = await chercherPlan(pool, planInput);
  if (page.data.results.length === 0) {
    // Aucun plan ne contient le mot : recherche hybride restreinte aux plans.
    return gatherSearch(pool, question, routed, input, llm, embedder, 'visuel');
  }
  const items: PromptItem[] = [];
  const sources = new Map<string, AnswerSource>();
  for (const plan of page.data.results) {
    const screen = plan.screenText.length > 0 ? ` | ÉCRAN : ${plan.screenText.map((t) => `« ${t} »`).join(' | ')}` : '';
    const text = `${plan.planTitle} — ${plan.description}${screen}`;
    const base = { sourceId: plan.sourceId, videoId: plan.videoId, title: plan.title, publishedAt: plan.publishedAt, kind: 'visuel' as const };
    items.push({ ...base, startS: plan.startS, endS: plan.endS, text, uncertainties: plan.uncertainties });
    sources.set(plan.sourceId, sourceOf(base, plan.startS, plan.endS, text));
  }
  return {
    items,
    windows: [],
    sources,
    rankedIds: new Set(sources.keys()),
    corpusVersion: page.corpusVersion,
    indexVersion: page.indexVersion,
    degradedReason: null,
    note: 'Ces extraits sont des descriptions automatiques de plans : elles ne valent pas vérification de l’image.',
    expansion: null,
    retrieval: 'mots',
  };
}

/**
 * Réponse précise commencée sans attendre l'analyse de la question : recherche, passages, puis rédaction.
 * `raw` est l'appel de rédaction en cours, `null` s'il n'a pas lieu (aucune preuve, LLM indisponible).
 */
interface Speculation {
  gathered: Gathered;
  searchMs: number;
  llmStartedAt: number;
  raw: Promise<string> | null;
}

/**
 * Lance la réponse d'une question précise pendant que le LLM analyse la question. Pour une telle question,
 * la recherche ne dépend pas de l'analyse (mots-clés et extrait hypothétique ne servent qu'aux questions
 * générales) : les deux appels au LLM, l'un après l'autre, faisaient l'essentiel de l'attente (mesuré :
 * 2,0 s d'analyse puis 1,9 s de rédaction sur 4,4 s). Le prompt accepte une réponse factuelle ou une
 * preuve de geste ; `repondre` ne garde le résultat que si l'analyse confirme une question précise.
 */
async function speculatePrecise(
  pool: Pool,
  question: string,
  routed: RoutedQuery,
  settings: { maxEvidence: number | undefined; expand: boolean; mode: AnswerMode; wide: boolean },
  llm: LlmClient,
  embedder: EmbeddingClient | null | undefined,
  corpus: string | null,
  startedAt: number,
): Promise<Speculation> {
  const gathered = await gatherSearch(pool, question, routed, settings, llm, embedder);
  const searchMs = Date.now() - startedAt;
  const llmStartedAt = Date.now();
  const mode = settings.mode;
  if (mode === 'extractif' || gathered.sources.size === 0 || !(await llm.available())) return { gathered, searchMs, llmStartedAt, raw: null };
  const raw = writeFocused(llm, mode, question, 'conditional', gathered, aliasSources(gathered), corpus);
  // Si l'analyse écarte ce résultat, personne n'attend cet appel : son échec ne doit rien faire tomber.
  raw.catch(() => {});
  return { gathered, searchMs, llmStartedAt, raw };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Réponse citée : routage déterministe → outil de consultation →
 * expansion conditionnelle → génération → validation des citations. Sans
 * preuve : refus explicite, sans appel au LLM. Sans LLM ou sans citation
 * vérifiable : repli extractif signalé.
 */
export function repondre(pool: Pool, input: AnswerInput, options: AnswerOptions = {}): Promise<AnswerResult> {
  return answerQuestion(pool, input, options);
}

/** Recherche lancée en marge de la réponse, jointe à la fin si elle aboutit. */
interface SideWork {
  descriptions?: Promise<DescriptionList | null>;
}

async function answerQuestion(pool: Pool, input: AnswerInput, options: AnswerOptions, otherEpisodes?: string[]): Promise<AnswerResult> {
  const began = Date.now();
  const side: SideWork = {};
  const result = await answerRouted(pool, input, options, otherEpisodes, side);
  const list = side.descriptions ? await side.descriptions : null;
  if (!list) return result;
  // La liste des descriptions s'ajoute à la réponse. Elle la remplace quand celle-ci n'établit rien : un
  // refus, ou seulement des pistes non vérifiées.
  const unsettled = result.refused || (result.claims.length > 0 && result.claims.every((c) => c.missing));
  if (unsettled) {
    return {
      ...result, answer: list.answer, refused: false, claims: [], sources: list.sources,
      citedSourceIds: list.sources.map((s) => s.sourceId), consideredVideoIds: [...new Set([...result.consideredVideoIds, ...list.videoIds])],
      timings: { ...result.timings, totalMs: Date.now() - began },
    };
  }
  const known = new Set(result.sources.map((s) => s.sourceId));
  const added = list.sources.filter((s) => !known.has(s.sourceId));
  return {
    ...result,
    answer: `${result.answer}\n\n${list.answer}`,
    sources: [...result.sources, ...added],
    citedSourceIds: [...result.citedSourceIds, ...added.map((s) => s.sourceId)],
    consideredVideoIds: [...new Set([...result.consideredVideoIds, ...list.videoIds])],
    timings: { ...result.timings, totalMs: Date.now() - began },
  };
}

async function answerRouted(pool: Pool, input: AnswerInput, options: AnswerOptions, otherEpisodes: string[] | undefined, side: SideWork): Promise<AnswerResult> {
  const startedAt = Date.now();
  const mode = input.mode ?? 'détaillé';
  const llm = mode === 'extractif' ? null : options.llm !== undefined ? options.llm : llmFromConfig(pool);
  const judge = options.judge !== undefined ? options.judge : judgeFromConfig(pool);
  const settings = {
    mode,
    maxEvidence: input.maxEvidence === undefined ? undefined : Math.max(1, Math.min(input.maxEvidence, 100)),
    expand: mode !== 'extractif' && (input.expand ?? true),
    // Questions générales jugées par JEV : bien plus de candidats que le contexte d'un seul appel.
    wide: llm !== null && judge !== null,
  };
  const history = (input.history ?? []).slice(-MAX_HISTORY_TURNS);
  const progress = options.onProgress ?? (() => {});
  const sceneAnswer = await answerFromScenes(pool, input.question, mode, history, input.collection ?? null, llm, progress,
    (question, ids) => answerQuestion(pool, { ...input, question, history: [] }, options, ids));
  if (sceneAnswer) return sceneAnswer;
  const followUp = await resolveFollowUp(pool, input.question, history, input.collection ?? null);
  const question = followUp.question;
  // Analyse par LLM (aiguillage, mots-clés, HyDE) ; jamais en mode extractif sauf demande explicite.
  const analyzer = options.analyzer !== undefined ? options.analyzer : llm;
  if (!followUp.clarify && analyzer) progress({ étape: 'analyse' });
  // De quelle(s) chaîne(s) viennent les vidéos : première ligne des prompts (analyse, réponse, rédaction).
  const corpus = await corpusLine(pool, input.collection);
  // Question que les règles voient précise : la réponse part tout de suite, en même temps que l'analyse.
  const rules = classify(question);
  const speculative =
    !otherEpisodes && !followUp.clarify && analyzer && llm && (getConfig().llm?.speculate ?? false) &&
    rules.route === 'chercher' && !rules.general && !rules.order;
  const speculation = speculative
    ? speculatePrecise(
        pool,
        question,
        { ...rules, ...(followUp.videoId ? { videoId: followUp.videoId } : {}), ...(input.collection ? { collection: input.collection } : {}) },
        settings,
        llm,
        options.embedder,
        corpus,
        startedAt,
      )
    : null;
  speculation?.catch(() => {});
  const analysis = followUp.clarify || !analyzer ? null : await analyzeQuestion(pool, question, analyzer, corpus, input.collection, input.forced ? forcedProposal(input.forced) : undefined);
  const routed: RoutedQuery = followUp.clarify
    ? { ...classify(question), route: 'clarifier', reason: 'référence ambiguë' }
    : (analysis?.routed ?? classify(question));
  if (followUp.videoId) routed.videoId = followUp.videoId;
  if (input.collection) routed.collection = input.collection;
  if (analysis?.series) routed.videoIds = analysis.series.videoIds;
  const comparing = /\bcompar|\bentre (?:les|ces|la|le|l['’])/iu.test(question);
  const projects = analysis?.projects ?? [];
  const projectIds = !otherEpisodes && !routed.videoId && !routed.videoIds && routed.route === 'chercher' && !routed.order &&
    !routed.general && (!comparing || projects.length >= 2)
    ? await namedProjectVideos(pool, projects, input.collection ?? null, analysis?.observed && !comparing ? question : undefined) : null;
  if (projectIds) routed.videoIds = projectIds;
  if (otherEpisodes) Object.assign(routed, { route: 'chercher', general: false, order: null, videoId: null, videoIds: otherEpisodes });
  // Une demande de lien ou de fichier est une question précise : les descriptions sont dans la recherche.
  if (routed.route === 'infos') Object.assign(routed, { route: 'chercher', general: false, order: null });
  const base = {
    question: input.question,
    resolvedQuestion: question,
    route: routed.route,
    mode,
    promptVersion: PROMPT_VERSION,
    analysis: analysis
      ? {
          source: analysis.source,
          action: analysis.action,
          keywords: analysis.keywords,
          note: analysis.note,
          required: analysis.required.map((r) => r.term),
          actionTargets: analysis.actionTargets.map((group) => group.map((r) => r.term)),
          subject: analysis.subject?.term ?? null,
          series: analysis.series ? { terms: analysis.series.terms, videoIds: analysis.series.videoIds } : null,
        }
      : null,
  };

  if (routed.route === 'clarifier') {
    return {
      ...base,
      retrieval: null,
      answer:
        followUp.clarify ??
        'Précisez un terme : « toutes les vidéos où on parle de X », « dans quelle vidéo on voit Y », ou posez une question factuelle.',
      refused: true,
      claims: [],
      citedSourceIds: [],
      invalidCitations: [],
      sources: [],
      consideredVideoIds: [],
      exhaustive: null,
      expansion: null,
      degraded: false,
      degradedReason: null,
      model: null,
      corpusVersion: '',
      indexVersion: '',
      timings: { searchMs: 0, llmMs: 0, totalMs: Date.now() - startedAt },
    };
  }
  // Question qui attend des vidéos : les lignes de description qui y répondent, listées par le code.
  if (llm && !followUp.clarify && !otherEpisodes && (routed.route === 'lister' || (routed.route === 'chercher' && routed.general && !routed.order))) {
    side.descriptions = listFromDescriptions(pool, llm, question, {
      collection: routed.collection ?? undefined,
      videoIds: routed.videoIds ?? (routed.videoId ? [routed.videoId] : undefined),
      embedder: options.embedder === undefined ? embeddingFromConfig(pool) : options.embedder,
      corpus,
    }).catch(() => null);
  }
  if (routed.route === 'lister' && routed.term !== null) {
    return answerExhaustive(pool, { ...routed, term: routed.term }, base, startedAt);
  }

  progress({ étape: 'recherche' });
  const threshold = options.judgeThreshold ?? getConfig().judge?.threshold ?? 0.3;
  // « La première / dernière fois qu'ils… » : parcours chronologique (first-time.ts) ; s'il ne conclut pas,
  // ou si le juge échoue, le chemin général des questions générales prend le relais.
  // Sans sujet, la première exigence en tient lieu (« la première fois qu'ils utilisent la xTool P2 »).
  const subject = analysis?.subject ?? analysis?.required[0] ?? null;
  const requiredForScan = chronologicalRequirements(question, analysis?.required ?? []);
  let reviewMs = 0;
  const scan =
    routed.route === 'chercher' && routed.general && routed.order && subject && llm && judge && settings.wide
      ? await scanChronologically(
          pool,
          question,
          routed.order,
          subject,
          requiredForScan,
          judge,
          threshold,
          routed.collection ?? null,
          // Candidates par le sens : même encodeur que la recherche.
          { embedder: options.embedder === undefined ? embeddingFromConfig(pool) : options.embedder, hypothetical: analysis?.hypothetical ?? null },
          (vidéos) => progress({ étape: 'jugement', vidéos }),
          async (video) => {
            const start = Date.now();
            try {
              return await reviewOccurrence(video, question, requiredForScan, llm, subject);
            } finally {
              reviewMs += Date.now() - start;
            }
          },
        ).catch(() => null)
      : null;
  // Série lue en entier : une seule lecture, rédigée comme une question précise (pas de juge par vidéo).
  const series = !scan && !projectIds && !otherEpisodes && routed.route === 'chercher' && !routed.order ? await gatherSeries(pool, routed, mode) : null;
  if (series) routed.general = false;
  // L'analyse confirme une question précise, sans série ni ordre : la réponse déjà lancée est la bonne.
  const started =
    speculation && !series && !scan && routed.route === 'chercher' && !routed.general && !routed.order && !routed.videoIds
      ? await speculation
      : null;
  const initial = started
    ? started.gathered
    : series
    ? series
    : scan
    ? gatheredFromScan(scan)
    : routed.route === 'plan'
        ? await gatherPlans(pool, question, routed, settings, llm, options.embedder)
        : await gatherSearch(pool, question, routed, settings, llm, options.embedder,
            analysis?.observed && (projectIds || otherEpisodes) ? 'visuel' : undefined, analysis);
  const observed = analysis?.observed === true && !routed.general && !scan && (routed.route === 'chercher' || routed.route === 'plan');
  const gathered = observed ? observedEvidence(initial) : initial;
  const searchMs = started ? started.searchMs : Date.now() - startedAt - reviewMs;
  const all = [...gathered.sources.values()];

  const result = (fields: Partial<AnswerResult> & Pick<AnswerResult, 'answer' | 'refused' | 'sources'>): AnswerResult => ({
    ...base,
    claims: [],
    citedSourceIds: [],
    invalidCitations: [],
    consideredVideoIds: [...new Set([...gathered.sources.values()].map((s) => s.videoId))],
    exhaustive: null,
    retrieval: gathered.retrieval,
    expansion: gathered.expansion,
    degraded: gathered.degradedReason !== null,
    degradedReason: gathered.degradedReason,
    model: null,
    corpusVersion: gathered.corpusVersion,
    indexVersion: gathered.indexVersion,
    timings: { searchMs, llmMs: reviewMs, totalMs: Date.now() - startedAt },
    ...fields,
  });
  const extractive = (reason: string | null, extra: Partial<AnswerResult> = {}): AnswerResult => {
    // Sans rédacteur pour trier, une ligne de description retenue par la recherche passe devant : elle n'est
    // jointe que si elle couvre la question, et se perdrait derrière les passages.
    const written = all.filter((s) => s.kind === 'description').slice(0, 3);
    const shown = groupSources([...written, ...all.filter((s) => !written.includes(s))]).slice(0, 6);
    return result({
      answer: extractiveAnswer(shown, gathered.note),
      refused: false,
      sources: shown,
      citedSourceIds: shown.flatMap((s) => s.sourceIds),
      ...(reason === null ? {} : { degraded: true, degradedReason: reason }),
      ...extra,
    });
  };

  if (all.length === 0) {
    return result({ answer: scan ? 'Aucune occurrence confirmée dans les passages examinés.' : REFUSAL, refused: true, sources: [] });
  }
  if (mode === 'extractif') return extractive(null);
  if (!llm) return extractive('LLM non configuré : réponse extractive');
  if (!(await llm.available())) return extractive('LLM indisponible : réponse extractive');

  const llmStartedAt = started ? started.llmStartedAt : Date.now();
  const focused = (routed.route === 'chercher' || routed.route === 'plan') && !routed.general;
  const action = focused && analysis?.action === true;
  // L'analyse n'a pas dit si la question porte sur un geste : le rédacteur en décide, avec la consigne de preuve.
  const undecided = focused && (analysis?.action ?? null) === null;
  const writerFallback = (reason: string, extra: Partial<AnswerResult>): AnswerResult => {
    if (!action || !gathered.rankedIds) return extractive(reason, extra);
    const clues = retrievedClues(gathered.rankedIds, gathered.sources, routed.scope, analysis?.actionTargets ?? [], mode === 'court' ? 3 : 6, gestureOperation(analysis?.gesture));
    if (!clues.length) return result({ ...extra, answer: REFUSAL, refused: true, sources: [], degraded: true, degradedReason: reason });
    const citedSourceIds = clues.flatMap((clue) => clue.sourceIds);
    return result({
      ...extra, refused: false, claims: clues, citedSourceIds, sources: citedSourceIds.map((id) => gathered.sources.get(id)!),
      answer: [gathered.note, renderClaims(clues, gathered.sources, mode)].filter(Boolean).join('\n'),
      degraded: true, degradedReason: reason,
    });
  };
  const aliases = aliasSources(gathered);
  let raw: string;
  let issue: string | null = null;
  try {
    if (scan) {
      const claims = [...(scan.confirmed ? [scan.confirmed] : []), ...scan.earlier].flatMap((v) => v.claim ? [v.claim] : []);
      raw = JSON.stringify({ refus: claims.length === 0, claims });
      const partial = validateClaims(raw, gathered.sources, mode, aliases.sourceOf, true);
      if (partial.claims.length) {
        const cited = new Set(partial.claims.flatMap((c) => c.sourceIds));
        progress({ étape: 'lignes', answer: partial.answer, sources: groupSources([...cited].map((id) => gathered.sources.get(id)!)) });
      }
    } else if (routed.general && gathered.windows.length > 0) {
      if (!judge) return extractive('question générale sans juge (aucun mode choisi, ou clé absente) : réponse extractive');
      ({ raw, issue } = await answerByVideo(
        llm,
        judge,
        threshold,
        question,
        gathered.windows,
        aliases.idOf,
        {
          order: routed.order,
          required: analysis?.required ?? [],
          actionTargets: analysis?.actionTargets ?? [],
          rankedIds: gathered.rankedIds ?? [],
          scope: routed.scope,
          corpus,
          operation: gestureOperation(analysis?.gesture),
        },
        {
          onJudge: (vidéos) => progress({ étape: 'jugement', vidéos }),
          onWrite: (lots) => progress({ étape: 'rédaction', lots }),
          // Chaque lot rédigé, validé comme la réponse finale, part aussitôt vers l'affichage.
          onBatch: (claims) => {
            const partial = validateClaims(JSON.stringify({ refus: false, claims }), gathered.sources, mode, aliases.sourceOf, routed.order !== null);
            if (partial.claims.length === 0) return;
            const cited = [...new Set(partial.claims.flatMap((c) => c.sourceIds))];
            progress({ étape: 'lignes', answer: partial.answer, sources: groupSources(cited.map((id) => gathered.sources.get(id)!)) });
          },
        },
      ));
    } else {
      progress({ étape: 'réponse' });
      const demonstration = observed && (routed.videoId || routed.videoIds?.length)
        ? await readDemonstration(llm, mode, question, gathered, aliases, corpus).catch(() => null) : null;
      raw = demonstration ?? await ((!observed && started ? started.raw : null) ?? writeFocused(llm, mode, question, action || observed || (undecided && 'conditional'), gathered, aliases, corpus, observed));
    }
  } catch (err) {
    return writerFallback(`erreur LLM : ${err instanceof Error ? err.message : String(err)}`, { model: llm.model });
  }
  let validated = validateClaims(raw, gathered.sources, mode, aliases.sourceOf, routed.general && routed.order !== null);
  // Sans avis de l'analyse, une preuve recopiée sous chaque affirmation dit que le rédacteur a lu un geste.
  const provenByWriter = undecided && validated.claims.length > 0 && validated.claims.every((c) => c.preuve);
  if (action || observed || provenByWriter || (started?.raw && validated.refused && validated.claims.some((c) => c.preuve))) {
    const required = analysis?.required ?? [];
    const first = assessAction(validated, gathered.sources, mode, question, required, routed.scope);
    validated = first.validated;
    if (first.clue) {
      validated = uncertainAction(first.validated, first.clue);
      try {
        // Une série déjà lue en entier ne contient aucun nouvel extrait à chercher.
        const scene = gathered.retrieval === 'série' ? null : await actionNeighborhood(
          pool, first.clue.source, gathered.corpusVersion, gathered.sources, routed.scope, evidenceBudgetChars(outputTokens(mode, false)), question, required,
        );
        if (scene) {
          if (observed) scene.entries = scene.entries.map(entry => ({ ...entry, screenText: null }));
          const sources = new Map(scene.entries.map((entry) => [entry.sourceId, entrySource(entry, scene)]));
          const original = first.clue.source;
          const items: PromptItem[] = [];
          if (!sources.has(original.sourceId)) {
            sources.set(original.sourceId, original);
            items.push({ ...original, text: original.excerpt, uncertainties: [] });
          }
          const evidence = { windows: [scene], items, note: 'Compare la piste initiale et la scène. Si la prémisse est contredite, indique ce qui est réellement établi et cite la ligne décisive. Si une parole dépend de la précédente (projet, souhait, négation), cite les deux.' };
          const nearby = aliasSources(evidence);
          const alternative = corroboratedAlternative(first.clue, question, scene, routed.scope);
          if (alternative) {
            validated = { ...validated, refused: false, claims: [alternative], answer: renderClaims([alternative], sources, mode) };
          } else {
            const checked = await writeFocused(llm, mode, question, true, evidence, nearby, corpus, observed);
            const review = assessAction(validateClaims(checked, sources, mode, nearby.sourceOf), sources, mode, question, required, routed.scope);
            if (review.validated.claims.length) validated = review.validated;
            else if (review.clue) validated = uncertainAction(review.validated, review.clue);
          }
          for (const claim of validated.claims) for (const id of claim.sourceIds) gathered.sources.set(id, sources.get(id)!);
        }
      } catch (err) {
        issue = `relecture du passage indisponible : ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }
  // Refus d'une question précise. Ses mots désignent parfois la vidéo plus que ce qui est demandé sur elle
  // (« qui a monté la vidéo sur X ? », « le lien du fichier de Y ») : aucun classement ne retrouve alors la
  // bonne ligne. Une description est courte : le rédacteur relit en entier celle des vidéos visées, ou à
  // défaut des vidéos en tête de la recherche.
  if (focused && !scan && validated.refused && validated.claims.length === 0) {
    const aimed = routed.videoIds ?? (routed.videoId ? [routed.videoId] : [...new Set(gathered.windows.map((w) => w.videoId))].slice(0, DESCRIPTION_READ_VIDEOS));
    try {
      const lines = aimed.length > 0 && aimed.length <= DESCRIPTION_READ_VIDEOS
        ? await lireDescriptions(pool, aimed, DESCRIPTION_READ_CHARS, gathered.corpusVersion) : null;
      if (lines?.length) {
        const sources = new Map<string, AnswerSource>();
        const items: PromptItem[] = lines.map((line) => {
          const base = { sourceId: line.sourceId, videoId: line.videoId, title: line.title, publishedAt: line.publishedAt, kind: 'description' as const };
          sources.set(line.sourceId, sourceOf(base, null, null, line.text, line.urls));
          return { ...base, startS: null, endS: null, text: `${line.section ? `[${line.section}] ` : ''}${line.text}`, uncertainties: [] };
        });
        const evidence = { windows: [], items, note: 'Ces lignes sont la description écrite des vidéos que la question vise. Elles disent ce que les paroles ne disent pas : qui a fait la vidéo, les liens, les fichiers, les références.' };
        const described = aliasSources(evidence);
        const reread = validateClaims(await writeFocused(llm, mode, question, false, evidence, described, corpus), sources, mode, described.sourceOf);
        if (reread.claims.length > 0 && !reread.refused) {
          validated = reread;
          for (const claim of reread.claims) for (const id of claim.sourceIds) gathered.sources.set(id, sources.get(id)!);
        }
      }
    } catch (err) {
      issue = `lecture des descriptions indisponible : ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const timings = { searchMs, llmMs: reviewMs + Date.now() - llmStartedAt, totalMs: Date.now() - startedAt };
  const degradedReason = [gathered.degradedReason, issue].filter(Boolean).join(' ; ') || null;
  const common = {
    invalidCitations: validated.invalid,
    model: llm.model,
    timings,
    ...(issue === null ? {} : { degraded: true, degradedReason }),
  };
  if (validated.claims.length === 0) {
    if (validated.refused) return result({ answer: REFUSAL, refused: true, sources: [], ...common });
    if (validated.offSchema) return writerFallback('réponse hors du format imposé : repli extractif', common);
    return extractive('réponse sans citation vérifiable : repli extractif', common);
  }
  const cited = [...new Set(validated.claims.flatMap((c) => c.sourceIds))];
  let answer = validated.answer;
  if (routed.general && routed.order) {
    let heading: string;
    if (validated.claims.every((c) => c.missing !== undefined)) {
      heading = 'Aucune occurrence confirmée dans les passages examinés.';
    } else if (scan?.confirmed?.passages[0]?.publishedAt) {
      heading = `${routed.order === 'premiere' ? 'Première' : 'Dernière'} occurrence confirmée parmi les vidéos indexées examinées, par date de publication.`;
    } else if (scan?.confirmed) {
      heading = 'Occurrence retrouvée dans une vidéo de date inconnue. Son rang chronologique reste indéterminé.';
    } else {
      heading = routed.order === 'premiere' ? 'Passages retrouvés, de la vidéo la plus ancienne à la plus récente.' : 'Passages retrouvés, de la vidéo la plus récente à la plus ancienne.';
    }
    answer = `${heading}\n${answer}`;
  }
  return result({
    answer,
    refused: false,
    claims: validated.claims,
    citedSourceIds: cited,
    sources: groupSources(cited.map((id) => gathered.sources.get(id)!)),
    ...common,
  });
}

/** Échange à conserver dans l'historique d'un fil pour résoudre la relance suivante. */
export function turnOf(result: AnswerResult): Turn {
  // L'affichage peut fusionner les fiches de deux citations voisines. Garder le minutage
  // de chaque référence effectivement imprimée, dans son ordre de lecture.
  const byId = new Map(result.sources.flatMap(s => s.sourceIds.map(id => [id, s] as const)));
  const printed = extractParsedCitations(result.answer).flatMap(({ ref, startS }) => {
    const source = byId.get(ref);
    return source && startS !== null ? [{ videoId: source.videoId, sourceId: ref, startS }] : [];
  });
  const scenes = result.sceneAnchors ?? sceneRefs(printed.length ? printed : result.sources);
  return { question: result.resolvedQuestion, videoIds: [...new Set(result.sources.map((s) => s.videoId))],
    ...(scenes.length ? { scenes } : {}), ...(result.route === 'clarifier' && scenes.length ? { choosingScene: true } : {}),
    ...(result.offeredEpisodeSearch && scenes.length ? { offeredEpisodeSearch: true } : {}) };
}
