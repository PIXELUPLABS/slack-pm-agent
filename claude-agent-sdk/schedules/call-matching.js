/**
 * Which client a call was with, from the shared client list (`silence_alerts.clients`). Used by the call
 * recaps (`schedules/call-recaps.js`) and by the older recap listener, which leaves these calls to them.
 *
 * Never a guess: an attendee's email domain, or the client's name in the title, or nothing.
 */

/** @typedef {import('../config/index.js').SilenceClientConfig} SilenceClientConfig */

/** Client names a title also uses as an ordinary word ("Final review"). */
const AMBIGUOUS_IN_TITLES = new Set(['final']);

/** @param {string} s */
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lowercase letters and digits only, so two tools' spellings of one title compare equal. @param {string} s */
export const squash = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * @param {string} title
 * @param {string} name
 * @returns {boolean}
 */
function titleNames(title, name) {
  const pattern = name
    .trim()
    .split(/[\s-]+/)
    .map(escapeRegExp)
    .join('[\\s-]?');
  if (!pattern) return false;
  const word = `(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`;
  if (!AMBIGUOUS_IN_TITLES.has(name.trim().toLowerCase())) return new RegExp(word, 'iu').test(title);
  // "Final <> PIXELUPLABS", "PIXELUP x Final", "Final: logo review", but not "Final logo review".
  return (
    new RegExp(`${word}\\s*(?:[^\\p{L}\\p{N}\\s]+|x)?\\s*pixel\\s?up`, 'iu').test(title) ||
    new RegExp(
      `pixel\\s?up(?:\\s?labs)?\\s*(?:[^\\p{L}\\p{N}\\s]+|x)?\\s*${word}(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]))`,
      'iu',
    ).test(title) ||
    new RegExp(`^\\s*${word}\\s*(?:$|[:|/–—<&]|-\\s)`, 'iu').test(title)
  );
}

/**
 * The client a call was with: by attendee email first, then by name in the title. Two clients at once is
 * no answer, unless the title settles it.
 * @param {Record<string, SilenceClientConfig>} clients
 * @param {{ title: string, emails?: string[] }} call
 * @returns {string | null} The client's key.
 */
export function findCallClient(clients, { title, emails = [] }) {
  const domains = new Set(emails.map((e) => (e.split('@')[1] || '').trim().toLowerCase()).filter(Boolean));
  const byEmail = Object.keys(clients).filter((k) => (clients[k].email_domains || []).some((d) => domains.has(d)));
  if (byEmail.length === 1) return byEmail[0];
  const byTitle = Object.keys(clients).filter((k) =>
    [clients[k].name, ...(clients[k].aliases || [])].some((name) => titleNames(title, name)),
  );
  const both = byEmail.length ? byTitle.filter((k) => byEmail.includes(k)) : byTitle;
  return both.length === 1 ? both[0] : null;
}

/**
 * The listed client the new call recaps cover this call for, and whether they are live. The older listener
 * asks, so that no call gets both recaps once dry run is off, and none gets neither before that.
 * @param {import('../config/index.js').Conventions} conventions
 * @param {{ title: string, emails: string[] }} call
 * @returns {{ key: string, live: boolean } | null}
 */
export function newRecapFor(conventions, call) {
  if (conventions.call_recaps?.enabled !== true) return null;
  const active = Object.entries(conventions.silence_alerts?.clients || {}).filter(([, c]) => c.active);
  const key = findCallClient(Object.fromEntries(active), call);
  return key ? { key, live: conventions.silence_alerts?.dry_run === false } : null;
}
