import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COMMENTS_FILENAME,
  listCommentsFiles,
  looksLikeCommentsDocument,
  prepareComments,
  validateCommentsDocument,
  type CommentsDocument,
} from '../../src/core/comments.js';

const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));
const fixture = () => JSON.parse(readFileSync(join(FIXTURES, 'comments', 'comments--Gu8bnHQaG5s.json'), 'utf8')) as CommentsDocument;

function issuesOf(doc: unknown): string {
  const result = validateCommentsDocument(doc);
  return result.ok ? '' : result.issues.join(' ; ');
}

describe('fichier de commentaires', () => {
  it('accepte le fichier d’exemple, fils et réponse de la chaîne compris', () => {
    const result = validateCommentsDocument(fixture());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.comments).toHaveLength(6);
      expect(result.doc.comments.filter((c) => c.parentId !== null)).toHaveLength(2);
    }
  });

  it('accepte une vidéo sans aucun commentaire', () => {
    expect(issuesOf({ ...fixture(), comments: [] })).toBe('');
  });

  it('refuse un champ manquant, un identifiant de vidéo malformé et un champ inconnu', () => {
    const doc = fixture();
    const { likes: _likes, ...withoutLikes } = doc.comments[0]!;
    expect(issuesOf({ ...doc, comments: [withoutLikes] })).toContain('schéma');
    expect(issuesOf({ ...doc, videoId: 'trop-court' })).toContain('schéma');
    expect(issuesOf({ ...doc, autre: 1 })).toContain('schéma');
  });

  it('refuse deux commentaires de même identifiant', () => {
    const doc = fixture();
    doc.comments.push({ ...doc.comments[3]! });
    expect(issuesOf(doc)).toContain('dupliqué : UgxExemple0002');
  });

  it('refuse une réponse sans son commentaire de tête, ou attachée à une autre réponse', () => {
    const orphan = fixture();
    orphan.comments = orphan.comments.filter((c) => c.id !== 'UgxExemple0001');
    expect(issuesOf(orphan)).toContain('réponse UgxExemple0001.reponse01');

    const nested = fixture();
    nested.comments[2]!.parentId = 'UgxExemple0001.reponse01';
    expect(issuesOf(nested)).toContain('réponse UgxExemple0001.reponse02');
  });

  it('borne la liste des écarts rendus', () => {
    const doc = fixture();
    const copies = Array.from({ length: 50 }, () => ({ ...doc.comments[3]! }));
    const result = validateCommentsDocument({ ...doc, comments: [...doc.comments, ...copies] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues).toHaveLength(20);
  });
});

describe('préparation des commentaires', () => {
  it('donne la même empreinte quels que soient l’ordre et l’instant de la collecte', () => {
    const doc = fixture();
    const later = { ...fixture(), fetchedAt: '2027-01-01T00:00:00Z' };
    later.comments.reverse();
    expect(prepareComments(later).contentHash).toBe(prepareComments(doc).contentHash);
  });

  it('change d’empreinte quand un texte, un compteur ou l’état complet change', () => {
    const base = prepareComments(fixture()).contentHash;
    const edited = fixture();
    edited.comments[0]!.text += ' (modifié)';
    const liked = fixture();
    liked.comments[0]!.likes += 1;
    expect(prepareComments(edited).contentHash).not.toBe(base);
    expect(prepareComments(liked).contentHash).not.toBe(base);
    expect(prepareComments({ ...fixture(), complete: false }).contentHash).not.toBe(base);
  });

  it('retire l’octet nul, que PostgreSQL refuse, du texte et du pseudo', () => {
    const doc = fixture();
    doc.comments[0]!.text = 'avant\u0000après';
    doc.comments[0]!.author = '@nul\u0000';
    const row = prepareComments(doc).rows.find((r) => r.commentId === 'UgxExemple0001')!;
    expect(row.text).toBe('avantaprès');
    expect(row.author).toBe('@nul');
  });

  it('donne une empreinte de texte propre à chaque texte', () => {
    const { rows } = prepareComments(fixture());
    expect(new Set(rows.map((r) => r.textHash)).size).toBe(rows.length);
  });
});

describe('reconnaissance des fichiers de commentaires', () => {
  it('distingue un fichier de commentaires d’un fichier de vidéo par son contenu', () => {
    const video = JSON.parse(readFileSync(join(FIXTURES, 'video--Gu8bnHQaG5s.json'), 'utf8')) as unknown;
    expect(looksLikeCommentsDocument(fixture())).toBe(true);
    expect(looksLikeCommentsDocument(video)).toBe(false);
    expect(looksLikeCommentsDocument(null)).toBe(false);
    expect(looksLikeCommentsDocument([])).toBe(false);
  });

  it('ne retient que les noms comments--<id>.json', () => {
    expect(COMMENTS_FILENAME.test('comments--Gu8bnHQaG5s.json')).toBe(true);
    expect(COMMENTS_FILENAME.test('video--Gu8bnHQaG5s.json')).toBe(false);
    expect(COMMENTS_FILENAME.test('comments--Gu8bnHQaG5s.local.json')).toBe(false);
    expect(COMMENTS_FILENAME.test('comments--court.json')).toBe(false);
  });

  it('liste les fichiers de commentaires d’un dossier, et rien pour un chemin absent ou un fichier de vidéo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ragator-comments-'));
    writeFileSync(join(dir, 'comments--Gu8bnHQaG5s.json'), '{}');
    writeFileSync(join(dir, 'video--Gu8bnHQaG5s.json'), '{}');
    writeFileSync(join(dir, 'notes.json'), '{}');
    expect(listCommentsFiles(dir).map((file) => basename(file))).toEqual(['comments--Gu8bnHQaG5s.json']);
    expect(listCommentsFiles(join(dir, 'comments--Gu8bnHQaG5s.json'))).toHaveLength(1);
    expect(listCommentsFiles(join(dir, 'video--Gu8bnHQaG5s.json'))).toEqual([]);
    expect(listCommentsFiles(join(dir, 'absent'))).toEqual([]);
  });
});
