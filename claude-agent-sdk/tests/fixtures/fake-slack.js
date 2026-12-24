import { mock } from 'node:test';

export const HOUR = 3600_000;
export const TEAM = 'T0PIXELUP1';
export const CLIENT_CHANNEL = 'C0ACMECLNT';
export const INTERNAL = 'C0ACMEINTL';
export const TEST_CHANNEL = 'C0TESTCHAN';
export const DAILY = 'C0DAILYUPD';
export const DESIGNER = 'U0DESIGNER';
export const CONTACT = 'U0CONTACT1';
export const BOT = 'U0PIXELBOT';
export const OTHER_BOT = 'U0OTHERBOT';

/** IST wall-clock time → epoch ms. @param {string} s - "2026-12-18 17:00" */
export const ist = (s) => Date.parse(`${s.replace(' ', 'T')}:00+05:30`);
/** @param {number} ms */
export const tsOf = (ms) => (ms / 1000).toFixed(6);

/**
 * One client, live (not a dry run). `over` changes silence_alerts; progress_updates is off unless given.
 * @param {Record<string, any>} [over]
 * @param {Record<string, any>} [progress_updates]
 * @returns {any}
 */
export function conventionsOf(over = {}, progress_updates = undefined) {
  return {
    agency: { name: 'Pixelup Labs', voice: 'Direct.' },
    users: {},
    clients: {},
    channels: {},
    silence_alerts: {
      enabled: true,
      dry_run: false,
      test_channel: TEST_CHANNEL,
      daily_updates_channel: DAILY,
      pause_dates: [],
      clients: {
        acme: {
          name: 'Acme',
          client_channel: CLIENT_CHANNEL,
          internal_channel: INTERNAL,
          lead_designer: DESIGNER,
          active: true,
        },
      },
      ...over,
    },
    ...(progress_updates && { progress_updates }),
  };
}

/** Somewhere for the welcome message's links to go. Without them no new client can be approved. */
export function setWelcomeLinks() {
  process.env.WELCOME_ONBOARDING_FORM_URL = 'https://forms.example/on?a={client}&b={website}';
  process.env.WELCOME_BRAND_FORM_URL = 'https://forms.example/brand';
  process.env.WELCOME_KICKOFF_URL = 'https://cal.example/kickoff';
}

/** An error as Slack's client throws it. @param {string} error */
export const slackError = (error) => Object.assign(new Error(`An API error occurred: ${error}`), { data: { error } });

/** A person's message. @param {string} user @param {string} when @param {string} text @param {any} [extra] */
export const said = (user, when, text, extra = {}) => ({ type: 'message', user, text, ts: tsOf(ist(when)), ...extra });

/**
 * A Slack workspace that keeps what is posted, metadata included, so a "restart" can only learn what
 * already happened by reading it back.
 * @param {Record<string, any[]>} messages
 */
export function fakeSlack(messages) {
  const clock = { now: 0 };
  let posted = 0;
  /** @type {Record<string, any[]>} */
  const store = { [CLIENT_CHANNEL]: [], [INTERNAL]: [], [TEST_CHANNEL]: [], [DAILY]: [], ...messages };
  /** @type {any[]} */
  const channels = [
    { id: CLIENT_CHANNEL, name: 'acme-pixelup', is_member: true, is_ext_shared: true },
    { id: INTERNAL, name: 'acme-internal', is_member: true },
    { id: TEST_CHANNEL, name: 'pixelup-bot', is_member: true },
    { id: DAILY, name: 'daily-updates', is_member: true },
  ];
  /** @type {Record<string, any>} */
  const users = {
    [DESIGNER]: { id: DESIGNER, team_id: TEAM, profile: { real_name: 'Fahad Khan' } },
    [CONTACT]: { id: CONTACT, team_id: 'T0ACMEINC1', is_stranger: true, profile: { real_name: 'Noah Smith' } },
    [BOT]: { id: BOT, team_id: TEAM, is_bot: true, profile: { real_name: 'PIXELUP LABS Agent' } },
    [OTHER_BOT]: { id: OTHER_BOT, team_id: TEAM, is_bot: true, profile: { real_name: 'Some App' } },
  };
  // Slack keeps no metadata at all when there is too much, and says nothing about it.
  const kept = (/** @type {any} */ metadata) =>
    metadata && Buffer.byteLength(JSON.stringify(metadata)) <= 4000 ? metadata : undefined;
  const visible = (/** @type {any} */ m) => !m.thread_ts || m.thread_ts === m.ts;
  const strip = (/** @type {any} */ m, /** @type {any} */ args) =>
    args.include_all_metadata ? m : { ...m, metadata: undefined };
  const client = {
    auth: { test: mock.fn(async () => ({ team_id: TEAM, user_id: BOT })) },
    users: {
      info: mock.fn(async (/** @type {any} */ { user }) => {
        if (!users[user]) throw new Error('user_not_found');
        return { user: users[user] };
      }),
    },
    conversations: {
      list: mock.fn(async () => ({ channels })),
      info: mock.fn(async (/** @type {any} */ { channel }) => {
        const found = channels.find((c) => c.id === channel);
        if (!found) throw new Error('channel_not_found');
        return { channel: found };
      }),
      history: mock.fn(async (/** @type {any} */ args) => {
        const all = store[args.channel]
          .filter(visible)
          .filter(
            (m) =>
              (Number(m.ts) > Number(args.oldest || 0) || (args.inclusive && m.ts === args.oldest)) &&
              Number(m.ts) <= Number(args.latest || Number.POSITIVE_INFINITY),
          )
          .map((m) => {
            const replies = store[args.channel].filter((r) => r.thread_ts === m.ts && r.ts !== m.ts);
            return replies.length
              ? {
                  ...m,
                  reply_count: replies.length,
                  latest_reply: replies
                    .map((r) => r.ts)
                    .sort()
                    .at(-1),
                }
              : m;
          })
          .sort((a, b) => Number(b.ts) - Number(a.ts));
        const from = Number(args.cursor || 0);
        const page = all.slice(from, from + args.limit).map((m) => strip(m, args));
        const more = from + args.limit < all.length;
        return {
          messages: page,
          has_more: more,
          response_metadata: { next_cursor: more ? String(from + args.limit) : '' },
        };
      }),
      // The direct message with someone. The same one each time.
      open: mock.fn(async (/** @type {any} */ { users: user }) => {
        const id = `D0${user}`;
        if (!channels.some((c) => c.id === id)) channels.push({ id, name: '', is_im: true, user });
        store[id] ??= [];
        return { ok: true, channel: { id, is_im: true, user } };
      }),
      create: mock.fn(async (/** @type {any} */ { name, is_private }) => {
        if (channels.some((c) => c.name === name)) throw slackError('name_taken');
        const channel = {
          id: `C0NEW${name.toUpperCase().replace(/[^A-Z0-9]/g, '')}`,
          name,
          is_private,
          is_member: true,
          creator: BOT,
          created: Math.floor(clock.now / 1000),
        };
        channels.push(channel);
        store[channel.id] = [];
        return { ok: true, channel };
      }),
      invite: mock.fn(async (/** @type {any} */ _args) => ({ ok: true })),
      inviteShared: mock.fn(async (/** @type {any} */ _args) => ({ ok: true, invite_id: 'I0INVITE01' })),
      replies: mock.fn(async (/** @type {any} */ args) => ({
        messages: store[args.channel]
          .filter((m) => m.ts === args.ts || m.thread_ts === args.ts)
          .sort((a, b) => Number(a.ts) - Number(b.ts))
          .map((m) => strip(m, args)),
      })),
    },
    chat: {
      postMessage: mock.fn(async (/** @type {any} */ args) => {
        // Never the same twice, as in Slack.
        const ts = tsOf(clock.now + ++posted);
        const metadata = kept(args.metadata);
        store[args.channel].push({ type: 'message', user: BOT, bot_id: 'B1', ts, ...args, metadata });
        return { ok: true, channel: args.channel, ts };
      }),
      // As Slack does it: metadata that is left out stays, blocks that are left out go.
      update: mock.fn(async (/** @type {any} */ { channel, ts, text, blocks, metadata }) => {
        const m = store[channel].find((x) => x.ts === ts);
        if (!m) throw new Error('message_not_found');
        Object.assign(m, { text, blocks, ...(metadata && { metadata: kept(metadata) }) });
        return { ok: true, ts };
      }),
      getPermalink: mock.fn(async (/** @type {any} */ { message_ts }) => ({
        permalink: `https://slack.example/p${message_ts}`,
      })),
    },
  };
  const reactions = {
    add: mock.fn(async (/** @type {any} */ { channel, timestamp, name }) => {
      const m = store[channel].find((x) => x.ts === timestamp);
      m.reactions ??= [];
      if (m.reactions.some((/** @type {any} */ r) => r.name === name)) {
        throw Object.assign(new Error('already_reacted'), { data: { error: 'already_reacted' } });
      }
      m.reactions.push({ name, users: [BOT] });
      return { ok: true };
    }),
    remove: mock.fn(async (/** @type {any} */ { channel, timestamp, name }) => {
      const m = store[channel].find((x) => x.ts === timestamp);
      m.reactions = (m.reactions || []).filter((/** @type {any} */ r) => r.name !== name);
      return { ok: true };
    }),
  };
  return { client: /** @type {any} */ ({ ...client, reactions }), store, channels, users, clock };
}
