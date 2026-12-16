import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { ingestCommentsDocument, type CommentsDocument } from '../../src/core/comments.js';
import { labelPending, pendingLabels } from '../../src/core/comments-label.js';
import { chercherCommentaires, compterCommentaires } from '../../src/core/comments-search.js';
import { ingestPaths } from '../../src/core/ingest.js';
import { stats } from '../../src/core/stats.js';
import { updateCorpus } from '../../src/core/update.js';
import { closePool } from '../../src/db/pool.js';
import type { Decider } from '../../src/providers/judge.js';
import { AccountRefusedError } from '../../src/providers/retry.js';
import { dbAvailable, FIXTURES_DIR, getTestPool, resetDatabase, setupDatabase } from './helpers.js';

const VIDEO = 'Gu8bnHQaG5s';
const COMMENTS_FILE = join(FIXTURES_DIR, 'comments', `comments--${VIDEO}.json`);
const fixture = () => JSON.parse(readFileSync(COMMENTS_FILE, 'utf8')) as CommentsDocument;

/** Décideur sans réseau : une probabilité tranchée selon des mots du commentaire. `fail` : ce qu'il lève à la place. */
function keywordDecider(fail?: (comment: string) => Error | null): Decider & { states: Array<Record<string, string>> } {
  const usage = { calls: 0, cost: 0 };
  const states: Array<Record<string, string>> = [];
  return {
    model: 'mots-cles',
    parallel: 2,
    usage,
    states,
    async decide(state) {
      const text = state.comment ?? '';
      const error = fail?.(text);
      if (error) throw error;
      usage.calls += 1;
      usage.cost += 0.00002;
      states.push(state);
      return {
        positive: /super|merci|👏/i.test(text) ? 0.9 : 0.1,
        negative: /trop fin/i.test(text) ? 0.8 : 0.1,
        question: text.includes('?') ? 0.95 : 0.05,
        suggestion: /devriez|pourriez/i.test(text) ? 0.9 : 0.1,
        correction: 0.0512,
      };
    },
  };
}

(dbAvailable ? describe : describe.skip)('étiquettes des commentaires', () => {
  let pool: Pool;
  const ids = (data: { comments: Array<{ commentId: string }> }) => data.comments.map((c) => c.commentId).sort();
  const unlabeled = async () =>
    (await pool.query<{ comment_id: string }>('SELECT comment_id FROM comments WHERE labels IS NULL ORDER BY comment_id')).rows.map((r) => r.comment_id);

  beforeAll(async () => {
    pool = getTestPool();
    await setupDatabase(pool);
    await resetDatabase(pool);
    expect((await ingestPaths(pool, [FIXTURES_DIR])).failures).toEqual([]);
    await ingestCommentsDocument(pool, 'exemple', JSON.stringify(fixture()));
  });

  afterAll(async () => {
    await closePool(pool);
  });

  it('pose toutes les questions sur chaque commentaire et garde les probabilités, le modèle et la version', async () => {
    expect(await pendingLabels(pool)).toBe(6);
    const decider = keywordDecider();
    const lines: string[] = [];
    const result = await labelPending(pool, decider, { onProgress: (line) => lines.push(line) });
    expect(result).toMatchObject({ labeled: 6, failed: 0, pending: 0, refused: null });
    expect(result.cost).toBeCloseTo(0.00012);
    expect(lines.at(-1)).toBe('6 commentaire(s) étiqueté(s)');

    const { rows } = await pool.query<{ comment_id: string; labels: Record<string, number>; labels_version: string; labels_model: string }>(
      'SELECT comment_id, labels, labels_version, labels_model FROM comments ORDER BY comment_id',
    );
    expect(rows[0]).toEqual({
      comment_id: 'UgxExemple0001',
      labels: { positive: 0.9, negative: 0.1, question: 0.95, suggestion: 0.1, correction: 0.051 },
      labels_version: '1',
      labels_model: 'mots-cles',
    });
    // Une réponse est décidée avec le commentaire auquel elle répond.
    const reply = decider.states.find((state) => state.comment?.startsWith('Merci !'));
    expect(reply).toMatchObject({ video_title: expect.stringContaining('glacières'), replying_to: expect.stringContaining('Super vidéo') });
    expect(decider.states.find((state) => state.comment === '👏👏')).not.toHaveProperty('replying_to');
    expect((await stats(pool)).data.comments.pendingLabels).toBe(0);
  });

  it('ne redemande rien pour un commentaire déjà étiqueté', async () => {
    const decider = keywordDecider();
    expect(await labelPending(pool, decider)).toMatchObject({ labeled: 0, pending: 0 });
    expect(decider.usage.calls).toBe(0);
  });

  it('filtre la recherche par étiquette, au seuil demandé', async () => {
    const questions = await chercherCommentaires(pool, { labels: ['question'] });
    expect(questions.data.matching).toBe(2);
    expect(ids(questions.data)).toEqual(['UgxExemple0001', 'UgxExemple0004']);
    expect(questions.data.comments[0]!.labels).toMatchObject({ question: 0.95 });

    expect(ids((await chercherCommentaires(pool, { labels: ['question', 'suggestion'] })).data)).toEqual(['UgxExemple0004']);
    expect((await chercherCommentaires(pool, { labels: ['question'], labelThreshold: 0.95 })).data.matching).toBe(2);
    // Le seuil est borné à 0,95 : 0,99 ne durcit pas davantage.
    expect((await chercherCommentaires(pool, { labels: ['question'], labelThreshold: 0.99 })).data.matching).toBe(2);
    expect((await chercherCommentaires(pool, { labels: ['negative'], labelThreshold: 0.85 })).data.matching).toBe(0);
    // Avec une question : classement par les mots, parmi les commentaires qui portent l'étiquette.
    const ranked = await chercherCommentaires(pool, { query: 'batterie', labels: ['positive'] }, { embedder: null });
    expect(ids(ranked.data)).toEqual(['UgxExemple0001', 'UgxExemple0001.reponse01']);
    await expect(chercherCommentaires(pool, { labels: ['humour' as never] })).rejects.toThrow('étiquette inconnue');
  });

  it('compte par étiquette les commentaires et les personnes distinctes', async () => {
    const { data } = await compterCommentaires(pool, {});
    expect(data).toMatchObject({ total: 6, authors: 5, labeled: 6, threshold: 0.5 });
    expect(data.byLabel).toEqual({
      positive: { comments: 3, authors: 3 },
      negative: { comments: 1, authors: 1 },
      question: { comments: 2, authors: 2 },
      suggestion: { comments: 2, authors: 2 },
      correction: { comments: 0, authors: 0 },
    });
    expect((await compterCommentaires(pool, { from: 'viewers' })).data).toMatchObject({ total: 5, byLabel: { positive: { comments: 2 } } });
    expect((await compterCommentaires(pool, { query: 'batterie' })).data).toMatchObject({ total: 2, byLabel: { positive: { comments: 2 }, question: { comments: 1 } } });
    expect((await compterCommentaires(pool, { labels: ['suggestion'] })).data).toMatchObject({ total: 2, byLabel: { question: { comments: 1 } } });
    expect((await compterCommentaires(pool, { labelThreshold: 0.92 })).data.byLabel.positive.comments).toBe(0);
    expect((await compterCommentaires(pool, { videoId: 'cKRqOdTi5yE' })).data).toMatchObject({ total: 0, labeled: 0 });
  });

  it('un commentaire modifié perd ses étiquettes, ses réponses aussi, et seuls ceux-là sont redemandés', async () => {
    const next = fixture();
    next.comments[0]!.text = 'Combien de temps tient la batterie en hiver ?';
    await ingestCommentsDocument(pool, 'exemple', JSON.stringify(next));
    expect(await unlabeled()).toEqual(['UgxExemple0001', 'UgxExemple0001.reponse01', 'UgxExemple0001.reponse02']);
    const decider = keywordDecider();
    expect(await labelPending(pool, decider)).toMatchObject({ labeled: 3, pending: 0 });
    expect(decider.usage.calls).toBe(3);
    const { rows } = await pool.query<{ labels: Record<string, number> }>(`SELECT labels FROM comments WHERE comment_id = 'UgxExemple0001'`);
    expect(rows[0]!.labels).toMatchObject({ positive: 0.1, question: 0.95 });
  });

  it('des questions d’une autre version font tout réétiqueter', async () => {
    await pool.query(`UPDATE comments SET labels_version = '0'`);
    const decider = keywordDecider();
    expect(await labelPending(pool, decider)).toMatchObject({ labeled: 6, pending: 0 });
    const { rows } = await pool.query<{ versions: string[] }>('SELECT array_agg(DISTINCT labels_version) AS versions FROM comments');
    expect(rows[0]!.versions).toEqual(['1']);
  });

  it('une décision en échec laisse son commentaire en attente, sans arrêter les autres', async () => {
    await pool.query('UPDATE comments SET labels = NULL');
    const lines: string[] = [];
    const result = await labelPending(pool, keywordDecider((text) => (text.includes('soleil') ? new Error('délai dépassé') : null)), { onProgress: (line) => lines.push(line) });
    expect(result).toMatchObject({ labeled: 5, failed: 1, pending: 1, refused: null });
    expect(lines.join('\n')).toContain('échec d’une décision : délai dépassé');
    expect(await unlabeled()).toEqual(['UgxExemple0001.reponse02']);
  });

  it('un refus du compte arrête l’étiquetage, et un fournisseur muet aussi', async () => {
    await pool.query('UPDATE comments SET labels = NULL');
    const credit = new AccountRefusedError(402, 'https://openrouter.ai/api', 'Insufficient credits');
    const refused = await labelPending(pool, keywordDecider(() => credit));
    expect(refused).toMatchObject({ labeled: 0, pending: 6, refused: credit });

    const lines: string[] = [];
    const mute = await labelPending(pool, keywordDecider(() => new Error('HTTP 500')), { onProgress: (line) => lines.push(line) });
    expect(mute).toMatchObject({ labeled: 0, failed: 6, pending: 6, refused: null });
    expect(lines.at(-1)).toBe('étiquetage interrompu : aucune décision n’aboutit');
  });

  it('borne le nombre de commentaires d’un appel, et reprend au suivant', async () => {
    expect(await labelPending(pool, keywordDecider(), { maxComments: 4 })).toMatchObject({ labeled: 4, pending: 2 });
    expect(await labelPending(pool, keywordDecider())).toMatchObject({ labeled: 2, pending: 0 });
  });

  it('la mise à jour du corpus étiquette après les vecteurs, ou dit pourquoi elle ne le fait pas', async () => {
    await resetDatabase(pool);
    const dir = mkdtempSync(join(tmpdir(), 'ragator-update-labels-'));
    copyFileSync(join(FIXTURES_DIR, `video--${VIDEO}.json`), join(dir, `video--${VIDEO}.json`));
    copyFileSync(COMMENTS_FILE, join(dir, `comments--${VIDEO}.json`));
    const skipped = await updateCorpus(pool, { dir, llm: null, embedder: null, decider: null });
    expect(skipped).toMatchObject({ state: 'done', labeled: 0 });
    expect(skipped.notes.join(' ')).toContain('étiquettes sautées : aucun modèle de décision (6 commentaire(s) en attente)');

    const logs: string[] = [];
    const report = await updateCorpus(pool, { dir, llm: null, embedder: null, decider: keywordDecider(), log: (line) => logs.push(line) });
    expect(report).toMatchObject({ state: 'done', labeled: 6, refused: null });
    expect(logs.join('\n')).toContain('étiquettes : 6 commentaire(s) à étiqueter');
    expect(logs.join('\n')).toContain('étiquettes : 0.0001 $ facturés');
    // Rien à étiqueter : le modèle de décision n'est pas appelé.
    const idle = keywordDecider();
    expect((await updateCorpus(pool, { dir, llm: null, embedder: null, decider: idle })).labeled).toBe(0);
    expect(idle.usage.calls).toBe(0);

    const credit = new AccountRefusedError(402, 'https://openrouter.ai/api', 'Insufficient credits');
    await pool.query('UPDATE comments SET labels = NULL');
    const refused = await updateCorpus(pool, { dir, llm: null, embedder: null, decider: keywordDecider(() => credit) });
    expect(refused).toMatchObject({ state: 'error', refused: credit });
  });
});
