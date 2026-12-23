import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  companyDomain,
  domainName,
  hostOf,
  knownClients,
  matchClient,
  suggestName,
} from '../../approvals/onboarding-match.js';
import { conventionsOf } from '../fixtures/fake-slack.js';

const channel = (/** @type {string} */ name, /** @type {string} */ id) => ({
  id,
  name,
  isMember: true,
  isShared: false,
});
const base = conventionsOf();
base.silence_alerts.clients.acme.email_domains = ['acme.example'];
const known = knownClients(base, [
  channel('acme-pixelup', base.silence_alerts.clients.acme.client_channel),
  channel('fuseai-pixelup', 'C1'),
  channel('fuseai-internal', 'C2'),
  channel('final-pixelup', 'C3'),
  channel('pixelup-internal', 'C4'),
]);

describe('recognising a client we have', () => {
  it('lists each client once, from config and from channel names', () => {
    assert.deepStrictEqual(
      known.map((k) => k.name),
      ['Acme', 'fuseai', 'final'],
    );
  });

  it('is sure by email domain, website or name', () => {
    const sure = (/** @type {any} */ who) => {
      const m = matchClient(who, known);
      return m?.sure ? m.client.name : null;
    };
    assert.strictEqual(sure({ email: 'new.person@acme.example' }), 'Acme');
    assert.strictEqual(sure({ website: 'https://app.acme.example/x' }), 'Acme');
    assert.strictEqual(sure({ company: 'Fuse AI' }), 'fuseai');
    assert.strictEqual(sure({ email: 'x@notacme.example' }), null);
    assert.strictEqual(sure({ email: 'fuseai@gmail.com' }), null);
  });

  it('only suspects from the title, and not from a common word', () => {
    assert.strictEqual(matchClient({ title: 'Fuseai: second sprint' }, known)?.sure, false);
    assert.strictEqual(matchClient({ title: 'Final invoice' }, known), null);
    const short = knownClients(base, [channel('pvx-pixelup', 'C9')]);
    assert.strictEqual(matchClient({ title: 'PvX monthly retainer' }, short)?.client.name, 'pvx');
    assert.strictEqual(matchClient({ company: 'Zeta', title: 'Brand sprint' }, known), null);
  });
});

describe('naming a new client', () => {
  it('uses the company, then the domain, and never the person', () => {
    assert.strictEqual(suggestName({ company: 'Zeta Labs', email: 'jo@zeta.example' }), 'Zeta Labs');
    assert.strictEqual(suggestName({ email: 'jo@zeta.co.uk' }), 'Zeta');
    assert.strictEqual(suggestName({ email: 'jo@gmail.com' }), '');
  });

  it('reads hosts and domains', () => {
    assert.strictEqual(hostOf('HTTPS://www.Zeta.ai/about?x=1'), 'zeta.ai');
    assert.strictEqual(hostOf('zeta'), '');
    assert.strictEqual(hostOf('javascript:alert(1)'), '');
    assert.strictEqual(companyDomain('jo@icloud.com'), '');
    assert.strictEqual(domainName('app.zeta.com.au'), 'zeta');
  });
});
