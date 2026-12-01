import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureRefresh, parseOptions, render, simulate } from "../src/demo";
import { planWindow } from "../src/plan";
import { isoToUnix } from "../src/time";

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "london-2026-12-01T21.json"), "utf8"));
const NOW = isoToUnix("2026-12-01T21:10:00Z");

describe("demo CLI", () => {
  it("validates its options before doing anything", () => {
    expect(() => parseOptions([])).toThrow(/--fixture/);
    expect(() => parseOptions(["--fixture", "f", "--region", "paris"])).toThrow(/--region/);
    expect(() => parseOptions(["--fixture", "f", "--run-slots", "0"])).toThrow(/--run-slots/);
    expect(() => parseOptions(["--fixture", "f", "--horizon", "97"])).toThrow(/--horizon/);
    expect(() => parseOptions(["--fixture", "f", "--gateway", "https://x", "--key", "k"])).toThrow(/exclusive/);
    expect(parseOptions(["--fixture", "f"])).toMatchObject({ region: "london", runSlots: 4, deadlineSlots: 24, horizon: 48, priceCap: 0, simulate: false });
  });

  it("on the recorded London forecast, picks the overnight trough and says why", async () => {
    const r = await fixtureRefresh(fixture, 48)(NOW);
    expect(r.slots.every((s) => s.valid)).toBe(true);
    const plan = planWindow({ slots: r.slots, runSlots: 4, deadlineSlots: 24, priceValid: false, priceGbpMwh: 0, priceCapGbpMwh: 0 });
    const out = render(r, plan, { runSlots: 4, deadlineSlots: 24, region: "london" }, 0);
    expect(out).toContain("Decision: start at 03:30 UTC for 2 h  (lowest average carbon window before the deadline)");
    expect(out).toContain("Window average 142.5 gCO2/kWh vs 165.8 if started now: 14.0% less carbon");
    expect(out.match(/ RUN /g)).toHaveLength(4);
    expect(out).toContain("<- deadline");
  });

  it("a negative price in the demo starts now", async () => {
    const r = await fixtureRefresh(fixture, 48, -3)(NOW);
    const plan = planWindow({ slots: r.slots, runSlots: 4, deadlineSlots: 24, priceValid: r.priceValid, priceGbpMwh: r.priceGbpMwh, priceCapGbpMwh: 0 });
    expect(render(r, plan, { runSlots: 4, deadlineSlots: 24, region: "london" }, 0)).toContain("Decision: start NOW");
  });

  it("the simulated PLC switches the load on at the planned time and off two hours later", async () => {
    const log = await simulate(fixtureRefresh(fixture, 48), { runSlots: 4, deadlineSlots: 24, priceCapGbpMwh: 0, replanSeconds: 7200, retrySeconds: 60 }, NOW);
    expect(log).toContain("03:30 run LOAD ON");
    expect(log).toContain("05:30 idle");
    expect(log.at(-1)).toBe("refreshes 4, billed calls 0");
  });
});
