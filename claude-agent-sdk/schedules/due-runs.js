const TICK_MS = 60 * 1000;
/** A run in which some client failed is repeated for those clients, this often and this many times. */
const RETRY_MS = 10 * 60 * 1000;
const MAX_TRIES = 3;

/** @typedef {{ key: string, reason: string }} Note */

/**
 * Look every minute whether a run is due, and do each one once. What was already posted is the run's own
 * business: a restart runs it again, and it finds its earlier posts.
 * @template {string} Phase
 * @param {{ name: string, logger: { info: Function, error: Function }, due: () => { phase: Phase, dateKey: string } | null, run: (phase: Phase, only: string[] | undefined) => Promise<{ posted: number, skipped: Note[], failed: Note[] }> }} args
 * @returns {NodeJS.Timeout}
 */
export function startDueRuns({ name, logger, due, run }) {
  /** @type {{ key: string, tries: number, nextAt: number, only: string[] | undefined }} */
  let job = { key: '', tries: 0, nextAt: 0, only: undefined };
  let running = false;
  const handle = setInterval(() => {
    const next = due();
    if (!next || running) return;
    const { phase } = next;
    const key = `${next.dateKey}:${phase}`;
    if (job.key !== key) job = { key, tries: 0, nextAt: 0, only: undefined };
    if (job.tries >= MAX_TRIES || Date.now() < job.nextAt) return;
    job.tries++;
    job.nextAt = Date.now() + RETRY_MS;
    running = true;
    run(phase, job.only)
      .then(({ posted, skipped, failed }) => {
        logger.info(
          `${name} (${phase}): ${posted} posted, ${skipped.length} skipped, ${failed.length} problem(s).` +
            (skipped.length ? ` ${skipped.map((s) => `${s.key}: ${s.reason}`).join('; ')}` : ''),
        );
        if (failed.length) job.only = failed.map((f) => f.key);
        else job.tries = MAX_TRIES;
      })
      .catch((e) => logger.error(`${name} (${phase}) failed: ${e.message}`))
      .finally(() => {
        running = false;
      });
  }, TICK_MS);
  handle.unref?.();
  return handle;
}
