import { tokenizeText } from '../norm/normalize.js';
import type { RequiredTerm } from './analyze.js';

/**
 * Chaque groupe est obligatoire ; ses termes sont interchangeables uniquement si la question les
 * relie explicitement par « ou ». Un terme que l'analyse a reformulé sans le situer reste obligatoire.
 */
export function requiredGroups(question: string, required: RequiredTerm[]): RequiredTerm[][] {
  if (required.length < 2) return required.map((term) => [term]);
  // Le « où » interrogatif ne coordonne pas deux options. Garder une frontière avant de plier les accents.
  const text = ' ' + question.split(/(?<!\p{L})où(?!\p{L})/iu).map((part) => tokenizeText(part).tokens.join(' ')).join(' | ') + ' ';
  const mentions = required.map((term) => {
    let start = Infinity;
    let end = Infinity;
    for (const form of [term.term, ...term.forms]) {
      const words = tokenizeText(form).tokens.join(' ');
      if (!words) continue;
      const at = text.indexOf(` ${words} `);
      if (at >= 0 && (at < start || (at === start && at + words.length + 1 > end))) {
        start = at;
        end = at + words.length + 1;
      }
    }
    return { term, start, end };
  }).sort((a, b) => a.start - b.start);

  const groups: RequiredTerm[][] = [];
  let previousEnd = Infinity;
  for (const { term, start, end } of mentions) {
    const between = previousEnd <= start && Number.isFinite(start) ? text.slice(previousEnd, start).trim() : '';
    // Les mots d'un autre objet ou d'une autre proposition ne suffisent pas à rendre les termes interchangeables.
    if (/^(?:et )?ou(?: bien)?(?: (?:avec|de|en))?(?: (?:le|la|les|un|une|des|du|l))?$/.test(between)) {
      groups.at(-1)!.push(term);
    } else {
      groups.push([term]);
    }
    previousEnd = end;
  }
  return groups;
}

/** Groupes sans aucune forme attestée dans le texte normalisé des lignes de preuve. */
export function missingRequiredGroups(groups: RequiredTerm[][], norm: string): RequiredTerm[][] {
  const padded = ` ${norm} `;
  return groups.filter((group) => !group.some((term) => term.forms.some((form) => padded.includes(` ${form} `))));
}

/** Le rédacteur décrit parfois un conseil ou une mention comme résultat d'une recherche d'usages réels. */
export function onlyReportsAction(claim: string, question: string): boolean {
  const indirect = /(?<!\p{L})(?:recommand|conseill|preconis|mentionn|evoqu|envisag|sugger|signal|parl)(?:e|ent|er|ez|ons|ait|aient|e[es]?)(?!\p{L})/u;
  const opening = tokenizeText(claim).tokens.slice(0, 5).join(' ');
  return indirect.test(opening) && !indirect.test(tokenizeText(question).tokens.join(' '));
}
