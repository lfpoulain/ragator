import { describe, expect, it } from 'vitest';
import { actionTargetForms, coordinatedTargets, mentionsActionTargets } from '../../src/core/requirements.js';

const groups = (...clauses: string[][]) => clauses.map((clause) => clause.map((term) => ({ term, forms: [term] })));

describe('cible d’un geste dans un passage', () => {
  // Les membres d'une catégorie viennent de l'analyse de la question : le code n'en connaît aucun.
  const metal = [[{ term: 'metal', forms: actionTargetForms('metal', ['metallique', 'metalliques', 'acier', 'aluminium', 'cuivre']) }]];
  const target = (term: string) => [[{ term, forms: actionTargetForms(term) }]];
  it('reconnaît un membre de la catégorie nommée par la question', () => {
    expect(mentionsActionTargets(metal, ['Elle plie la tôle en aluminium.'])).toBe(true);
    expect(mentionsActionTargets(metal, ['Il ajuste les pieds métalliques de la table.'])).toBe(true);
    expect(mentionsActionTargets(metal, ['La pièce est en plastique. On aurait pu utiliser de l’acier.'])).toBe(false);
    expect(mentionsActionTargets(metal, ['Le fer à souder fond le plastique.'])).toBe(false);
  });
  it('sans équivalent donné, seul le mot de la question (singulier ou pluriel) atteste la cible', () => {
    expect(actionTargetForms('acier')).toEqual(['acier', 'aciers']);
    expect(mentionsActionTargets(target('acier'), ['Ils plient une plaque de métal.'])).toBe(false);
    expect(mentionsActionTargets(target('acier'), ['Ils plient une plaque en aluminium.'])).toBe(false);
  });
  it('un outil nommé d’après son geste est attesté par le vocabulaire de ce geste', () => {
    const tools = [[{ term: 'tondeuse', forms: actionTargetForms('tondeuse', ['tondre', 'tond', 'tondent', 'tonte']) }]];
    expect(mentionsActionTargets(tools, ['La tonte du talus commence.'])).toBe(true);
    expect(mentionsActionTargets(tools, ['Ils taillent la haie.'])).toBe(false);
  });
});

describe('objets coordonnés dans une demande d’usage', () => {
  it('ne propage pas une technologie au premier outil quand il en impose une autre', () => {
    const question = 'Quand utilisent-ils une découpeuse vinyle ou une graveuse laser ?';
    const targets = coordinatedTargets(question, groups(['decoupeuse', 'graveuse'], ['vinyle', 'laser']));
    expect(mentionsActionTargets(targets, ['Ils utilisent la découpeuse vinyle.'])).toBe(true);
    expect(mentionsActionTargets(targets, ['Ils utilisent la graveuse laser.'])).toBe(true);
    expect(mentionsActionTargets(targets, ['Ils utilisent la découpeuse laser.'])).toBe(false);
  });

  it('accepte le premier matériau seul sans confondre la famille générique avec le deuxième matériau', () => {
    const targets = coordinatedTargets('Quand travaillent-ils du cuivre ou de la tôle galvanisée ?',
      groups(['cuivre', 'galvanisee'], ['tole', 'galvanisee']));
    expect(targets).toEqual(groups(['cuivre', 'galvanisee']));
    expect(mentionsActionTargets(targets, ['Ils martèlent le cuivre.'])).toBe(true);
    expect(mentionsActionTargets(targets, ['Ils découpent la tôle en aluminium.'])).toBe(false);
  });

  it('préserve le qualificatif de la deuxième option et les contraintes extérieures à la coordination', () => {
    const targets = coordinatedTargets('Où découpent-ils du feutre ou du cuir épais au laser ?',
      groups(['feutre', 'cuir'], ['epais'], ['laser']));
    expect(mentionsActionTargets(targets, ['Le feutre est découpé au laser.'])).toBe(true);
    expect(mentionsActionTargets(targets, ['Le cuir épais est découpé au laser.'])).toBe(true);
    expect(mentionsActionTargets(targets, ['Le cuir fin est découpé au laser.'])).toBe(false);
    expect(mentionsActionTargets(targets, ['Ils découpent le feutre au cutter.'])).toBe(false);
  });

  it('conserve les groupes quand le choix ne relie pas deux objets identifiés', () => {
    const targets = groups(['cuir'], ['laser']);
    expect(coordinatedTargets('Où utilisent-ils le laser sur du cuir ?', targets)).toEqual(targets);
    expect(coordinatedTargets('Découpent-ils le cuir ou préfèrent-ils utiliser le laser ?', targets)).toEqual(targets);
  });
});
