import type { Pool } from 'pg';
import { tokenizeText } from '../norm/normalize.js';
import { STOPWORDS } from '../norm/stopwords.js';
import { getMetaString } from '../db/meta.js';
import type { LlmClient } from '../providers/llm.js';
import { ANALYZE_SCHEMA, ANALYZE_SYSTEM_PROMPT, parseAnalysis } from '../prompts/analyze.js';
import { classify, type RoutedQuery } from './classify.js';
import { decideRoute, type RouteProposal } from './route.js';
import { lexique, resolveTerm } from './resolve.js';
import { findSeries, withoutSeries, type Series } from './series.js';
import { mentionsProject } from './projects.js';
import { actionTargetForms, coordinatedTargets } from './requirements.js';
import { gestureWords, type Gesture } from './operation.js';

/** Mots-clés gardés au plus (chacun devient une liste lexicale de la fusion). */
const MAX_KEYWORDS = 6;
/** Exigences gardées au plus : une question nomme rarement plus de deux marques ou modèles. */
const MAX_REQUIRED = 3;

/**
 * Marque, modèle ou nom propre imposé par la question (« une scie circulaire Ryobi »). `forms` : ses
 * écritures normalisées présentes dans le corpus (forme exacte, alias de marque, ou correction
 * orthographique) ; une vidéo qui n'en cite aucune ne prouve pas la réponse.
 */
export interface RequiredTerm {
  term: string;
  forms: string[];
  /** Tournures où une forme ne désigne pas la cible : le nom d'un outil (« fer à souder » n'est pas du fer soudé). */
  except?: string[];
  /** Catégorie : la cible est une consigne pour le juge et le rédacteur, pas un mot à retrouver. */
  semantic?: boolean;
}

export interface QuestionAnalysis {
  projects: string[];
  observed: boolean;
  routed: RoutedQuery;
  /** L'information demandée exige de vérifier une action ou son lien avec un objet. `null` : l'analyse ne l'a
   * pas dit (panne, champ absent) ; le rédacteur en décide alors lui-même. */
  action: boolean | null;
  /** Mots-clés proposés par le LLM et présents dans le corpus. */
  keywords: string[];
  /** Extrait hypothétique (HyDE), encodé pour la recherche sémantique ; jamais une preuve. */
  hypothetical: string | null;
  source: 'llm' | 'règles';
  /** Raison d'un repli sur les règles, ou mots-clés écartés. */
  note: string | null;
  /** Marques, modèles ou noms propres imposés par la question. */
  required: RequiredTerm[];
  /** Cibles explicites du geste dans les questions générales ; alternatives au sein d'un groupe. */
  actionTargets: RequiredTerm[][];
  /** Vocabulaire du geste précis que la question demande d'établir ; `null` sans geste précis. */
  gesture: Gesture | null;
  /** Objet d'une question « première / dernière fois qu'ils… » (parcours chronologique), présent dans le corpus. */
  subject: RequiredTerm | null;
  /**
   * Série de vidéos à laquelle la question se limite (« les vidéos de la régie »), ramenée par le code
   * aux vidéos dont le titre la nomme ; `query` : la question sans ce nom, sujet de la recherche.
   */
  series: (Series & { query: string }) | null;
}

/** Forme normalisée (celle du corpus) d'un terme. */
function normalized(term: string): string {
  return tokenizeText(term).tokens.join(' ');
}

/** Tous les mots signifiants du terme existent dans le vocabulaire du corpus. */
function inCorpus(term: string, words: ReadonlySet<string>): boolean {
  const tokens = tokenizeText(term).tokens.filter((t) => !STOPWORDS.has(t));
  return tokens.length > 0 && tokens.every((t) => words.has(t));
}

/**
 * Exigences proposées par le LLM, ramenées à une forme du corpus ; une exigence introuvable garde sa
 * forme normalisée (aucune vidéo ne la prouvera).
 */
async function resolveRequired(pool: Pool, terms: string[], corpusVersion: string, notes: string[], collection?: string): Promise<RequiredTerm[]> {
  const required: RequiredTerm[] = [];
  for (const term of terms.slice(0, MAX_REQUIRED)) {
    const resolved = await resolveTerm(pool, term, 'tout', corpusVersion, collection);
    if (resolved.status === 'resolved' && resolved.canonical) {
      if (resolved.fuzzy) notes.push(`exigence « ${term} » lue « ${resolved.canonical} »`);
      required.push({ term, forms: [resolved.canonical, ...resolved.aliases] });
    } else {
      const form = normalized(term);
      if (form) required.push({ term, forms: [form] });
    }
  }
  return required;
}

/**
 * Aiguillage et préparation de la recherche par LLM, validés par le code : la route proposée passe par
 * `decideRoute` (src/core/route.ts), les mots-clés absents du corpus sont écartés. Sans LLM, ou si l'appel
 * échoue, les règles décident. La portée (paroles/visuel/écran) et la vidéo citée restent celles des règles.
 */
/**
 * Verbes généraux : ils ne désignent aucun geste précis qu'un passage montrerait (« utiliser », « tester »).
 * Liste fermée de la langue, sans rapport avec le sujet des collections.
 */
const GENERIC_VERB = /^(?:utilis|reutilis|emplo[iy]|servi?|sert|test|essa[iy]|fai[st]|fass|font|fer[ao]|avoir|avai|ont$|aura|etre|sont$|etai|parl|montr|voir|voi[st]|voy|vu[es]*$|present|evoqu|mentionn|abord|pens|dire|dis|dit|expliqu|possed|regard)/;
/** Fin d'un dérivé qui qualifie le même mot (pluriel, féminin, adjectif) : « métal » → « métallique ». */
const DERIVED_ENDING = /^(?:s|x|e|es|ee|ees|ique|iques|eux|euse|euses|ier|iere|iers|ieres|ale|ales|aux)$/;

export async function analyzeQuestion(
  pool: Pool,
  question: string,
  llm: LlmClient | null,
  /** Ligne « Corpus : … » (`corpusLine`) : de quelle chaîne viennent les vidéos. */
  corpus: string | null = null,
  collection?: string,
  /** Route imposée par l'agent (réponse approfondie) : elle remplace celle que l'analyse propose. */
  forced?: RouteProposal,
): Promise<QuestionAnalysis> {
  const rules = classify(question);
  const fallback = (note: string | null): QuestionAnalysis => {
    return { routed: rules, action: null, projects: [], observed: false, keywords: [], hypothetical: null, source: 'règles', note, required: [],
      actionTargets: [], gesture: null, subject: null, series: null };
  };
  if (!llm) return fallback(null);

  const prompt = corpus ? `${corpus}\nQuestion : ${question}` : `Question : ${question}`;
  const request = (maxTokens: number) => llm.chat(ANALYZE_SYSTEM_PROMPT, prompt, { maxTokens, jsonSchema: ANALYZE_SCHEMA, temperature: 0 });
  let analysis: ReturnType<typeof parseAnalysis>;
  try {
    // Température 0 : la même question doit être aiguillée de la même façon (mesuré : sans elle, une question
    // mal orthographiée partait une fois sur deux en « clarifier »).
    const raw = (await request(400)).trim();
    analysis = parseAnalysis(raw);
    // Une sortie tronquée perd les contraintes du geste au repli. Reprendre une seule fois avec de la marge.
    if (!analysis && raw.startsWith('{') && !raw.endsWith('}')) analysis = parseAnalysis(await request(800));
  } catch (err) {
    return fallback(`analyse LLM impossible (${err instanceof Error ? err.message : String(err)}) : règles`);
  }
  if (!analysis) return fallback('analyse LLM illisible : règles');

  const corpusVersion = (await getMetaString(pool, 'corpus_version')) ?? '';
  const words = new Set(await lexique(pool, 'tout', corpusVersion, collection));
  const notes: string[] = [];

  // Sigle de moins de 3 lettres : il se confond avec un mot court ou une interjection (« ha » pour Home
  // Assistant comptait une enceinte de 2018) ; écarté des variantes.
  const proposedTerm = analysis.terme ? normalized(analysis.terme) : null;
  const decision = forced ? decideRoute(question, rules, forced, (term) => inCorpus(term, words), true) : decideRoute(question, rules, {
    // « infos » (un lien, un fichier, ce qui figure en description) : une question précise, dont les
    // descriptions sont des sources comme les paroles et les plans.
    route: analysis.route === 'infos' ? 'chercher' : analysis.route,
    general: analysis.route === 'infos' ? false : analysis.generale,
    order: analysis.ordre,
    term: proposedTerm,
    alternatives: analysis.alternatives.map(normalized).filter((t) => t && t !== proposedTerm && t.replace(/\s/g, '').length >= 3),
  }, (term) => inCorpus(term, words));
  const { route, general, order, term, alternatives } = decision;
  notes.push(...decision.notes);

  const seen = new Set<string>([normalized(question)]);
  const keywords: string[] = [];
  const dropped: string[] = [];
  for (const keyword of analysis.motsCles) {
    const key = normalized(keyword);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (inCorpus(key, words)) keywords.push(keyword);
    else dropped.push(keyword);
    if (keywords.length >= MAX_KEYWORDS) break;
  }
  if (dropped.length > 0) notes.push(`mots-clés absents du corpus écartés : ${dropped.join(', ')}`);

  const required = await resolveRequired(pool, analysis.exigences, corpusVersion, notes, collection);
  const action = analysis.action;
  const g = analysis.geste;
  const questionWords = ` ${normalized(question)} `;
  // Le modèle propose volontiers un geste pour un verbe général, ou en imagine un que la question ne nomme pas.
  // Le contrôle ne vaut que pour un geste que la question porte elle-même : son verbe, hors verbes généraux,
  // ou un outil nommé d'après lui.
  const specific = (word: string) => !GENERIC_VERB.test(normalized(word));
  const proposed: Gesture = { infinitives: g.infinitifs.filter(specific), forms: g.formes.filter(specific), participles: g.participes.filter(specific), nouns: g.noms.filter(specific) };
  const proposedForms = gestureWords(proposed);
  const sharesStart = (form: string, list: string[]) => list.some((word) => {
    let shared = 0;
    while (shared < form.length && shared < word.length && form[shared] === word[shared]) shared += 1;
    return shared >= 4 && shared >= 0.6 * Math.min(form.length, word.length);
  });
  // Un verbe pronominal (« se blesser », « se tromper ») dit ce qui arrive au sujet, pas un geste sur une chose.
  // Après un déterminant, le mot est un nom (« une scie ») : l'outil nommé ne dit pas quel geste le passage
  // décrira (on « coupe » à la scie), et l'exiger écartait les bons passages au banc.
  const spaced = questionWords.replaceAll('-', ' ');
  const verbInQuestion = gestureWords({ ...proposed, nouns: [] }).some((word) =>
    spaced.includes(` ${word} `) && !new RegExp(` (?:(?:se|s) (?:[a-z]+ ){0,2}|(?:un|une|le|la|les|des|du|de|d|l|au|aux|ce|cette|ces|leur|leurs|sa|son|ses) )${word} `).test(spaced));
  const gesture: Gesture | null = proposedForms.length > 0 && verbInQuestion ? proposed : null;
  const gestureForms = gestureWords(gesture);
  const namedAfterGesture = (form: string) => sharesStart(form, gestureForms);
  const equivalentsOf = (form: string) => analysis.equivalents
    .filter((e) => { const mot = normalized(e.mot); return mot === form || mot === form + 's' || mot + 's' === form; })
    .flatMap((e) => e.formes.map(normalized)).filter((f) => f.length > 1 && f.split(' ').length <= 2);
  // Un groupe d'outils tous nommés d'après le geste est attesté par ce geste. Dans un groupe qui mêle un
  // outil et une autre contrainte (« X ou Y laser »), le mot de la question reste exigé.
  const withGesture = (groups: RequiredTerm[][]): RequiredTerm[][] => groups.map((group) =>
    gestureForms.length && group.every((t) => namedAfterGesture(t.forms[0]!))
      ? group.map((t) => ({ ...t, forms: [...new Set([...t.forms, ...gestureForms])] })) : group);
  // Une cible qui est une catégorie (« métal », « matériaux de récupération ») ne se retrouve pas mot à mot :
  // la liste de ses membres change d'un appel à l'autre, et l'exiger écartait au hasard les bonnes vidéos
  // (mesuré : 8 à 35 vidéos attendues citées sur 41 selon la liste). Avec un geste précis, elle reste une
  // consigne pour le rédacteur (« souder du métal » n'est pas souder un circuit) ; sans geste, la question la
  // porte déjà, et le juge comme le rédacteur la lisent.
  const isCategory = (t: RequiredTerm) => equivalentsOf(normalized(t.term)).length > 0;
  const categoryTargets = (groups: RequiredTerm[][]): RequiredTerm[][] => groups.flatMap((group) =>
    !group.some(isCategory) ? [group] : gesture ? [group.map((t) => ({ ...t, semantic: true }))] : []);
  const targetable = general && action === true && !order;
  const actionTargets = targetable ? analysis.ciblesGeste.slice(0, MAX_REQUIRED).map((group) =>
    group.slice(0, MAX_REQUIRED).map((term) => ({ term, form: normalized(term) }))
      .filter(({ form }) => form.length > 1 && !STOPWORDS.has(form) && questionWords.includes(` ${form} `))
      .map(({ term, form }) => {
        // Dérivés du mot dans le vocabulaire de la collection (« métal » → « métallique ») : une transcription
        // qualifie plus souvent qu'elle ne nomme. Mots d'au moins cinq lettres : en deçà, le début est trop commun.
        const derived = form.length >= 5 && !form.includes(' ')
          ? [...words].filter((w) => w.length > form.length && w.startsWith(form) && DERIVED_ENDING.test(w.slice(form.length).replace(new RegExp(`^${form.at(-1)}(?=.{3})`), ''))).slice(0, 12) : [];
        const forms = actionTargetForms(form, [...derived, ...equivalentsOf(form)]);
        // « X à <verbe du geste> » nomme un outil d'après le geste : X n'y est pas la cible.
        const infinitives = (gesture?.infinitives ?? []).map(normalized).filter(Boolean);
        const except = forms.flatMap((f) => infinitives.flatMap((inf) => [`${f} a ${inf}`, `${f} de ${inf}`]));
        return { term, forms, ...(except.length ? { except } : {}) };
      }),
  ).filter((group) => group.length > 0) : [];
  // Sujet d'une « première / dernière fois » : seulement s'il existe dans le corpus (sinon, chemin général).
  const subject = analysis.sujet ? ((await resolveRequired(pool, [analysis.sujet], corpusVersion, notes, collection))[0] ?? null) : null;
  // Série nommée par la question : un filtre sur des vidéos, jamais un mot à chercher. Une vidéo citée par
  // son identifiant reste plus précise.
  const found = rules.videoId ? null : await findSeries(pool, analysis.serie, notes, collection);
  const series = found ? { ...found, query: withoutSeries(question, found.terms) } : null;
  // Le nom de la série parmi les mots-clés ramènerait les passages qui en parlent, pas le sujet.
  const seriesForms = new Set(found?.terms.map(normalized) ?? []);
  const subjectKeywords = keywords.filter((k) => !seriesForms.has(normalized(k)));
  const routed: RoutedQuery = {
    ...rules,
    route,
    general,
    term,
    alternatives,
    order,
    reason: `analyse LLM : ${route}${general ? ' (générale)' : ''}${order ? ` (${order === 'premiere' ? 'première' : 'dernière'} mention)` : ''}`,
  };
  return {
    routed,
    action,
    projects: analysis.projets.filter(p => mentionsProject(question, p)),
    observed: analysis.gesteObserve && routed.scope !== 'ecran' && routed.scope !== 'paroles',
    keywords: subjectKeywords,
    hypothetical: analysis.passage || null,
    source: 'llm',
    note: notes.length > 0 ? notes.join(' ; ') : null,
    required,
    actionTargets: targetable ? categoryTargets(withGesture(coordinatedTargets(question, actionTargets))) : [],
    gesture,
    subject: subject && inCorpus(subject.forms[0]!, words) ? subject : null,
    series,
  };
}
