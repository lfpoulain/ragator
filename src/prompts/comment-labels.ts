import type { DecisionQuestion } from '../providers/judge.js';

/**
 * Questions posées au modèle de décision sur chaque commentaire YouTube (`src/core/comments-label.ts`).
 * Une probabilité par question : un commentaire peut être à la fois une question et une suggestion, ou
 * n'être rien de tout cela (« First »).
 *
 * En anglais, la langue d'entraînement des modèles de décision (voir `JUDGE_QUESTION`) ; les champs de
 * l'état sont cités entre accents graves. Aucun vocabulaire d'une chaîne ou d'un domaine : les mêmes
 * questions valent pour tout corpus. Essai du 16/12 (liquid/d1.3-ultra, 16 commentaires écrits pour
 * l'essai, seuil 0,5) : toutes les étiquettes attendues. Pas encore mesuré sur de vrais commentaires.
 */
export const COMMENT_LABELS = ['positive', 'negative', 'question', 'suggestion', 'correction'] as const;
export type CommentLabel = (typeof COMMENT_LABELS)[number];

/** Toute modification des questions ou de l'état : changer la version réétiquette tous les commentaires. */
export const COMMENT_LABELS_VERSION = '1';

export const COMMENT_LABEL_QUESTIONS: Record<CommentLabel, DecisionQuestion> = {
  positive: {
    instructions: 'Does the `comment` express a positive opinion about the video or its authors?',
    yes: 'Praise, thanks, enthusiasm or approval, even short or expressed with emojis.',
    no: 'Neutral remarks, plain questions, criticism, or anything that is not clearly favourable.',
  },
  negative: {
    instructions: 'Does the `comment` express a negative opinion about the video or its authors?',
    yes: 'Criticism, disappointment, complaint or doubt about the video, its content or its result.',
    no: 'Neutral remarks, plain questions, praise, or a personal experience told without judging the video.',
  },
  question: {
    instructions: 'Does the `comment` ask a question that expects an answer?',
    yes: 'A real request for information, addressed to the authors or to other viewers.',
    no: 'No question, or a rhetorical one that expects no answer.',
  },
  suggestion: {
    instructions: 'Does the `comment` suggest an idea, an improvement, or a future video or project?',
    yes: 'A proposal of something to do, try, change or cover next.',
    no: 'An opinion or a question that proposes nothing to do.',
  },
  correction: {
    instructions: 'Does the `comment` point out a mistake or correct something said or done in the video?',
    yes: 'It states that something in the video is wrong, inaccurate or should have been done differently, and says what is right.',
    no: 'It reports no error in the video.',
  },
};

/** Nom français de chaque étiquette, pour la ligne de commande et l'outil MCP. */
export const COMMENT_LABEL_NAMES: Record<CommentLabel, string> = {
  positive: 'positif',
  negative: 'negatif',
  question: 'question',
  suggestion: 'suggestion',
  correction: 'correction',
};

/** Étiquette désignée par son nom français ou anglais, accents et casse indifférents ; `null` si inconnue. */
export function commentLabelOf(name: string): CommentLabel | null {
  const wanted = name.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  return COMMENT_LABELS.find((label) => label === wanted || COMMENT_LABEL_NAMES[label] === wanted) ?? null;
}

const COMMENT_CHARS = 2000;
const PARENT_CHARS = 300;

/** État soumis au modèle : le titre de la vidéo, le commentaire auquel il répond s'il y en a un, et le commentaire. */
export function commentState(videoTitle: string, parentText: string | null, text: string): Record<string, string> {
  return {
    video_title: videoTitle,
    ...(parentText !== null ? { replying_to: parentText.replace(/\s+/g, ' ').trim().slice(0, PARENT_CHARS) } : {}),
    comment: text.slice(0, COMMENT_CHARS),
  };
}
