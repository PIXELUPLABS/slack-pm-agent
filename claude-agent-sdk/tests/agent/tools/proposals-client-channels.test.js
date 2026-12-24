import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import { createProposalTools } from '../../../agent/tools/proposals.js';
import { resetResolverCache } from '../../../config/resolver.js';
import { conventionsOf, DESIGNER, fakeSlack, ist, TEAM, TEST_CHANNEL } from '../../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';

/** Ask the tool, in a DM, while onboarding is in test mode. @param {any} args @param {any} [over] */
async function ask(args, over = {}) {
  const slack = fakeSlack({});
  slack.clock.now = ist('2027-01-05 12:00');
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  const conventions = {
    ...conventionsOf(),
    users: { [LEAD]: { name: 'Lee Lead', clickup_user_id: 1, role: 'lead' } },
    onboarding: {
      enabled: true,
      approvers: [LEAD],
      team: [LEAD],
      channel: 'C0SALES',
      payments_since: '2027-01-01',
      ...over,
    },
  };
  const deps = /** @type {any} */ ({ client: slack.client, userId: DESIGNER, channelId: 'D0DM', threadTs: '1.0' });
  const tool = /** @type {any} */ (
    createProposalTools(deps, conventions).find((t) => t.name === 'propose_client_channels')
  );
  const answer = (await tool.handler(args, {})).content[0].text;
  return { slack, answer, cards: slack.store[TEST_CHANNEL] };
}

beforeEach(() => resetResolverCache());

describe('propose_client_channels', () => {
  it('posts a card in the onboarding channel, makes nothing, and says who approves and that it is a test', async () => {
    const { slack, answer, cards } = await ask({ client_name: 'Zeta Labs', what: 'channels' });
    assert.strictEqual(cards.length, 1);
    assert.match(JSON.stringify(cards[0].blocks), /#zetalabs-internal.*#zetalabs-pixelup/);
    assert.match(answer, /for #zetalabs-internal and #zetalabs-pixelup\. Nothing is made until Lee Lead approves it/);
    assert.match(answer, /test mode/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('sends the card to the person who approves once it is live, and gives no link nobody else can open', async () => {
    const { slack, answer, cards } = await ask(
      { client_name: 'Zeta Labs', what: 'channels' },
      { dry_run: false, cards_to: LEAD },
    );
    assert.strictEqual(cards.length, 0);
    assert.strictEqual(slack.store[`D0${LEAD}`].length, 1);
    assert.match(answer, /^Card sent to Lee Lead as a direct message, for #zetalabs-internal and #zetalabs-pixelup\./);
    assert.match(answer, /until Lee Lead approves it/);
    assert.ok(!answer.includes('https://') && !answer.includes('<#D0'));
  });

  it('says so when the channels are already there', async () => {
    const { answer, cards } = await ask({ client_name: 'Acme', what: 'channels' });
    assert.match(answer, /^Nothing posted\. <#C0ACMEINTL> and <#C0ACMECLNT> already exist\./);
    assert.strictEqual(cards.length, 0);
  });
});
