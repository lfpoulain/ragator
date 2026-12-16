import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { ingestCommentsDocument, type CommentsDocument } from '../../src/core/comments.js';
import { chercherCommentaires } from '../../src/core/comments-search.js';
import { embedPending } from '../../src/core/embed.js';
import { ingestPaths } from '../../src/core/ingest.js';
import { stats } from '../../src/core/stats.js';
import { closePool } from '../../src/db/pool.js';
import { hasVectorIndex } from '../../src/db/vector-index.js';
import { bagOfWords, dbAvailable, FIXTURES_DIR, getTestPool, resetDatabase, setupDatabase } from './helpers.js';

const GLACIERE = 'Gu8bnHQaG5s';
const MANOIR = 'cKRqOdTi5yE';
const fixture = () => JSON.parse(readFileSync(join(FIXTURES_DIR, 'comments', `comments--${GLACIERE}.json`), 'utf8')) as CommentsDocument;
const manoir: CommentsDocument = {
  schemaVersion: '1.0',
  videoId: MANOIR,
  fetchedAt: '2026-12-02T08:00:00Z',
  complete: true,
  comments: [
    {
      id: 'UgxManoir0001',
      parentId: null,
      author: '@spectateur-exemple-5',
      authorChannelId: 'UCexemple000000000000005',
      byChannelOwner: false,
      text: 'La toiture est magnifique, bravo pour le chantier.',
      likes: 30,
      publishedAt: '2026-01-10T10:00:00Z',
      updatedAt: null,
    },
    {
      id: 'UgxManoir0001.reponse01',
      parentId: 'UgxManoir0001',
      author: '@chaine-exemple',
      authorChannelId: 'UCexemple000000000000000',
      byChannelOwner: true,
      text: 'Merci, la suite arrive bientôt.',
      likes: 2,
      publishedAt: '2026-01-11T09:00:00Z',
      updatedAt: null,
    },
  ],
};

(dbAvailable ? describe : describe.skip)('recherche dans les commentaires', () => {
  let pool: Pool;
  const embedder = bagOfWords();
  const ids = (data: { comments: Array<{ commentId: string }> }) => data.comments.map((c) => c.commentId);

  beforeAll(async () => {
    pool = getTestPool();
    await setupDatabase(pool);
    await resetDatabase(pool);
    expect((await ingestPaths(pool, [FIXTURES_DIR])).failures).toEqual([]);
    await ingestCommentsDocument(pool, 'glacière', JSON.stringify(fixture()));
    await ingestCommentsDocument(pool, 'manoir', JSON.stringify(manoir));
  });

  afterAll(async () => {
    await closePool(pool);
  });

  it('sans vecteurs : cherche par les mots, tous les mots d’abord, et le signale', async () => {
    const { data } = await chercherCommentaires(pool, { query: 'batterie Peltier' }, { embedder: null });
    expect(ids(data).slice(0, 2)).toEqual(['UgxExemple0001', 'UgxExemple0001.reponse01']);
    expect(data.comments[0]).toMatchObject({
      matched: 'mots',
      videoId: GLACIERE,
      author: '@spectateur-exemple-1',
      url: `https://www.youtube.com/watch?v=${GLACIERE}&lc=UgxExemple0001`,
      publishedAt: '2025-06-14T09:30:00Z',
    });
    expect(data).toMatchObject({ degraded: true, matching: null, candidates: { semantic: 0 } });
    expect(data.degradedReason).toContain('lexical seul');
  });

  it('rend le fil de chaque commentaire : commentaire de tête, réponses, réponses de la chaîne', async () => {
    const { data } = await chercherCommentaires(pool, { query: 'batterie Peltier' }, { embedder: null });
    const [head, reply] = data.comments;
    expect(head).toMatchObject({ parent: null, replies: 2 });
    expect(head!.channelReplies).toEqual([
      { commentId: 'UgxExemple0001.reponse01', text: 'Merci ! Environ quatre heures sur une batterie pleine.', publishedAt: '2025-06-14T11:02:00Z' },
    ]);
    // La réponse de la chaîne porte son commentaire de tête, et ne se cite pas elle-même.
    expect(reply).toMatchObject({ byChannelOwner: true, parent: { commentId: 'UgxExemple0001', author: '@spectateur-exemple-1' }, replies: 2, channelReplies: [] });
  });

  it('encode les commentaires avec le reste, construit leur index, et n’a plus rien en attente', async () => {
    expect((await stats(pool)).data.comments.pendingVectors).toBe(8);
    const result = await embedPending(pool, { embedder });
    expect(result.complete).toBe(true);
    expect(await hasVectorIndex(pool, 'comments_embedding_idx')).toBe(true);
    expect((await stats(pool)).data.comments).toMatchObject({ total: 8, videos: 2, pendingVectors: 0 });
  });

  it('avec vecteurs : fusionne les mots et le sens', async () => {
    const { data } = await chercherCommentaires(pool, { query: 'batterie Peltier' }, { embedder });
    expect(data.comments[0]).toMatchObject({ commentId: 'UgxExemple0001', matched: 'mots et sens' });
    expect(data.comments[0]!.score).toBeGreaterThan(data.comments[1]!.score!);
    expect(data).toMatchObject({ degraded: false, degradedReason: null });
    expect(data.candidates.semantic).toBeGreaterThan(0);
  });

  it('le titre de la vidéo situe un commentaire qui n’en dit pas le sujet', async () => {
    // Aucun commentaire n'écrit « glacières » : seul le sens (le titre encodé avec chaque commentaire) les trouve.
    const { data } = await chercherCommentaires(pool, { query: 'glacières', limit: 6 }, { embedder });
    expect(data.candidates.lexical).toBe(0);
    expect(data.comments).toHaveLength(6);
    expect(new Set(data.comments.map((c) => c.videoId))).toEqual(new Set([GLACIERE]));
    expect(new Set(data.comments.map((c) => c.matched))).toEqual(new Set(['sens']));
  });

  it('filtre par vidéo, par chaîne du corpus, par auteur et par origine', async () => {
    const onManoir = await chercherCommentaires(pool, { query: 'merci', videoId: MANOIR }, { embedder });
    expect(new Set(onManoir.data.comments.map((c) => c.videoId))).toEqual(new Set([MANOIR]));

    const { rows } = await pool.query<{ collection: string }>('SELECT collection FROM videos WHERE video_id = $1', [GLACIERE]);
    const inCollection = await chercherCommentaires(pool, { collection: rows[0]!.collection, limit: 50 });
    expect(inCollection.data.matching).toBe(8);
    expect((await chercherCommentaires(pool, { collection: 'aucune-chaine' })).data).toMatchObject({ matching: 0, comments: [] });

    const channel = await chercherCommentaires(pool, { from: 'channel' });
    expect(ids(channel.data)).toEqual(['UgxManoir0001.reponse01', 'UgxExemple0001.reponse01']);
    expect((await chercherCommentaires(pool, { from: 'viewers' })).data.matching).toBe(6);

    const byPseudo = await chercherCommentaires(pool, { author: 'SPECTATEUR-EXEMPLE-2' });
    expect(ids(byPseudo.data)).toEqual(['UgxExemple0003', 'UgxExemple0001.reponse02']);
    expect((await chercherCommentaires(pool, { author: 'UCexemple000000000000002' })).data.matching).toBe(2);
  });

  it('sans question : liste triée par date ou par mentions « j’aime », avec son compte exact', async () => {
    const recent = await chercherCommentaires(pool, { videoId: GLACIERE, limit: 2 });
    expect(recent.data).toMatchObject({ matching: 6, degraded: false });
    expect(ids(recent.data)).toEqual(['UgxExemple0004', 'UgxExemple0003']);
    expect(recent.data.comments[0]).toMatchObject({ matched: null, score: null });

    const liked = await chercherCommentaires(pool, { sort: 'likes', limit: 2 });
    expect(ids(liked.data)).toEqual(['UgxManoir0001', 'UgxExemple0001']);
  });

  it('une question avec un tri : décompte exact des commentaires qui en portent tous les mots', async () => {
    const { data } = await chercherCommentaires(pool, { query: 'la batterie', sort: 'recent' });
    expect(data.matching).toBe(2);
    expect(ids(data)).toEqual(['UgxExemple0001.reponse01', 'UgxExemple0001']);
    expect(data.comments[0]!.matched).toBe('mots');
  });

  it('borne les dates de publication des commentaires, jour de fin compris', async () => {
    const july = await chercherCommentaires(pool, { dateRange: { from: '2025-07-01', to: '2025-07-31' } });
    expect(ids(july.data)).toEqual(['UgxExemple0003']);
    const untilDay = await chercherCommentaires(pool, { dateRange: { to: '2025-06-14' } });
    expect(ids(untilDay.data)).toEqual(['UgxExemple0001.reponse01', 'UgxExemple0001']);
    await expect(chercherCommentaires(pool, { dateRange: { from: '14/06/2025' } })).rejects.toThrow('invalide');
  });

  it('refuse un tri par pertinence sans question, et une question sans mot avec un tri', async () => {
    await expect(chercherCommentaires(pool, { sort: 'relevance' })).rejects.toThrow('demande une question');
    await expect(chercherCommentaires(pool, { query: 'le la les', sort: 'recent' })).rejects.toThrow('aucun mot');
  });

  it('un commentaire modifié perd son vecteur, ses réponses aussi, les autres gardent le leur', async () => {
    const next = fixture();
    next.comments[0]!.text = 'Combien de temps tient la batterie en hiver ?';
    await ingestCommentsDocument(pool, 'glacière', JSON.stringify(next));
    const { rows } = await pool.query<{ comment_id: string }>(
      'SELECT comment_id FROM comments WHERE embedding IS NULL ORDER BY comment_id',
    );
    // Le texte encodé d'une réponse cite son commentaire de tête : elle est réencodée avec lui.
    expect(rows.map((r) => r.comment_id)).toEqual(['UgxExemple0001', 'UgxExemple0001.reponse01', 'UgxExemple0001.reponse02']);
    const { data } = await chercherCommentaires(pool, { query: 'batterie hiver' }, { embedder });
    expect(data.comments[0]!.commentId).toBe('UgxExemple0001');
    expect(data.degradedReason).toContain('3 commentaire(s) sans vecteur');
  });
});
