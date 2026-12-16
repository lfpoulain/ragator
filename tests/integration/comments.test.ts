import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { ingestCommentsDocument, ingestCommentsPaths, type CommentsDocument } from '../../src/core/comments.js';
import { ingestPaths } from '../../src/core/ingest.js';
import { stats } from '../../src/core/stats.js';
import { updateCorpus } from '../../src/core/update.js';
import { closePool } from '../../src/db/pool.js';
import { dbAvailable, FIXTURES_DIR, getTestPool, resetDatabase, setupDatabase } from './helpers.js';

const VIDEO = 'Gu8bnHQaG5s';
const COMMENTS_FILE = join(FIXTURES_DIR, 'comments', `comments--${VIDEO}.json`);
const fixture = () => JSON.parse(readFileSync(COMMENTS_FILE, 'utf8')) as CommentsDocument;

(dbAvailable ? describe : describe.skip)('ingestion des commentaires', () => {
  let pool: Pool;
  const ingest = (doc: CommentsDocument) => ingestCommentsDocument(pool, 'test', JSON.stringify(doc));
  const ids = async () =>
    (await pool.query<{ comment_id: string }>('SELECT comment_id FROM comments WHERE video_id = $1 ORDER BY comment_id', [VIDEO])).rows.map(
      (r) => r.comment_id,
    );

  beforeAll(async () => {
    pool = getTestPool();
    await setupDatabase(pool);
    await resetDatabase(pool);
    const report = await ingestPaths(pool, [FIXTURES_DIR]);
    expect(report.failures).toEqual([]);
  });

  afterAll(async () => {
    await closePool(pool);
  });

  it('écrit chaque commentaire avec son fil, son auteur et sa date', async () => {
    const before = await stats(pool);
    expect(await ingest(fixture())).toMatchObject({ videoId: VIDEO, status: 'ingested', comments: 6, added: 6, edited: 0, removed: 0 });
    const { rows } = await pool.query<{
      comment_id: string;
      parent_id: string | null;
      author: string;
      author_channel_id: string | null;
      by_channel_owner: boolean;
      likes: number;
      published: string;
      updated_at: Date | null;
    }>(
      `SELECT comment_id, parent_id, author, author_channel_id, by_channel_owner, likes,
              to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published, updated_at
       FROM comments WHERE video_id = $1 ORDER BY comment_id`,
      [VIDEO],
    );
    expect(rows).toHaveLength(6);
    expect(rows[1]).toMatchObject({
      comment_id: 'UgxExemple0001.reponse01',
      parent_id: 'UgxExemple0001',
      author: '@chaine-exemple',
      by_channel_owner: true,
      likes: 3,
      published: '2025-06-14T11:02:00Z',
    });
    expect(rows.find((r) => r.comment_id === 'UgxExemple0002')).toMatchObject({ parent_id: null, author_channel_id: null, updated_at: null });
    // Un corpus à part : ni la version du corpus ni celle de l'index ne bougent.
    const after = await stats(pool);
    expect(after.corpusVersion).toBe(before.corpusVersion);
    expect(after.indexVersion).toBe(before.indexVersion);
  });

  it('ne réécrit rien pour les mêmes commentaires, et retient la collecte la plus récente', async () => {
    const again = { ...fixture(), fetchedAt: '2026-12-05T08:00:00Z' };
    again.comments.reverse();
    expect(await ingest(again)).toMatchObject({ status: 'unchanged', added: 0, edited: 0, removed: 0 });
    const { rows } = await pool.query<{ fetched: string; complete: boolean }>(
      `SELECT to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS fetched, complete FROM comment_files WHERE video_id = $1`,
      [VIDEO],
    );
    expect(rows).toEqual([{ fetched: '2026-12-05', complete: true }]);
  });

  it('un fichier complet met à jour les textes et les compteurs, et retire les commentaires disparus', async () => {
    const next = fixture();
    next.comments = next.comments.filter((c) => c.id !== 'UgxExemple0004');
    next.comments[0]!.text = 'Super vidéo ! Et en hiver, elle tient combien de temps ?';
    next.comments[4]!.likes = 50;
    next.comments.push({ ...fixture().comments[5]!, id: 'UgxExemple0005', text: 'Nouveau commentaire.' });
    expect(await ingest(next)).toMatchObject({ status: 'ingested', comments: 6, added: 1, edited: 1, removed: 1 });
    expect(await ids()).toEqual([
      'UgxExemple0001',
      'UgxExemple0001.reponse01',
      'UgxExemple0001.reponse02',
      'UgxExemple0002',
      'UgxExemple0003',
      'UgxExemple0005',
    ]);
    const { rows } = await pool.query<{ comment_id: string; text: string; likes: number }>(
      `SELECT comment_id, text, likes FROM comments WHERE comment_id IN ('UgxExemple0001', 'UgxExemple0003') ORDER BY comment_id`,
    );
    expect(rows[0]!.text).toContain('en hiver');
    expect(rows[1]!.likes).toBe(50);
  });

  it('un fichier incomplet ajoute et met à jour sans rien retirer', async () => {
    const partial: CommentsDocument = { ...fixture(), complete: false, comments: [{ ...fixture().comments[5]!, id: 'UgxExemple0006' }] };
    expect(await ingest(partial)).toMatchObject({ status: 'ingested', comments: 1, added: 1, removed: 0 });
    expect(await ids()).toHaveLength(7);
  });

  it('un fichier complet et vide retire tous les commentaires de la vidéo', async () => {
    expect(await ingest({ ...fixture(), comments: [] })).toMatchObject({ status: 'ingested', comments: 0, removed: 7 });
    expect(await ids()).toEqual([]);
    expect((await stats(pool)).data.comments).toMatchObject({ total: 0, videos: 1 });
  });

  it('laisse en attente les commentaires d’une vidéo absente du corpus', async () => {
    expect(await ingest({ ...fixture(), videoId: 'AAAAAAAAAAA' })).toMatchObject({ videoId: 'AAAAAAAAAAA', status: 'waiting' });
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM comment_files WHERE video_id = 'AAAAAAAAAAA'`);
    expect(Number(rows[0]!.n)).toBe(0);
  });

  it('refuse un fichier invalide sans rien écrire, et continue avec les autres', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ragator-comments-'));
    copyFileSync(COMMENTS_FILE, join(dir, `comments--${VIDEO}.json`));
    writeFileSync(join(dir, 'comments--BBBBBBBBBBB.json'), JSON.stringify({ ...fixture(), videoId: 'BBBBBBBBBBB', comments: [{ id: 'x' }] }));
    const report = await ingestCommentsPaths(pool, [dir]);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]!.error).toContain('schéma');
    expect(report.results).toMatchObject([{ videoId: VIDEO, status: 'ingested', added: 6 }]);
  });

  it('la mise à jour du corpus ingère les commentaires après les vidéos et les compte par chaîne', async () => {
    await resetDatabase(pool);
    const dir = mkdtempSync(join(tmpdir(), 'ragator-update-comments-'));
    copyFileSync(COMMENTS_FILE, join(dir, `comments--${VIDEO}.json`));
    writeFileSync(join(dir, 'comments--cKRqOdTi5yE.json'), JSON.stringify({ ...fixture(), videoId: 'cKRqOdTi5yE', comments: [] }));
    // La vidéo n'est pas encore là : ses commentaires attendent, sans mettre la mise à jour en échec.
    const waiting = await updateCorpus(pool, { dir, llm: null, embedder: null });
    expect(waiting).toMatchObject({ state: 'done', failures: [], comments: { videos: 0, waiting: 2 } });
    expect(waiting.notes.join(' ')).toContain('2 fichier(s) en attente');

    copyFileSync(join(FIXTURES_DIR, `video--${VIDEO}.json`), join(dir, `video--${VIDEO}.json`));
    const logs: string[] = [];
    const report = await updateCorpus(pool, { dir, llm: null, embedder: null, log: (line) => logs.push(line) });
    expect(report).toMatchObject({ state: 'done', failures: [], comments: { videos: 1, added: 6, edited: 0, removed: 0, waiting: 1 } });
    expect(logs.join('\n')).toContain('commentaires : 1 vidéo(s), 6 ajouté(s)');
    expect((await updateCorpus(pool, { dir, llm: null, embedder: null })).comments).toMatchObject({ videos: 0, added: 0, waiting: 1 });

    const all = (await stats(pool)).data;
    expect(all.comments).toMatchObject({ total: 6, videos: 1 });
    expect(all.comments.lastFetchedAt).toContain('2026-12-01');
    const { rows } = await pool.query<{ collection: string }>('SELECT collection FROM videos WHERE video_id = $1', [VIDEO]);
    expect((await stats(pool, { collection: rows[0]!.collection })).data.comments).toMatchObject({ total: 6, videos: 1 });
  });

  it('supprimer une vidéo emporte ses commentaires', async () => {
    await pool.query('DELETE FROM videos WHERE video_id = $1', [VIDEO]);
    const { rows } = await pool.query<{ comments: string; files: string }>(
      `SELECT (SELECT count(*) FROM comments) AS comments, (SELECT count(*) FROM comment_files) AS files`,
    );
    expect(rows[0]).toEqual({ comments: '0', files: '0' });
  });
});
