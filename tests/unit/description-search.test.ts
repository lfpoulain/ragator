import { describe, expect, it } from 'vitest';
import { buildDescriptionBlocks } from '../../src/core/description.js';
import { buildDescriptionIndex, searchDescriptionIndex } from '../../src/core/description-search.js';

function video(videoId: string, publishedAt: string, description: string) {
  return { videoId, title: `Vidéo ${videoId}`, publishedAt, blocks: buildDescriptionBlocks(videoId, description) };
}

// Un autre domaine que le bricolage : rien, dans la recherche, ne connaît un rôle, un format ou un site.
const index = buildDescriptionIndex([
  video('aaaaaaaaaaa', '2021-01-01', 'Arrangement : Louise Petit\nLa partition : https://exemple.test/partition-1\nPrise de son : Karim Roux'),
  video('bbbbbbbbbbb', '2022-01-01', 'Arrangement : Louise Petit\nIllustrations : Zoé Marchand'),
  video('ccccccccccc', '2023-01-01', '- Arrangement : Louise Petit\nAbonnez-vous à la chaîne'),
]);
const search = (question: string, extra: Partial<Parameters<typeof searchDescriptionIndex>[2]> = {}) =>
  searchDescriptionIndex(index, question, { limit: 5, minCoverage: 0.5, ...extra });

describe('recherche classée des descriptions', () => {
  it('une ligne répétée forme un seul candidat, qui garde ses vidéos', () => {
    const [first] = search('Qui a fait l’arrangement ?');
    expect(first).toMatchObject({ text: 'Arrangement : Louise Petit', videoId: 'ccccccccccc', sourceId: 'ccccccccccc:d00001' });
    expect(first!.videos.map((v) => v.videoId)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
    expect(search('Qui a fait l’arrangement ?')).toHaveLength(1);
  });

  it('un intitulé inconnu du code se retrouve, au singulier comme au pluriel', () => {
    expect(search('Qui fait l’illustration ?')[0]).toMatchObject({ text: 'Illustrations : Zoé Marchand', coverage: 1 });
  });

  it('une ligne qui porte une adresse répond à qui demande le lien', () => {
    expect(search('Le lien de la partition')[0]).toMatchObject({ urls: ['https://exemple.test/partition-1'], coverage: 1 });
  });

  it('une question dont la ligne ne couvre qu’une faible part est écartée', () => {
    expect(search('Comment Louise accorde-t-elle son violoncelle baroque ?')).toEqual([]);
    expect(search('Comment Louise accorde-t-elle son violoncelle baroque ?', { minCoverage: 0 }).length).toBeGreaterThan(0);
  });

  it('se limite aux vidéos visées', () => {
    const [hit] = search('Qui a fait l’arrangement ?', { videoIds: new Set(['aaaaaaaaaaa']) });
    expect(hit).toMatchObject({ videoId: 'aaaaaaaaaaa' });
    expect(hit!.videos).toHaveLength(1);
    expect(search('Qui fait l’illustration ?', { videoIds: new Set(['aaaaaaaaaaa']) })).toEqual([]);
  });
});
