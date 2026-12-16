import { describe, expect, it } from 'vitest';
import { createDecider, type DecisionQuestion } from '../../src/providers/judge.js';
import { COMMENT_LABEL_QUESTIONS, COMMENT_LABELS, commentLabelOf, commentState } from '../../src/prompts/comment-labels.js';
import { AccountRefusedError } from '../../src/providers/retry.js';

const QUESTIONS: Record<string, DecisionQuestion> = {
  positive: { instructions: 'Is the `comment` positive?', yes: 'Praise.', no: 'Anything else.' },
  question: { instructions: 'Does the `comment` ask a question?', yes: 'A request.', no: 'No request.' },
};
const STATE = { video_title: 'Titre', comment: 'Super, mais combien ça coûte ?' };

/** Faux fournisseur : note la requête reçue et rend la réponse donnée. */
function provider(answer: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, any> }> = [];
  const request = async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(answer), { status });
  };
  return { calls, request };
}

describe('décideur : plusieurs questions dans un appel', () => {
  it('OpenRouter : état en objet, questions « noul » nommées, une probabilité par question et le coût', async () => {
    const { calls, request } = provider({ answers: { positive: { type: 'noul', noul: 0.9 }, question: { type: 'noul', noul: 0.8 } }, usage: { cost: 0.00002 } });
    const decider = createDecider({ kind: 'jev', baseUrl: 'https://exemple.test/api/', apiKey: 'cle', model: 'un/modele', request });
    expect(await decider.decide(STATE, QUESTIONS)).toEqual({ positive: 0.9, question: 0.8 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://exemple.test/api/alpha/decisions');
    expect(calls[0]!.headers.Authorization).toBe('Bearer cle');
    expect(calls[0]!.body).toMatchObject({ model: 'un/modele', state: STATE });
    expect(calls[0]!.body.questions.question).toEqual({
      type: 'noul',
      instructions: 'Does the `comment` ask a question?',
      criteria: { true: { what: 'A request.' }, false: { what: 'No request.' } },
    });
    expect(decider.usage).toEqual({ calls: 1, cost: 0.00002 });
  });

  it('serveur local : état en texte, sans clé ni modèle', async () => {
    const { calls, request } = provider({ answers: { positive: { noul: 0.1 }, question: { noul: 0.7 } } });
    const decider = createDecider({ kind: 'local', baseUrl: 'http://juge:8000', request });
    expect(await decider.decide(STATE, QUESTIONS)).toEqual({ positive: 0.1, question: 0.7 });
    expect(calls[0]!.url).toBe('http://juge:8000/v1/systemone');
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect(calls[0]!.body.state).toBe('video_title: Titre\ncomment: Super, mais combien ça coûte ?');
    expect(calls[0]!.body.model).toBeUndefined();
  });

  it('OpenAI : une liste de questions « predicate », lues par leur nom', async () => {
    const { calls, request } = provider({ answers: [{ name: 'question', probability: 0.6 }, { name: 'positive', probability: 0.3 }] });
    const decider = createDecider({ kind: 'openai', baseUrl: 'https://exemple.test/v1', apiKey: 'cle', model: 'm', request });
    expect(await decider.decide(STATE, QUESTIONS)).toEqual({ positive: 0.3, question: 0.6 });
    expect(calls[0]!.url).toBe('https://exemple.test/v1/decisions');
    expect(calls[0]!.body.questions.map((q: { name: string; type: string }) => [q.name, q.type])).toEqual([['positive', 'predicate'], ['question', 'predicate']]);
    expect(calls[0]!.body.questions[0].instructions).toContain('Answer yes when: Praise.');
  });

  it('refuse une réponse sans probabilité pour une des questions', async () => {
    const { request } = provider({ answers: { positive: { noul: 0.9 } } });
    const decider = createDecider({ kind: 'jev', baseUrl: 'https://exemple.test/api', apiKey: 'cle', model: 'm', request });
    await expect(decider.decide(STATE, QUESTIONS)).rejects.toThrow('pas de probabilité pour « question »');
  });

  it('un crédit épuisé est un refus du compte, une autre erreur porte son statut', async () => {
    const refused = createDecider({ kind: 'jev', baseUrl: 'https://openrouter.ai/api', apiKey: 'cle', model: 'm', request: provider({ error: { message: 'Insufficient credits' } }, 402).request });
    await expect(refused.decide(STATE, QUESTIONS)).rejects.toBeInstanceOf(AccountRefusedError);
    const broken = createDecider({ kind: 'jev', baseUrl: 'https://exemple.test/api', apiKey: 'cle', model: 'm', request: provider({ error: 'non' }, 400).request });
    await expect(broken.decide(STATE, QUESTIONS)).rejects.toThrow('HTTP 400');
  });
});

describe('questions des étiquettes', () => {
  it('une question complète par étiquette, en anglais, qui cite le champ `comment`', () => {
    expect(Object.keys(COMMENT_LABEL_QUESTIONS)).toEqual([...COMMENT_LABELS]);
    for (const question of Object.values(COMMENT_LABEL_QUESTIONS)) {
      expect(question.instructions).toContain('`comment`');
      expect(question.yes.length).toBeGreaterThan(10);
      expect(question.no.length).toBeGreaterThan(10);
    }
  });

  it('reconnaît une étiquette par son nom français ou anglais', () => {
    expect(commentLabelOf('Négatif')).toBe('negative');
    expect(commentLabelOf(' positive ')).toBe('positive');
    expect(commentLabelOf('question')).toBe('question');
    expect(commentLabelOf('humour')).toBeNull();
  });

  it('l’état porte le titre, le commentaire, et le commentaire de tête pour une réponse', () => {
    expect(commentState('Titre', null, 'Bravo')).toEqual({ video_title: 'Titre', comment: 'Bravo' });
    expect(commentState('Titre', 'Question\n initiale', 'Pareil')).toEqual({ video_title: 'Titre', replying_to: 'Question initiale', comment: 'Pareil' });
    expect(commentState('Titre', null, 'x'.repeat(5000)).comment).toHaveLength(2000);
  });
});
