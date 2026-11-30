import type { Order, Route, RoutedQuery } from './classify.js';

/** Ce que l'analyse par LLM propose pour l'aiguillage ; termes déjà normalisés. */
export interface RouteProposal {
  route: Route;
  general: boolean;
  order: Order | null;
  term: string | null;
  alternatives: string[];
}

export interface RouteDecision extends RouteProposal {
  /** Écarts entre la proposition et la décision, pour le journal. */
  notes: string[];
}

/** Routes qui restreignent les preuves (`plan`, `infos`) ou renoncent à chercher (`clarifier`). */
const NARROW: ReadonlySet<Route> = new Set(['plan', 'infos', 'clarifier']);

/** Unités d'un décompte : il répond en vidéos et en occurrences, rien d'autre. */
const COUNT_UNIT = String.raw`(?:fois|vidéos?|épisodes?|moments?|passages?|extraits?|mentions?|occurrences?|apparitions?|citations?)`;
const NAMES_COUNT = new RegExp(String.raw`(?<!\p{L})(?:combien|partout|${COUNT_UNIT})(?!\p{L})`, 'iu');
const IS_COUNT_UNIT = new RegExp(`^${COUNT_UNIT}$`, 'iu');
const COUNTED_NOUN = /\bcombien\s+(?:de\s+|d['’])([\p{L}-]+)/iu;

/**
 * Trois familles : question précise, question générale, décompte. Le LLM choisit ; le code ne lui oppose que
 * des conditions vérifiables sans lui, et ne fait jamais qu'élargir vers la recherche.
 *
 * 0. « Première / dernière fois » écrit en toutes lettres : les règles décident seules (ordre, mention ou
 *    geste, terme). Une question que les règles lisent générale le reste.
 * 1. Une route étroite exige l'accord des règles. Mesuré : le LLM envoie en `plan` toute question « à quel
 *    moment voit-on… », dont la description longue ne tient pas dans un titre de plan, et en `clarifier` des
 *    questions mal orthographiées ou elliptiques qui se cherchent très bien.
 * 2. Un décompte exige que la question en demande un : une unité nommée (vidéos, fois, mentions…) ou une
 *    première / dernière mention. « Combien de pièces ont cassé ? » se résout dans la scène ; « ont-ils déjà
 *    parlé de X ? » attend une réponse, pas une liste de lignes.
 * 3. Un décompte exige un terme présent dans le corpus : on ne compte pas un mot que personne ne dit.
 */
export function decideRoute(
  question: string, rules: RoutedQuery, llm: RouteProposal, inCorpus: (term: string) => boolean,
  /** Choix d'un agent qui verra le résultat et pourra chercher autrement : seule la condition 3 s'applique. */
  trusted = false,
): RouteDecision {
  const notes: string[] = [];
  const proposal: RouteProposal = rules.order && !trusted
    ? { route: rules.route, general: rules.general, order: rules.order, term: rules.term, alternatives: llm.alternatives.filter((t) => t !== rules.term) }
    : llm;
  let route = proposal.route;
  let general = proposal.general || (rules.general && !trusted);
  if (!trusted && NARROW.has(route) && rules.route !== route) {
    notes.push(`route « ${route} » proposée sans accord des règles : recherche classée`);
    route = 'chercher';
  }
  if (!trusted && route === 'lister' && !proposal.order) {
    const counted = COUNTED_NOUN.exec(question)?.[1];
    if (counted !== undefined && !IS_COUNT_UNIT.test(counted)) {
      notes.push('quantité demandée dans le contenu : recherche de la valeur dans les extraits');
      route = 'chercher';
      general = false;
    } else if (!NAMES_COUNT.test(question)) {
      notes.push('décompte proposé pour une question qui ne demande ni vidéos ni occurrences : recherche générale');
      route = 'chercher';
      general = true;
    }
  }
  let term: string | null = null;
  let alternatives: string[] = [];
  if (route === 'lister' || route === 'plan') {
    const present = [proposal.term, ...proposal.alternatives].filter((t): t is string => !!t && inCorpus(t));
    if (present.length === 0) {
      notes.push(`terme « ${proposal.term ?? ''} » absent du corpus : recherche générale`);
      route = 'chercher';
      general = true;
    } else {
      [term = null, ...alternatives] = present;
    }
  }
  // Une première ou une dernière fois se cherche sur toute la chaîne, jamais dans une seule vidéo.
  if (route === 'chercher' && proposal.order) general = true;
  general = route === 'chercher' && general;
  const order = route === 'lister' || general ? proposal.order : null;
  return { route, general, order, term, alternatives, notes };
}
