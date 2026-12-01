import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { closePool } from '../../src/db/pool.js';
import { ingestPaths } from '../../src/core/ingest.js';
import { repondre } from '../../src/core/answer.js';
import { DESCRIPTION_LIST_PROMPT } from '../../src/core/description-list.js';
import type { LlmClient } from '../../src/providers/llm.js';
import { dbAvailable, FIXTURES_DIR, getTestPool, resetDatabase, setupDatabase } from './helpers.js';

(dbAvailable ? describe : describe.skip)('liste tirée des descriptions, de la question à la réponse', () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = getTestPool();
    await setupDatabase(pool);
    await resetDatabase(pool);
    expect((await ingestPaths(pool, [FIXTURES_DIR])).failures).toEqual([]);
  });
  afterAll(async () => { await closePool(pool); });

  // L'analyse lit une question générale ; le juge n'y trouve rien dans les paroles ni les plans.
  const analyzer: LlmClient = {
    model: 'analyste simulé', available: async () => true,
    chat: async () => JSON.stringify({ route: 'chercher', generale: true, action: false }),
  };
  const judge = { model: 'juge simulé', judge: async (_question: string, videos: unknown[]) => videos.map(() => 0) };

  /** Le modèle retient les lignes dont le texte contient `wanted`, et note ce qu'on lui a soumis. */
  function chooser(wanted: RegExp) {
    const seen: string[] = [];
    const llm: LlmClient = {
      model: 'rédacteur simulé', available: async () => true,
      chat: async (system, user) => {
        if (system !== DESCRIPTION_LIST_PROMPT) return JSON.stringify({ videos: [] });
        seen.push(user);
        const kept = user.split('\n').flatMap((line) => {
          const match = /^\[(l\d+)\] \(\d+ vidéo\(s\)\) (.+)$/.exec(line);
          return match && wanted.test(match[2]!) ? [match[1]!] : [];
        });
        return JSON.stringify({ lignes: kept });
      },
    };
    return { llm, seen };
  }

  it('liste les vidéos des lignes retenues, quand les paroles ne répondent pas', async () => {
    const { llm, seen } = chooser(/Montage : Calypso Cordier/);
    const result = await repondre(pool, { question: 'Quelles vidéos Calypso Cordier a-t-elle montées ?' }, { llm, analyzer, judge, embedder: null });
    // Les deux descriptions portent la même ligne : un seul candidat, pour deux vidéos.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^\[l\d+\] \(2 vidéo\(s\)\) \[[^\]]*CRÉDITS\] - Montage : Calypso Cordier$/m);
    expect(result.refused).toBe(false);
    expect(result.answer.split('\n')[0]).toBe('D’après les descriptions des vidéos : 2 vidéo(s), de la plus ancienne à la plus récente.');
    expect(result.sources.map((s) => s.kind)).toEqual(['description', 'description']);
    expect(new Set(result.sources.map((s) => s.videoId))).toEqual(new Set(['Gu8bnHQaG5s', 'cKRqOdTi5yE']));
    expect(result.sources.every((s) => s.excerpt.includes('Montage : Calypso Cordier') && s.startS === null)).toBe(true);
    expect(result.citedSourceIds).toEqual(result.sources.map((s) => s.sourceId));
  });

  it('aucune ligne retenue : la réponse du chemin suivi reste telle quelle', async () => {
    const { llm, seen } = chooser(/jamais/);
    const result = await repondre(pool, { question: 'Quelles vidéos Calypso Cordier a-t-elle montées ?' }, { llm, analyzer, judge, embedder: null });
    expect(seen).toHaveLength(1);
    expect(result.sources.filter((s) => s.kind === 'description')).toEqual([]);
    expect(result.answer).not.toContain('D’après les descriptions');
  });

  it('question précise refusée : le rédacteur relit la description de la vidéo visée et la cite', async () => {
    const prompts: string[] = [];
    const llm: LlmClient = {
      model: 'rédacteur simulé', available: async () => true,
      chat: async (_system, user) => {
        prompts.push(user);
        // Les paroles et les plans ne disent pas qui a monté la vidéo ; la description, si.
        const line = /^\[(s\d+)\] DESCRIPTION YOUTUBE[^\n]*Montage : Calypso Cordier/m.exec(user);
        return line && !user.includes('PAROLE')
          ? JSON.stringify({ refus: false, claims: [{ text: 'Le montage est de Calypso Cordier.', sourceIds: [line[1]] }] })
          : JSON.stringify({ refus: true, claims: [] });
      },
    };
    const result = await repondre(pool, { question: 'Qui a monté la vidéo Gu8bnHQaG5s ?', mode: 'court' }, { llm, analyzer: precise, judge, embedder: null });
    // La relecture vient en dernier et ne porte que sur la description.
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts.at(-1)).toContain('description écrite des vidéos');
    expect(prompts.at(-1)).not.toContain('PAROLE');
    expect(result.refused).toBe(false);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({ kind: 'description', videoId: 'Gu8bnHQaG5s', startS: null });
    expect(result.answer).toContain('Calypso Cordier');
  });

  const precise: LlmClient = { ...analyzer, chat: async () => JSON.stringify({ route: 'chercher', generale: false, action: false }) };

  it('question précise au singulier, ligne portée par plusieurs vidéos : la liste les donne toutes', async () => {
    const { llm, seen } = chooser(/Montage : Calypso Cordier/);
    const result = await repondre(pool, { question: 'Quelle vidéo Calypso Cordier a-t-elle montée ?' }, { llm, analyzer: precise, judge, embedder: null });
    // Le modèle est prévenu que la question peut n'attendre qu'une réponse courte.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('si elle demande des vidéos');
    expect(result.answer).toContain('D’après les descriptions des vidéos : 2 vidéo(s)');
    expect(new Set(result.sources.filter((s) => s.kind === 'description').map((s) => s.videoId))).toEqual(new Set(['Gu8bnHQaG5s', 'cKRqOdTi5yE']));
  });

  it('question précise dont les lignes relevées tiennent à une seule vidéo : aucun appel, aucune liste', async () => {
    const { llm, seen } = chooser(/Peltier/);
    const result = await repondre(pool, { question: 'À quoi sert le module Peltier ?' }, { llm, analyzer: precise, judge, embedder: null });
    expect(seen).toEqual([]);
    expect(result.answer).not.toContain('D’après les descriptions');
  });
});
