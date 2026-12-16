import { getConfig } from '../config.js';
import { mapConcurrent } from '../core/concurrent.js';
import { configuredFetch, type ModelFetch } from './configured-fetch.js';
import { accountRefusal } from './retry.js';
import type { Pool } from 'pg';

/**
 * Juge de pertinence des questions générales : un modèle de DÉCISION servi par l'endpoint Decisions
 * d'OpenRouter (par défaut liquid/d1.3-ultra ; JEV de TypeSafe avant lui), pas un modèle de texte.
 * Pour chaque vidéo candidate, il rend la probabilité calibrée que ses extraits
 * répondent à la question ; le code garde celles au-dessus du seuil
 * (`JUDGE_THRESHOLD`). Facturé à l'entrée seulement : environ 0,0001 $ la décision.
 */
export interface RelevanceJudge {
  readonly model: string;
  /** Probabilité de pertinence (0 à 1) de chaque vidéo, dans l'ordre. */
  judge(question: string, videos: Array<{ title: string; text: string }>): Promise<number[]>;
  /** Décisions et coût facturé en dollars (`usage.cost`) depuis la création du juge. */
  readonly usage?: { calls: number; cost: number };
}

/**
 * Question posée à JEV, suivant sa documentation : en anglais (sa langue
 * d'entraînement principale, les autres sont moins précises), les champs de
 * l'état cités entre accents graves, et des critères structurés — une
 * définition et des exemples de chaque côté — car la frontière est subtile :
 * la question est prise au mot (« quand utilisent-ils X » exige qu'ils
 * l'utilisent). Les exemples et les données restent en français. Mesuré : même
 * rappel que la version française (85 %), précision estimée 79 % contre 78 % ;
 * sans critères, 81 % de rappel seulement.
 */
export const JUDGE_QUESTION = 'Do the `excerpts` of this video answer the `question`, taken literally?';
export const JUDGE_CRITERIA = {
  true: {
    what:
      'The excerpts show exactly what the question asks for, following its verb: if it asks when they use, test, build or do something, they actually do it in the video; if it asks when they talk about something, they genuinely discuss it, even briefly or in a sponsored segment. A required property (brand, material or model) must belong to the object involved in that action.',
    examples: [
      'question « Quand utilisent-ils une visseuse ? » ; excerpt « On visse les tasseaux avec la visseuse Ryobi. »',
      'question « Quand parlent-ils de leur chat ? » ; excerpt « On vous présente Khéops, notre chatte, qui dort sur l’établi. »',
    ],
  },
  false: {
    what:
      'The thing is only named, shown or evoked without the requested action taking place (talked about but not used, shown but not tested), the word has another meaning, or it is a call to action such as « abonnez-vous ».',
    examples: [
      'question « Quand utilisent-ils une visseuse ? » ; excerpt « Le sponsor du jour propose une visseuse à prix réduit. »',
      'question « Quand parlent-ils de leur chat ? » ; excerpt « Posez vos questions dans le chat du live. »',
      'question « Quand découpent-ils une plaque de cuivre ? » ; excerpt « On découpe la plaque en aluminium et on range le fil de cuivre. »',
    ],
  },
};

/**
 * Critères du juge local (Aplomb) : ceux de JEV, plus stricts sur les verbes d'action. Aplomb laisse
 * passer les simples mentions bien plus que JEV (précision 9 à 21 % sur « quand utilisent-ils… »).
 * Exemples sur d'autres sujets que ceux des questions de référence, pour ne pas biaiser la mesure.
 */
export const JUDGE_CRITERIA_LOCAL = {
  true: {
    what:
      'The excerpts show exactly what the question asks for, following its verb. For use, test, build, make or do: the action is actually performed in this video, on screen or described as being done now. A required brand, material or model refers to the object being used. For talk about: they genuinely discuss the subject, even briefly or in a sponsored segment.',
    examples: [
      ...JUDGE_CRITERIA.true.examples,
      'question « Quand utilisent-ils une scie circulaire ? » ; excerpt « PLAN : un homme découpe le panneau de contreplaqué à la scie circulaire. »',
    ],
  },
  false: {
    what:
      'For use, test, build, make or do, any of these is NOT enough: the thing is only named, recommended, bought, unboxed, sponsored, planned for later, recalled from another video, or merely visible in the background. Also false: the word has another meaning, or it is a call to action such as « abonnez-vous ».',
    examples: [
      ...JUDGE_CRITERIA.false.examples,
      'question « Quand utilisent-ils une scie circulaire ? » ; excerpt « On a reçu une nouvelle scie circulaire, on la testera dans une prochaine vidéo. »',
      'question « Quand utilisent-ils une perceuse à colonne ? » ; excerpt « PLAN : l’atelier, avec la perceuse à colonne posée au fond, pendant qu’ils parlent du projet. »',
      'question « Quand peignent-ils ? » ; excerpt « Comme on l’avait fait dans la vidéo sur le meuble, on avait peint en blanc. »',
    ],
  },
};

/** Extraits envoyés au juge au plus par vidéo (le coût et la latence suivent la longueur). */
const MAX_VIDEO_CHARS = 6000;
const TIMEOUT_MS = 30_000;
/** Panne passagère du serveur (5xx) : deux nouveaux essais en quelques secondes. */
const RETRY_DELAYS_MS = [1_000, 3_000];
/**
 * Fournisseur qui bride (429) : attentes plus longues, communes à toutes les décisions en cours. Mesuré le
 * 03/12 sur liquid/d1.3-ultra : le bridage dure plusieurs secondes et deux essais rapprochés ne suffisaient
 * pas, la réponse retombait sur des extraits bruts.
 */
const BUSY_DELAYS_MS = [1_000, 3_000, 8_000, 15_000];
/** Attente demandée par le fournisseur (Retry-After) acceptée au plus. */
const MAX_RETRY_AFTER_MS = 30_000;

function clip(text: string): string {
  return text.length > MAX_VIDEO_CHARS ? `${text.slice(0, MAX_VIDEO_CHARS)}\n…` : text;
}

interface DecisionEndpoint {
  label: string;
  model: string;
  url: string;
  headers: Record<string, string>;
  /** Corps de la requête : JEV prend l'état en objet ; d1 local, en texte. */
  body: (question: string, video: { title: string; text: string }) => Record<string, unknown>;
  parallel: number;
  retryDelaysMs: number[];
  /** Attentes après un 429, une par nouvel essai. */
  busyDelaysMs: number[];
  request: ModelFetch;
  /** Probabilité lue dans la réponse ; `undefined` : réponse sans probabilité. Défaut : format de JEV. */
  read?: (body: unknown) => number | undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Frein commun aux décisions d'un juge. Un 429 concerne le compte, pas une vidéo : toutes les décisions
 * attendent ensemble, et moitié moins partent à la fois ensuite ; le débit remonte d'un cran toutes les
 * huit réussites. Sans lui, 32 décisions réessayaient chacune de leur côté et entretenaient le bridage.
 */
function createBrake(parallel: number) {
  let limit = Math.max(1, parallel);
  let active = 0;
  let pausedUntil = 0;
  let streak = 0;
  const waiting: Array<() => void> = [];
  // Les décisions réveillées repassent par l'entrée : une pause décidée entre-temps les retient aussi.
  const wake = () => {
    for (const resume of waiting.splice(0, Math.max(0, limit - active))) resume();
  };
  return {
    async enter(): Promise<void> {
      for (;;) {
        for (let wait = pausedUntil - Date.now(); wait > 0; wait = pausedUntil - Date.now()) await sleep(wait);
        if (active < limit) {
          active += 1;
          return;
        }
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
    leave(): void {
      active -= 1;
      wake();
    },
    /** Le fournisseur bride : pause commune ; le débit n'est réduit qu'une fois par pause. */
    slow(ms: number): void {
      const now = Date.now();
      if (now >= pausedUntil) limit = Math.max(1, Math.floor(limit / 2));
      streak = 0;
      pausedUntil = Math.max(pausedUntil, now + ms);
    },
    ok(): void {
      streak += 1;
      if (streak >= 8 && limit < parallel) {
        limit += 1;
        streak = 0;
        wake();
      }
    },
  };
}

/** Attente demandée par l'en-tête Retry-After (en secondes), bornée ; absente ou illisible : `undefined`. */
function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
}

/** Ce qu'il faut pour envoyer une décision et la réessayer : commun au juge de pertinence et au décideur. */
type Transport = Pick<DecisionEndpoint, 'url' | 'parallel' | 'retryDelaysMs' | 'busyDelaysMs' | 'request'>;

/** Envoi d'une décision sous le frein commun, avec ses nouveaux essais (429, 5xx). Rend la dernière réponse reçue. */
function createSender(endpoint: Transport) {
  const brake = createBrake(endpoint.parallel);
  /** `init` est refait à chaque essai : le délai d'expiration repart de zéro. */
  return async (init: () => RequestInit): Promise<Response> => {
    for (let busy = 0, failed = 0; ; ) {
      await brake.enter();
      let response: Response;
      try {
        response = await endpoint.request(endpoint.url, init());
      } finally {
        brake.leave();
      }
      if (response.ok) {
        brake.ok();
        return response;
      }
      const wait = response.status === 429 ? endpoint.busyDelaysMs[busy++] : response.status >= 500 ? endpoint.retryDelaysMs[failed++] : undefined;
      if (wait === undefined) return response;
      // Corps abandonné : libère la connexion avant le prochain essai.
      const pause = response.status === 429 ? Math.max(wait, retryAfterMs(response) ?? 0) : wait;
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) brake.slow(pause);
      else await sleep(pause);
    }
  };
}

/** Une décision oui/non (« noul ») par vidéo, sur une API au format de JEV. */
function decisionJudge(endpoint: DecisionEndpoint): RelevanceJudge {
  const usage = { calls: 0, cost: 0 };
  const send = createSender(endpoint);
  return {
    model: endpoint.model,
    usage,
    judge: (question, videos) =>
      mapConcurrent(videos, endpoint.parallel, async (video) => {
        const response = await send(() => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...endpoint.headers },
          body: JSON.stringify(endpoint.body(question, video)),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }));
        if (!response.ok) throw new Error(`${endpoint.label} HTTP ${response.status} : ${(await response.text()).slice(0, 200)}`);
        const body = (await response.json()) as { answers?: { decision?: { noul?: number } }; usage?: { cost?: number } };
        usage.calls += 1;
        usage.cost += body.usage?.cost ?? 0;
        const p = endpoint.read ? endpoint.read(body) : body.answers?.decision?.noul;
        if (typeof p !== 'number') throw new Error(`${endpoint.label} : réponse sans probabilité`);
        return p;
      }),
  };
}

const QUESTIONS = { decision: { type: 'noul', instructions: JUDGE_QUESTION, criteria: JUDGE_CRITERIA } };
const QUESTIONS_LOCAL = { decision: { type: 'noul', instructions: JUDGE_QUESTION, criteria: JUDGE_CRITERIA_LOCAL } };

interface JudgeOptions {
  baseUrl: string;
  /** Décisions à la fois (1 par défaut). */
  parallel?: number;
  retryDelaysMs?: number[];
  /** Attentes après un 429 ; par défaut celles de `retryDelaysMs` s'il est donné, sinon plus longues. */
  busyDelaysMs?: number[];
  request?: ModelFetch;
}

/** Modèle de décision via OpenRouter (`POST /api/alpha/decisions`, format de JEV) : une décision oui/non (« noul ») par vidéo. */
export function jevJudge(options: JudgeOptions & { apiKey: string; model: string }): RelevanceJudge {
  const { model } = options;
  return decisionJudge({
    label: /\/jev\b/i.test(model) ? 'JEV' : model.replace(/^.*\//, ''),
    model,
    url: `${options.baseUrl.replace(/\/+$/, '')}/alpha/decisions`,
    headers: { Authorization: `Bearer ${options.apiKey}` },
    body: (question, video) => ({ model, state: { question, video_title: video.title, excerpts: clip(video.text) }, questions: QUESTIONS }),
    parallel: options.parallel ?? 1,
    retryDelaysMs: options.retryDelaysMs ?? RETRY_DELAYS_MS,
    busyDelaysMs: options.busyDelaysMs ?? options.retryDelaysMs ?? BUSY_DELAYS_MS,
    request: options.request ?? fetch,
  });
}

/**
 * Juge local : tout serveur de décision sur la machine qui répond sur `POST /v1/systemone` au format
 * de JEV (Aplomb 1, docker/juge ; essayés aussi : Liquid d1-3B, Clef-flash, servis par
 * llama.cpp). Mêmes questions et critères que JEV ; l'état est un texte (champs nommés comme ceux que
 * cite la question). Une décision à la fois : la carte est partagée avec le LLM, et le parallèle
 * n'apporte rien (mesuré sur llama.cpp : 1,5 décision/s seul comme à 4).
 */
export function localJudge(options: JudgeOptions): RelevanceJudge {
  return decisionJudge({
    label: 'juge local',
    model: 'local',
    url: `${options.baseUrl.replace(/\/+$/, '')}/v1/systemone`,
    headers: {},
    body: (question, video) => ({
      state: `question: ${question}\nvideo_title: ${video.title}\nexcerpts:\n${clip(video.text)}`,
      questions: QUESTIONS_LOCAL,
    }),
    parallel: options.parallel ?? 1,
    retryDelaysMs: options.retryDelaysMs ?? RETRY_DELAYS_MS,
    busyDelaysMs: options.busyDelaysMs ?? options.retryDelaysMs ?? BUSY_DELAYS_MS,
    request: options.request ?? fetch,
  });
}

/** Critères en une consigne : l'API Decisions d'OpenAI ne prend qu'un texte par question. */
const OPENAI_INSTRUCTIONS = [
  JUDGE_QUESTION,
  `Answer yes when: ${JUDGE_CRITERIA.true.what}`,
  ...JUDGE_CRITERIA.true.examples.map((example) => `- yes: ${example}`),
  `Answer no when: ${JUDGE_CRITERIA.false.what}`,
  ...JUDGE_CRITERIA.false.examples.map((example) => `- no: ${example}`),
].join('\n');
/** Question refusée par le modèle : ni oui ni non. La vidéo reste, rangée « à vérifier ». */
const UNANSWERED = 0.45;

/**
 * Juge par l'API Decisions d'OpenAI (`POST /v1/decisions`) : une question « predicate » par vidéo, dont la
 * réponse est une probabilité. Mêmes question et critères que JEV, donnés en une seule consigne.
 */
export function openAiJudge(options: JudgeOptions & { apiKey: string; model: string }): RelevanceJudge {
  const { model } = options;
  return decisionJudge({
    label: 'OpenAI Decisions',
    model,
    url: `${options.baseUrl.replace(/\/+$/, '')}/decisions`,
    headers: { Authorization: `Bearer ${options.apiKey}` },
    body: (question, video) => ({
      model,
      input: `question: ${question}\nvideo_title: ${video.title}\nexcerpts:\n${clip(video.text)}`,
      questions: [{ type: 'predicate', name: 'decision', instructions: OPENAI_INSTRUCTIONS }],
    }),
    read: (body) => {
      const answer = (body as { answers?: Array<{ type?: string; probability?: unknown }> }).answers?.[0];
      if (answer?.type === 'refusal') return UNANSWERED;
      return typeof answer?.probability === 'number' ? answer.probability : undefined;
    },
    parallel: options.parallel ?? 1,
    retryDelaysMs: options.retryDelaysMs ?? RETRY_DELAYS_MS,
    busyDelaysMs: options.busyDelaysMs ?? options.retryDelaysMs ?? BUSY_DELAYS_MS,
    request: options.request ?? fetch,
  });
}

let shared: { key: string; pool: Pool | undefined; judge: RelevanceJudge } | null = null;

/** Juge configuré (`config.judge` : JEV ou juge local), ou `null` sans clé OpenRouter. Une instance par configuration : ses compteurs couvrent le processus. */
export function judgeFromConfig(pool?: Pool): RelevanceJudge | null {
  const config = getConfig();
  const { judge } = config;
  if (!judge) return null;
  const key = JSON.stringify([config.mode, judge]);
  if (shared?.key !== key || shared.pool !== pool) {
    const options = { ...judge, request: configuredFetch('judge', config, pool) };
    shared = { key, pool, judge: judge.kind === 'jev' ? jevJudge(options) : judge.kind === 'openai' ? openAiJudge(options) : localJudge(options) };
  }
  return shared.judge;
}

/** Une question oui/non posée au modèle de décision : sa consigne, et ce qui fait répondre oui ou non. */
export interface DecisionQuestion {
  instructions: string;
  yes: string;
  no: string;
}

/**
 * Modèle de décision interrogé hors du jugement des vidéos : plusieurs questions nommées sur un même état,
 * une probabilité par question (mesuré le 16/12 sur liquid/d1.3-ultra : cinq questions dans un appel coûtent
 * environ 37 % de moins que cinq appels). Sert à étiqueter les commentaires (`src/core/comments-label.ts`).
 */
export interface Decider {
  readonly model: string;
  /** Décisions à la fois. */
  readonly parallel: number;
  /** Probabilité (0 à 1) de chaque question, par son nom. L'état est fait de champs nommés, cités par les consignes. */
  decide(state: Record<string, string>, questions: Record<string, DecisionQuestion>): Promise<Record<string, number>>;
  /** Appels et coût facturé en dollars depuis la création du décideur. */
  readonly usage: { calls: number; cost: number };
}

const stateText = (state: Record<string, string>) => Object.entries(state).map(([name, value]) => `${name}: ${value}`).join('\n');

/**
 * Décideur sur l'un des trois services du juge (`JudgeSettings.kind`). Formats : celui de JEV pour OpenRouter
 * et pour le serveur local (état en objet ou en texte, questions « noul » nommées) ; une liste de questions
 * « predicate » pour l'API Decisions d'OpenAI, lues par leur nom, sinon par leur rang.
 */
export function createDecider(options: JudgeOptions & { kind: 'jev' | 'local' | 'openai'; apiKey?: string; model?: string }): Decider {
  const base = options.baseUrl.replace(/\/+$/, '');
  const model = options.kind === 'local' ? 'local' : (options.model ?? '');
  const url = options.kind === 'jev' ? `${base}/alpha/decisions` : options.kind === 'local' ? `${base}/v1/systemone` : `${base}/decisions`;
  const parallel = options.parallel ?? 1;
  const send = createSender({
    url,
    parallel,
    retryDelaysMs: options.retryDelaysMs ?? RETRY_DELAYS_MS,
    busyDelaysMs: options.busyDelaysMs ?? options.retryDelaysMs ?? BUSY_DELAYS_MS,
    request: options.request ?? fetch,
  });
  const usage = { calls: 0, cost: 0 };
  const noul = (questions: Record<string, DecisionQuestion>) =>
    Object.fromEntries(
      Object.entries(questions).map(([name, q]) => [name, { type: 'noul', instructions: q.instructions, criteria: { true: { what: q.yes }, false: { what: q.no } } }]),
    );
  return {
    model,
    parallel,
    usage,
    async decide(state, questions) {
      const names = Object.keys(questions);
      const body =
        options.kind === 'jev'
          ? { model, state, questions: noul(questions) }
          : options.kind === 'local'
            ? { state: stateText(state), questions: noul(questions) }
            : {
                model,
                input: stateText(state),
                questions: names.map((name) => ({
                  type: 'predicate',
                  name,
                  instructions: `${questions[name]!.instructions}\nAnswer yes when: ${questions[name]!.yes}\nAnswer no when: ${questions[name]!.no}`,
                })),
              };
      const response = await send(() => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }));
      if (!response.ok) {
        const text = await response.text();
        throw accountRefusal(response.status, url, text) ?? new Error(`modèle de décision HTTP ${response.status} : ${text.slice(0, 200)}`);
      }
      const answer = (await response.json()) as { answers?: unknown; usage?: { cost?: number } };
      usage.calls += 1;
      usage.cost += answer.usage?.cost ?? 0;
      const read = (name: string, index: number): unknown => {
        if (Array.isArray(answer.answers)) {
          const list = answer.answers as Array<{ name?: string; probability?: unknown }>;
          return (list.find((a) => a?.name === name) ?? list[index])?.probability;
        }
        return (answer.answers as Record<string, { noul?: unknown }> | undefined)?.[name]?.noul;
      };
      const probabilities: Record<string, number> = {};
      names.forEach((name, index) => {
        const p = read(name, index);
        if (typeof p !== 'number' || !(p >= 0 && p <= 1)) throw new Error(`modèle de décision : pas de probabilité pour « ${name} »`);
        probabilities[name] = p;
      });
      return probabilities;
    },
  };
}

/** Décideur du juge configuré, ou `null` sans juge. */
export function deciderFromConfig(pool?: Pool): Decider | null {
  const config = getConfig();
  const { judge } = config;
  if (!judge) return null;
  return createDecider({ kind: judge.kind, baseUrl: judge.baseUrl, apiKey: judge.apiKey, model: judge.model, parallel: judge.parallel, request: configuredFetch('judge', config, pool) });
}
