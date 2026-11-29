import { foldAccents } from '../norm/normalize.js';

/**
 * Un geste demandé par la question est-il FAIT dans un passage, ou seulement nommé ? « On découpe le
 * panneau » le fait ; « les futures découpes », « on pourrait découper », « un cadre soudé » ne le font pas.
 *
 * Le vocabulaire du geste vient de l'analyse de la question (`QuestionAnalysis.gesture`) : le modèle donne,
 * pour le verbe de CETTE question, ses formes conjuguées, ses participes et les noms de l'action. Le code
 * n'en connaît aucun d'avance ; il n'applique que la grammaire, qui vaut pour n'importe quel sujet.
 */
export interface Gesture {
  /** Infinitifs (« découper »). */
  infinitives: string[];
  /** Formes conjuguées (« découpe », « découpent », « découpait », « découpant »). */
  forms: string[];
  /** Participes passés (« découpé », « découpée »). */
  participles: string[];
  /** Noms de l'action (« découpe », « découpage »). */
  nouns: string[];
}

export interface OperationMatch {
  /** Le passage montre ou décrit le geste en train d'être fait, ou fait. */
  shown(text: string): boolean;
  /** Le passage nomme le geste, sans forcément le faire. */
  mentioned(text: string): boolean;
}

const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = (list: string[]) => [...new Set(list.map((w) => foldAccents(w).trim()).filter((w) => /^[a-z][a-z-]{1,30}$/.test(w)))];

/** Contrôle du geste d'une question ; `null` si l'analyse n'en a pas relevé (question sans geste précis). */
export function gestureOperation(gesture: Gesture | null | undefined): OperationMatch | null {
  if (!gesture) return null;
  const finite = new Set(words(gesture.forms));
  const participles = new Set(words(gesture.participles));
  const infinitives = words(gesture.infinitives);
  const nounList = words(gesture.nouns);
  if (finite.size + participles.size + infinitives.length + nounList.length === 0) return null;
  // Formes telles qu'écrites : « découpé » se plie en « decoupe », comme le présent « découpe ».
  const accented = new Set(gesture.participles.map((w) => w.toLowerCase().trim()));
  const finiteSpellings = new Set(gesture.forms.map((w) => w.toLowerCase().trim()));
  const alternation = (list: string[]) => (list.length ? list.map(escaped).join('|') : '(?!)');
  const noun = alternation(nounList);
  const infinitive = alternation(infinitives);
  const past = /\b(?:ai|as|a|avons|avez|ont|avait|avaient|est|sont|ete)\s+(?:(?:aussi|ensuite|finalement|bien|deja)\s+)?$/;
  const inProgress = new RegExp(`\\ben train de (?:${infinitive})\\b`);
  const heading = new RegExp(`(?:^|\\b(?:et|puis) |,\\s*)(?:${noun})s?\\b`);
  const executing = new RegExp(`\\b(?:realis|effectu|execut|poursuiv|termin|continu)(?:e|ent|ons|ez|ant)\\s+(?:un|une|le|la|les|des|sa|ses|leur|leurs)\\s+(?:${noun})s?\\b`);
  const startWithResult = new RegExp(`\\b(?:lancement|demarrage) (?:de la |du |des )?(?:${noun})s?\\b.{0,75}\\b(?:extraction|retrait|recuperation|obtention) (?:des?|du|d['’])\\b`);
  const failed = new RegExp(`\\b(?:${noun})s? (?:ne (?:prend|tient|fonctionne) pas|(?:ratee?|manquee?|impossible)s?)\\b`);
  const mention = new RegExp(`\\b(?:(?:${noun})s?|${alternation([...finite, ...participles, ...infinitives])})\\b`);
  // « Un fer à souder », « une machine de découpe » nomment un outil, pas un geste.
  const toolName = new RegExp(`\\b(?:fers?|postes?|machines?|outils?|appareils?) (?:a|de) (?:${infinitive}|(?:${noun})s?)\\b`, 'g');
  const negated = /\b(?:pas|jamais|plus)\b/;

  function describesExecution(fragment: string): boolean {
    const flat = foldAccents(fragment).trim();
    if (!flat || /\b(?:on pourrait|il faudrait|si on|ils pourraient|avant de|au lieu de|sans avoir|comment faire)\b/.test(flat)) return false;
    if (heading.test(flat)) return !/\b(?:impossible|abandonne|a venir|deja realise|a prevoir|prevue?s?|future?s?|prochaine?s?)\b/.test(flat);
    if (executing.test(flat) || inProgress.test(flat) || startWithResult.test(flat)) return true;
    for (const match of fragment.matchAll(/\p{L}+/gu)) {
      const word = foldAccents(match[0]);
      const isFinite = finite.has(word);
      if (!isFinite && !participles.has(word)) continue;
      const before = foldAccents(fragment.slice(0, match.index));
      const after = foldAccents(fragment.slice(match.index + match[0].length)).trim();
      // Dans « les futures découpes », « découpes » est un nom, même si sa forme est aussi verbale.
      if (/\b(?:future?s?|prochaine?s?|eventuel(?:le)?s?|possible[s]?)\s*$/.test(before) ||
          /^(?:future?s?|prochaine?s?|prevue?s?)\b/.test(after)) continue;
      if (/\b(?:ne|n)\s*$/.test(before) && negated.test(after.split(' ', 2).join(' '))) continue;
      // « Un cadre soudé » désigne un état. « Elle a soudé le cadre » décrit le geste. Une forme qui est à la
      // fois un présent et un participe (« cuit », « peint ») n'est un présent qu'après son sujet.
      const written = match[0].toLowerCase();
      const bothForms = isFinite && accented.has(written);
      const afterSubject = /\b(?:il|elle|on|ils|elles|qui|ca|je|tu|nous|vous)\s+(?:(?:le|la|les|l|leur|lui|y|en)\s+)?$/.test(before);
      if (!isFinite || (accented.has(written) && !finiteSpellings.has(written)) || (bothForms && !afterSubject)) {
        if (past.test(before)) return true;
        continue;
      }
      if (!/\b(?:une|la|de|du|le|les|des|aux|leurs?|sa|cette)\s*$/.test(before) || /\b(?:on|ils?|elles?)\s+(?:le|la|les|leur)\s*$/.test(before)
        || /(?<!\p{L})\p{Lu}\p{Ll}+\s+(?:le|la|les|leur)\s*$/u.test(fragment.slice(0, match.index))) return true;
    }
    return false;
  }
  return {
    shown: (text) => !failed.test(foldAccents(text)) && text.split(/[|.!?;\n]+/u).some(describesExecution),
    mentioned: (text) => mention.test(foldAccents(text).replace(toolName, '')),
  };
}

/** Tous les mots du geste, pliés : un outil nommé d'après son geste (« perceuse », « mixeur ») s'y reconnaît. */
export function gestureWords(gesture: Gesture | null | undefined): string[] {
  return gesture ? words([...gesture.infinitives, ...gesture.forms, ...gesture.participles, ...gesture.nouns]) : [];
}
