import type { Logger } from "./logger";

/**
 * Graceful shutdown, in the one order that keeps paid requests whole:
 *
 * 1. Stop taking requests and let the ones in flight finish (at most drainMs). A paid request
 *    mid-flight still needs its session lease, the store, the feed and settlement, and issues a
 *    receipt, so nothing it uses is stopped before this.
 * 2. Run the teardown steps in order (stop workers, hand session leases back, write queued
 *    receipts, close the database).
 * 3. Exit 0. If the whole thing passes deadlineMs (a teardown step hung on a dead database, say),
 *    exit 1 anyway: a clean-ish exit inside the platform's grace period beats SIGKILL mid-write.
 *
 * A second signal while shutting down is ignored: re-running would close the stopped server (its
 * callback fires at once) and stop everything while the first drain is still waiting.
 */
export interface ShutdownOptions {
  /** server.close: stops accepting and calls back once in-flight requests finish. */
  close: (done: () => void) => void;
  steps: { name: string; run: () => unknown }[];
  drainMs: number;
  deadlineMs: number;
  log: Logger;
  exit: (code: number) => void;
}

export function createShutdown(o: ShutdownOptions) {
  let started = false;
  return async function shutdown(signal: string) {
    if (started) {
      o.log.warn({ signal }, "already shutting down; signal ignored");
      return;
    }
    started = true;
    o.log.info({ signal, drainMs: o.drainMs, deadlineMs: o.deadlineMs }, "shutting down");
    const deadline = setTimeout(() => {
      o.log.error({ deadlineMs: o.deadlineMs }, "shutdown passed its deadline; exiting now");
      o.exit(1);
    }, o.deadlineMs);
    deadline.unref?.();

    let drainTimer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      new Promise<true>((r) => o.close(() => r(true))),
      new Promise<false>((r) => (drainTimer = setTimeout(() => r(false), o.drainMs))),
    ]);
    clearTimeout(drainTimer);
    if (!drained) o.log.warn({ drainMs: o.drainMs }, "requests still in flight after the drain window; tearing down anyway");

    for (const s of o.steps) {
      try {
        await s.run();
      } catch (e) {
        // One failed step must not skip the rest (the receipts flush, the database close).
        o.log.error({ err: e, step: s.name }, "shutdown step failed; continuing");
      }
    }
    clearTimeout(deadline);
    o.exit(0);
  };
}
