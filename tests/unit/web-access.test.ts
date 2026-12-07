import { describe, expect, it, vi } from 'vitest';
import { getStoredSettings, setStoredSettings } from '../../src/config.js';
import { applyStoredSettings } from '../../src/settings.js';
import { hostAllowed, passwordOk } from '../../src/web/server.js';
import { isTrustedPeer, trustedNetworks } from '../../src/web/gateway.js';

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

describe('accès à l’interface web', () => {
  it('accès anonyme par localhost ; accès réseau protégé, avec liste de noms facultative', () => {
    expect(hostAllowed('localhost:3210', [])).toBe(true);
    expect(hostAllowed('127.0.0.1:3210', [])).toBe(true);
    expect(hostAllowed('192.168.1.20:3210', [])).toBe(false);
    expect(hostAllowed('[fd00::12]:3210', [])).toBe(false);
    expect(hostAllowed('192.168.1.20:3210', [], true)).toBe(true);
    expect(hostAllowed('[fd00::12]:3210', [], true)).toBe(true);
    expect(hostAllowed('nas:3210', [])).toBe(false);
    expect(hostAllowed('ragator.example.org', [], true)).toBe(true);
    expect(hostAllowed('1.2.3.4.evil.example', [])).toBe(false);
    expect(hostAllowed('NAS:3210', ['nas'])).toBe(false);
    expect(hostAllowed('NAS:3210', ['nas'], true)).toBe(true);
    expect(hostAllowed('evil.example:3210', ['nas'], true)).toBe(false);
    expect(hostAllowed(undefined, ['nas'])).toBe(false);
  });

  it('garde le dernier mot de passe connu si les réglages deviennent illisibles', async () => {
    const previous = getStoredSettings();
    try {
      setStoredSettings({ password: 'installé' });
      const query = vi.fn().mockRejectedValueOnce(new Error('base indisponible'))
        .mockResolvedValueOnce({ rows: [{ value: { password: 42 } }] });
      await expect(applyStoredSettings({ query })).rejects.toThrow('base indisponible');
      await expect(applyStoredSettings({ query })).rejects.toThrow('password');
      expect(getStoredSettings().password).toBe('installé');
    } finally {
      setStoredSettings(previous);
    }
  });

  it('réseaux de confiance : sans mot de passe depuis le réseau local, jamais par un relais ni depuis ailleurs', () => {
    const trusted = trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: '10.0.0.0/24, fd00:1::/64' });
    const from = (remoteAddress: string, headers: Record<string, string> = {}) => ({ headers, socket: { remoteAddress } });
    expect(isTrustedPeer(from('10.0.0.42'), trusted)).toBe(true);
    expect(isTrustedPeer(from('::ffff:10.0.0.42'), trusted)).toBe(true);
    expect(isTrustedPeer(from('fd00:1::7'), trusted)).toBe(true);
    expect(isTrustedPeer(from('10.0.1.42'), trusted)).toBe(false);
    expect(isTrustedPeer(from('100.64.0.7'), trusted)).toBe(false);
    expect(isTrustedPeer(from('203.0.113.9'), trusted)).toBe(false);
    // Un relais sur le réseau local présente sa propre adresse : la requête garde le mot de passe.
    expect(isTrustedPeer(from('10.0.0.2', { 'x-forwarded-for': '203.0.113.9' }), trusted)).toBe(false);
    expect(isTrustedPeer(from('10.0.0.2', { forwarded: 'for=203.0.113.9' }), trusted)).toBe(false);
    expect(isTrustedPeer(from('10.0.0.2', { 'x-real-ip': '203.0.113.9' }), trusted)).toBe(false);
    // Sans réglage, aucune adresse n'est de confiance.
    expect(trustedNetworks({})).toBeNull();
    expect(isTrustedPeer(from('10.0.0.42'), null)).toBe(false);
  });

  it('réseaux de confiance : seules des plages de réseau privé sont acceptées', () => {
    expect(() => trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: '0.0.0.0/0' })).toThrow('RAGATOR_TRUSTED_NETWORKS');
    expect(() => trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: '203.0.113.0/24' })).toThrow('réseau privé');
    expect(() => trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: '10.0.0.0/4' })).toThrow('réseau privé');
    expect(() => trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: 'maison.lan' })).toThrow('RAGATOR_TRUSTED_NETWORKS');
    expect(trustedNetworks({ RAGATOR_TRUSTED_NETWORKS: '192.168.1.0/24' })).not.toBeNull();
  });

  it('mot de passe HTTP Basic : nom libre, mot de passe exact', () => {
    expect(passwordOk(basic('alice', 'secret'), 'secret')).toBe(true);
    expect(passwordOk(basic('', 'secret'), 'secret')).toBe(true);
    expect(passwordOk(basic('alice', 'faux'), 'secret')).toBe(false);
    expect(passwordOk(undefined, 'secret')).toBe(false);
    expect(passwordOk('Bearer secret', 'secret')).toBe(false);
    // Un deux-points dans le mot de passe reste dans le mot de passe.
    expect(passwordOk(basic('a', 'x:y'), 'x:y')).toBe(true);
  });
});
