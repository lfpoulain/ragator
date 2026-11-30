import { describe, expect, it } from 'vitest';
import { buildDescriptionBlocks } from '../../src/core/description.js';
import { buildDescriptionIndex, searchDescriptionIndex } from '../../src/core/description-search.js';
import { parseSelectedLines, renderDescriptionList } from '../../src/core/description-list.js';

function video(videoId: string, publishedAt: string, description: string) {
  return { videoId, title: `Vidéo ${videoId}`, publishedAt, blocks: buildDescriptionBlocks(videoId, description) };
}

const index = buildDescriptionIndex([
  video('bbbbbbbbbbb', '2022-01-01', 'Arrangement : Louise Petit\nIllustrations : Zoé Marchand'),
  video('aaaaaaaaaaa', '2021-01-01', 'Arrangement : Louise Petit'),
  video('ccccccccccc', '2023-01-01', 'Arrangement et mixage : Louise Petit'),
]);
const hits = searchDescriptionIndex(index, 'Quels morceaux Louise Petit a-t-elle arrangés ?', { limit: 10, minCoverage: 0 });

describe('liste tirée des descriptions', () => {
  it('ne garde que les identifiants de lignes proposés, une fois chacun', () => {
    expect(parseSelectedLines('{"lignes":["l2","l1","l2","l9","x"]}', 3)).toEqual([1, 0]);
    expect(parseSelectedLines('{"lignes":[]}', 3)).toEqual([]);
    expect(parseSelectedLines('pas du JSON', 3)).toEqual([]);
    expect(parseSelectedLines('{"autre":1}', 3)).toEqual([]);
  });

  it('liste chaque vidéo des lignes retenues, de la plus ancienne à la plus récente, avec sa ligne', () => {
    const kept = hits.filter((h) => h.text.startsWith('Arrangement'));
    expect(kept).toHaveLength(2);
    const list = renderDescriptionList(kept)!;
    expect(list.videoIds).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
    expect(list.answer.split('\n')[0]).toContain('3 vidéo(s)');
    expect(list.answer).toContain('« Vidéo ccccccccccc » — Arrangement et mixage : Louise Petit');
    expect(list.sources.map((s) => s.sourceId)).toEqual(['aaaaaaaaaaa:d00001', 'bbbbbbbbbbb:d00001', 'ccccccccccc:d00001']);
    expect(list.sources.every((s) => s.kind === 'description' && s.startS === null)).toBe(true);
  });

  it('aucune ligne retenue : aucune liste', () => {
    expect(renderDescriptionList([])).toBeNull();
  });
});
