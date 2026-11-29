import { describe, expect, it } from 'vitest';
import { gestureOperation, gestureWords, type Gesture } from '../../src/core/operation.js';

/** Vocabulaire tel que l'analyse de la question le donne pour un verbe : rien n'en est connu du code. */
const souder: Gesture = {
  infinitives: ['souder'],
  forms: ['soude', 'soudent', 'soudons', 'soudait', 'soudaient', 'soudant'],
  participles: ['soudé', 'soudée', 'soudés', 'soudées'],
  nouns: ['soudure', 'soudage'],
};
const percer: Gesture = { infinitives: ['percer'], forms: ['perce', 'percent', 'perçons', 'perçait', 'perçant'], participles: ['percé', 'percée', 'percés'], nouns: ['perçage'] };
const cuire: Gesture = { infinitives: ['cuire'], forms: ['cuit', 'cuisent', 'cuisons', 'cuisait', 'cuisant'], participles: ['cuit', 'cuite', 'cuits', 'cuites'], nouns: ['cuisson'] };

describe('geste décrit par une ligne de preuve', () => {
  it('distingue la préparation, le geste et le produit fini', () => {
    const matches = gestureOperation(souder)!;
    for (const line of [
      'Découpe et soudure du bras métallique', 'La technicienne soude la patte en acier.',
      'Nous avons ensuite soudé la tôle.', 'Elle est en train de souder le cadre.', 'Baptiste la soude sur la plaque.',
    ]) expect(matches.shown(line), line).toBe(true);
    for (const line of [
      'Test de gravure sur aluminium', 'Ils inspectent le cadre soudé.', 'Ils vont souder la tôle.',
      'Il pose le poste à souder.', 'Ils ne soudent pas le tube.', 'Ils évoquent la soudure du cadre.',
      'Soudure du cadre | Ils essaient de fixer la traverse mais la soudure ne prend pas.',
    ]) expect(matches.shown(line), line).toBe(false);
    expect(matches.mentioned('Ils inspectent le cadre déjà soudé.')).toBe(true);
    expect(matches.mentioned('La tige en acier est serrée puis découpée.')).toBe(false);
    expect(matches.mentioned('Le fer à souder est posé sur la table.')).toBe(false);
  });

  it('reconnaît le même type d’indice avec un autre verbe', () => {
    const matches = gestureOperation(percer)!;
    expect(matches.shown('Perçage du panneau en contreplaqué')).toBe(true);
    expect(matches.shown('Elle perce trois trous dans le panneau.')).toBe(true);
    expect(matches.shown('Panneau déjà percé posé sur la table.')).toBe(false);
    expect(matches.shown('Le panneau est simplement poncé.')).toBe(false);
  });

  it('vaut pour un geste d’un tout autre domaine, verbe irrégulier compris', () => {
    const matches = gestureOperation(cuire)!;
    for (const line of ['Cuisson du pain dans le four à bois', 'Ils cuisent les légumes à la vapeur.', 'On a cuit la pâte vingt minutes.', 'Elle est en train de cuire les crêpes.']) {
      expect(matches.shown(line), line).toBe(true);
    }
    for (const line of ['Ils goûtent le pain cuit.', 'On pourrait cuire la pâte demain.', 'Ils ne cuisent pas la viande.', 'La prochaine cuisson attendra.', 'Ils parlent de la recette.']) {
      expect(matches.shown(line), line).toBe(false);
    }
  });

  it('sans vocabulaire donné, aucun contrôle : la question n’a pas de geste précis', () => {
    expect(gestureOperation(null)).toBeNull();
    expect(gestureOperation(undefined)).toBeNull();
    expect(gestureOperation({ infinitives: [], forms: [], participles: [], nouns: [] })).toBeNull();
    // Une forme qui n'est pas un mot (ponctuation, expression) est écartée.
    expect(gestureWords({ infinitives: ['cuire'], forms: ['cuit !', 'fait cuire'], participles: [], nouns: ['cuisson'] })).toEqual(['cuire', 'cuisson']);
  });
});
