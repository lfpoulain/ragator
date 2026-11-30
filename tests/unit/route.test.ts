import { describe, expect, it } from 'vitest';
import { classify } from '../../src/core/classify.js';
import { decideRoute, type RouteProposal } from '../../src/core/route.js';

const CORPUS = new Set(['nordvpn', 'module', 'peltier']);
const inCorpus = (term: string) => term.split(' ').every((word) => CORPUS.has(word));

function decide(question: string, proposal: Partial<RouteProposal>) {
  return decideRoute(question, classify(question), { route: 'chercher', general: false, order: null, term: null, alternatives: [], ...proposal }, inCorpus);
}

describe('aiguillage : le LLM choisit entre trois familles, le code vérifie', () => {
  it('suit le LLM quand rien ne s’y oppose', () => {
    expect(decide('Comment ont-ils fixé le module ?', {})).toMatchObject({ route: 'chercher', general: false, notes: [] });
    expect(decide('Leurs projets avec un module Peltier', { general: true })).toMatchObject({ route: 'chercher', general: true });
    expect(decide('Quelles vidéos citent NordVPN ?', { route: 'lister', term: 'nordvpn' })).toMatchObject({ route: 'lister', term: 'nordvpn', general: false });
  });

  it('une question que les règles lisent générale le reste', () => {
    expect(decide('Quand parlent-ils de leur déménagement ?', {})).toMatchObject({ route: 'chercher', general: true });
  });

  it('une route étroite exige l’accord des règles', () => {
    const refused = decide('À quel moment voit-on un homme percer un cylindre vert et jaune dans un atelier ?', { route: 'plan', term: 'cylindre' });
    expect(refused).toMatchObject({ route: 'chercher', term: null });
    expect(refused.notes[0]).toContain('sans accord des règles');
    expect(decide('Quand parle ton de moutique ?', { route: 'clarifier' }).route).toBe('chercher');
    expect(decide('Où voit-on un Peltier ?', { route: 'plan', term: 'peltier' })).toMatchObject({ route: 'plan', term: 'peltier' });
    expect(decide('Toutes les vidéos intéressantes', { route: 'clarifier' }).route).toBe('clarifier');
  });

  it('un décompte exige que la question en demande un', () => {
    expect(decide('Ont-ils déjà un module ?', { route: 'lister', term: 'module' })).toMatchObject({ route: 'chercher', general: true, term: null });
    expect(decide('Combien de modules ont grillé pendant le test ?', { route: 'lister', term: 'module' })).toMatchObject({ route: 'chercher', general: false });
    expect(decide('Combien de fois disent-ils NordVPN ?', { route: 'lister', term: 'nordvpn' }).route).toBe('lister');
  });

  it('un décompte exige un terme du corpus, ou une variante', () => {
    expect(decide('Combien de fois disent-ils Zorglub ?', { route: 'lister', term: 'zorglub' })).toMatchObject({ route: 'chercher', general: true, term: null });
    expect(decide('Combien de fois disent-ils Nord VPN ?', { route: 'lister', term: 'nord vpn', alternatives: ['nordvpn'] })).toMatchObject({ route: 'lister', term: 'nordvpn', alternatives: [] });
  });

  it('circuit choisi par l’agent : seule la présence du terme dans le corpus est vérifiée', () => {
    const trusted = (question: string, proposal: Partial<RouteProposal>) =>
      decideRoute(question, classify(question), { route: 'chercher', general: false, order: null, term: null, alternatives: [], ...proposal }, inCorpus, true);
    // Les règles liraient une question générale, et un décompte sans unité nommée : l'agent décide.
    expect(trusted('Quand parlent-ils de leur déménagement ?', {})).toMatchObject({ route: 'chercher', general: false });
    expect(trusted('Ont-ils un module ?', { route: 'lister', term: 'module' })).toMatchObject({ route: 'lister', term: 'module' });
    expect(trusted('La première mention de NordVPN', { general: true })).toMatchObject({ route: 'chercher', general: true, order: null });
    expect(trusted('Combien de fois disent-ils Zorglub ?', { route: 'lister', term: 'zorglub' })).toMatchObject({ route: 'chercher', general: true, term: null });
  });

  it('première / dernière fois écrite : les règles décident ; sinon l’ordre du LLM vaut pour un décompte ou une question générale', () => {
    expect(decide('La première mention de NordVPN', { general: true, order: 'derniere', term: 'module' })).toMatchObject({ route: 'lister', order: 'premiere', term: 'nordvpn' });
    expect(decide('La dernière fois où ils utilisent un module', { route: 'lister', term: 'module' })).toMatchObject({ route: 'chercher', general: true, order: 'derniere', term: null });
    expect(decide('Leur premier test du module Peltier', { order: 'premiere' })).toMatchObject({ route: 'chercher', general: true, order: 'premiere' });
    expect(decide('Où voit-on un Peltier ?', { route: 'plan', term: 'peltier', order: 'premiere' }).order).toBeNull();
  });
});
