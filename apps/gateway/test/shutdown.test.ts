import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger";
import { createShutdown } from "../src/shutdown";

const log = createLogger("silent");

function harness(o: { closeAfterMs?: number | null; steps?: { name: string; run: () => unknown }[] } = {}) {
  const events: string[] = [];
  const exit = vi.fn((code: number) => void events.push(`exit ${code}`));
  const close = vi.fn((done: () => void) => {
    events.push("close");
    if (o.closeAfterMs !== null) setTimeout(() => (events.push("drained"), done()), o.closeAfterMs ?? 0);
  });
  const steps = o.steps ?? ["sessions", "receipts", "store"].map((name) => ({ name, run: () => void events.push(name) }));
  return { events, exit, close, shutdown: createShutdown({ close, steps, drainMs: 1_000, deadlineMs: 5_000, log, exit }) };
}

describe("graceful shutdown", () => {
  it("drains in-flight requests BEFORE stopping anything they use, then tears down in order and exits 0", async () => {
    vi.useFakeTimers();
    const h = harness({ closeAfterMs: 300 });
    const done = h.shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(300);
    await done;
    expect(h.events).toEqual(["close", "drained", "sessions", "receipts", "store", "exit 0"]);
    vi.useRealTimers();
  });

  it("a request that never finishes holds teardown for drainMs only", async () => {
    vi.useFakeTimers();
    const h = harness({ closeAfterMs: null });
    const done = h.shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(h.events).toEqual(["close"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(h.events).toEqual(["close", "sessions", "receipts", "store", "exit 0"]);
    vi.useRealTimers();
  });

  it("a second signal is ignored: nothing is stopped while the first drain still waits", async () => {
    vi.useFakeTimers();
    const h = harness({ closeAfterMs: 500 });
    const first = h.shutdown("SIGTERM");
    await h.shutdown("SIGINT");
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual(["close"]);
    await vi.advanceTimersByTimeAsync(500);
    await first;
    expect(h.exit).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("a hung step (database down) cannot outlive the deadline: exit 1", async () => {
    vi.useFakeTimers();
    const h = harness({ steps: [{ name: "receipts", run: () => new Promise(() => {}) }] });
    void h.shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.exit).toHaveBeenCalledWith(1);
    vi.useRealTimers();
  });

  it("a failed step does not skip the rest: queued receipts are still written, the store still closed", async () => {
    const ran: string[] = [];
    const h = harness({
      steps: [
        { name: "sessions", run: () => Promise.reject(new Error("lease report failed")) },
        { name: "receipts", run: () => void ran.push("receipts") },
        { name: "store", run: () => void ran.push("store") },
      ],
    });
    await h.shutdown("SIGTERM");
    expect(ran).toEqual(["receipts", "store"]);
    expect(h.exit).toHaveBeenCalledWith(0);
  });
});
