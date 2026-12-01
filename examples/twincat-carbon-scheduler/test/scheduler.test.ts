import { describe, expect, it } from "vitest";
import { FeedError } from "../src/feed";
import { asyncFeed, cycle, LoadScheduler } from "../src/scheduler";
import type { ScheduleVectors } from "../src/tcpou";
import { scriptedFeed } from "./scripted-feed";
import sv from "./schedule-vectors.json";

const vectors = sv as ScheduleVectors;
const T0 = Date.parse(vectors.t0) / 1000;

/** The timeline exactly as PRG_SelfTest runs it on the PLC. */
function timeline(sc: ScheduleVectors["scenarios"][number]) {
  const feed = scriptedFeed(sc.answers, T0);
  const s = new LoadScheduler(sc.config);
  let on = -1, off = -1;
  for (let m = 0; m <= vectors.minutes; m++) {
    cycle(s, feed, T0 + m * 60, m > 0, m === sc.abortMinute);
    if (s.loadEnable && on < 0) on = m;
    if (!s.loadEnable && on >= 0 && off < 0) off = m;
  }
  return { s, feed, on, off };
}

describe("LoadScheduler (shared timelines, also run on the PLC by PRG_SelfTest)", () => {
  it.each(vectors.scenarios)("$name", (sc) => {
    const { s, feed, on, off } = timeline(sc);
    expect({ onMinute: on, offMinute: off, startReason: s.startReason, refreshes: feed.refreshes.length, chargedCalls: s.chargedCalls, lastError: s.lastError }).toEqual(sc.expect);
  });

  it("the load is never on outside one run of exactly the run time, in every timeline", () => {
    for (const sc of vectors.scenarios) {
      const feed = scriptedFeed(sc.answers, T0);
      const s = new LoadScheduler(sc.config);
      const onMinutes: number[] = [];
      for (let m = 0; m <= vectors.minutes; m++) {
        cycle(s, feed, T0 + m * 60, m > 0, m === sc.abortMinute);
        if (s.loadEnable) onMinutes.push(m);
      }
      const runMinutes = sc.config.runSlots * 30;
      expect(onMinutes.length, sc.name).toBe(sc.abortMinute > 0 ? sc.expect.offMinute - sc.expect.onMinute : runMinutes);
      expect(onMinutes.at(-1)! - onMinutes[0]! + 1, sc.name).toBe(onMinutes.length); // contiguous
      if (sc.abortMinute < 0) expect(onMinutes.at(-1)! + 1, sc.name).toBeLessThanOrEqual(1 + sc.config.deadlineSlots * 30); // off by the deadline (request at minute 1)
    }
  });

  it("a second rising edge after the job starts a new job", () => {
    const sc = vectors.scenarios[0]!;
    const { s } = timeline(sc);
    const feed = scriptedFeed(sc.answers, T0);
    const t = T0 + (vectors.minutes + 1) * 60;
    cycle(s, feed, t, false, false);
    cycle(s, feed, t + 60, true, false);
    expect(s.state).toBe("fetch");
    expect(s.feedExecute).toBe(true);
  });
});

describe("asyncFeed", () => {
  const result = (now: number) => ({ slotStartUnix: now, slots: [], priceValid: false, priceGbpMwh: 0, chargedCalls: 2 });

  it("reports a refresh on a later poll with its billed calls, and clears it when execute drops", async () => {
    const f = asyncFeed(async (now) => result(now));
    expect(f.poll(true, T0)).toMatchObject({ busy: true, done: false });
    await f.settled();
    expect(f.poll(true, T0 + 1)).toMatchObject({ busy: false, done: true, chargedCalls: 2 });
    expect(f.poll(false, T0 + 2)).toMatchObject({ busy: false, done: false, chargedCalls: 0 });
  });

  it("a failure carries the calls billed before it", async () => {
    const f = asyncFeed(async () => {
      throw new FeedError(200, "carbon response is not JSON", 1);
    });
    f.poll(true, T0);
    await f.settled();
    expect(f.poll(true, T0 + 1)).toMatchObject({ error: true, message: "carbon response is not JSON", chargedCalls: 1 });
  });

  it("an abandoned refresh never reports into the next one", async () => {
    let release!: () => void;
    const slow = new Promise<void>((ok) => (release = ok));
    let n = 0;
    const f = asyncFeed(async (now) => {
      if (n++ === 0) {
        await slow;
        throw new Error("stale failure");
      }
      return result(now);
    });
    f.poll(true, T0);
    f.poll(false, T0 + 1);
    f.poll(true, T0 + 2);
    await f.settled();
    release();
    await new Promise((ok) => setTimeout(ok, 0));
    expect(f.poll(true, T0 + 3)).toMatchObject({ done: true, error: false });
  });
});
