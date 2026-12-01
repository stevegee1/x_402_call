import { describe, expect, it } from "vitest";
import { MAX_SLOTS, planWindow, REASON_CODE, type Reason, type Slot } from "../src/plan";
import vectors from "./vectors.json";

const toSlots = (xs: Array<number | null>): Slot[] => xs.map((g) => (g === null ? { gco2: 0, valid: false } : { gco2: g, valid: true }));

describe("planWindow (shared vectors, also run on the PLC by PRG_SelfTest)", () => {
  it.each(vectors.plan)("$name", (c) => {
    const p = planWindow({ ...c, slots: toSlots(c.slots) });
    expect(p.start).toBe(c.expect.start);
    expect(p.reason).toBe(c.expect.reason as Reason);
    expect(p.windowAvg).toBeCloseTo(c.expect.windowAvg, 9);
    expect(p.runNowAvg).toBeCloseTo(c.expect.runNowAvg, 9);
    expect(p.runNowValid).toBe(c.expect.runNowValid);
    expect(p.savingPct).toBeCloseTo(c.expect.savingPct, 9);
    expect(p.runNow).toBe(c.expect.start === 0);
  });

  it("the vectors cover every reason", () => {
    expect(new Set(vectors.plan.map((c) => c.expect.reason))).toEqual(new Set(Object.keys(REASON_CODE)));
  });
});

describe("planWindow properties on random forecasts", () => {
  let x = 7;
  const rand = () => ((x = (x * 1103515245 + 12345) >>> 0) / 2 ** 32);

  it("a carbon_window plan is complete, inside the deadline, minimal, and the earliest minimum", () => {
    for (let n = 0; n < 3000; n++) {
      const count = 1 + Math.floor(rand() * MAX_SLOTS);
      const slots = Array.from({ length: count }, () => (rand() < 0.1 ? { gco2: 0, valid: false } : { gco2: Math.round(rand() * 400), valid: true }));
      const runSlots = 1 + Math.floor(rand() * 8);
      const deadlineSlots = 1 + Math.floor(rand() * MAX_SLOTS);
      const p = planWindow({ slots, runSlots, deadlineSlots, priceValid: false, priceGbpMwh: 0, priceCapGbpMwh: 0 });
      const avgs: Array<number | null> = [];
      for (let s = 0; s + runSlots <= Math.min(deadlineSlots, count); s++) {
        const w = slots.slice(s, s + runSlots);
        avgs.push(w.every((v) => v.valid) ? w.reduce((a, v) => a + v.gco2, 0) / runSlots : null);
      }
      if (deadlineSlots - runSlots <= 0) expect(p.reason).toBe("must_run");
      else if (avgs.every((a) => a === null)) expect(p.reason).toBe("no_data_failsafe");
      else {
        expect(p.reason).toBe("carbon_window");
        const min = Math.min(...avgs.filter((a): a is number => a !== null));
        expect(p.windowAvg).toBe(min);
        expect(avgs.indexOf(min)).toBe(p.start);
      }
      expect(p.runNow).toBe(p.start === 0);
    }
  });

  it("never reads past MAX_SLOTS however long the input", () => {
    const slots = Array.from({ length: 200 }, (_, i) => ({ gco2: i < MAX_SLOTS ? 100 : 1, valid: true }));
    const p = planWindow({ slots, runSlots: 2, deadlineSlots: 200, priceValid: false, priceGbpMwh: 0, priceCapGbpMwh: 0 });
    expect(p.start).toBe(0);
    expect(p.windowAvg).toBe(100);
  });

  it("clamps a zero or negative run length to one half-hour", () => {
    const p = planWindow({ slots: toSlots([30, 10, 20]), runSlots: 0, deadlineSlots: 3, priceValid: false, priceGbpMwh: 0, priceCapGbpMwh: 0 });
    expect(p).toMatchObject({ start: 1, windowAvg: 10 });
  });
});
