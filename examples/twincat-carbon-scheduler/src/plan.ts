/**
 * The scheduling decision: when should a flexible load of `runSlots` half-hours start so it ends
 * by the deadline at the lowest average grid carbon intensity? Mirrors FB_PlanWindow (and its
 * helpers F_WindowAvg, F_BestWindow) in ../twincat/src line for line. The PLC self-test
 * (PRG_SelfTest, generated from test/vectors.json) runs the same cases on the controller.
 *
 * Rules, in order:
 *  1. must_run          the deadline leaves no slack: start now.
 *  2. negative_price    the latest imbalance price is below zero (being paid to consume): start now.
 *  3. no_data_failsafe  no window inside the deadline has a valid forecast for every slot: start now,
 *                       so the job still completes. A data outage never cancels the load.
 *  4. price_cap_defer   the best window starts now but the latest price is at or above the cap, and
 *                       a later window exists: take the best later one.
 *  5. carbon_window     the lowest average window; ties go to the earliest.
 *
 * Prices only act on "now": Elexon publishes outturn, not forecasts, so the feed has no future price.
 */

/** Largest horizon the PLC holds: 48 h of half-hours. */
export const MAX_SLOTS = 96;

export type Reason = "carbon_window" | "must_run" | "negative_price" | "price_cap_defer" | "no_data_failsafe";
/** Numeric codes of E_PlanReason on the PLC. */
export const REASON_CODE: Record<Reason, number> = { carbon_window: 1, must_run: 2, negative_price: 3, price_cap_defer: 4, no_data_failsafe: 5 };

export interface Slot {
  gco2: number;
  valid: boolean;
}

export interface PlanInput {
  /** Slot 0 is the half-hour containing now; at most MAX_SLOTS are read. */
  slots: readonly Slot[];
  /** Half-hours the load must run, back to back (>= 1). */
  runSlots: number;
  /** The load must finish within this many half-hours, counted from the start of slot 0. */
  deadlineSlots: number;
  priceValid: boolean;
  priceGbpMwh: number;
  /** 0 switches the cap off. */
  priceCapGbpMwh: number;
}

export interface Plan {
  /** Slot offset to start in; 0 means now. */
  start: number;
  /** Average gCO2/kWh over the chosen window (0 when it has no valid forecast). */
  windowAvg: number;
  /** Average over the window starting now, for the saving; runNowValid says whether it exists. */
  runNowAvg: number;
  runNowValid: boolean;
  /** (runNowAvg - windowAvg) / runNowAvg * 100, else 0. */
  savingPct: number;
  runNow: boolean;
  reason: Reason;
}

/** F_WindowAvg: the window's average if every slot in it is valid and inside `count`. */
export function windowAvg(slots: readonly Slot[], count: number, start: number, len: number): number | null {
  if (start < 0 || len < 1 || start + len > count) return null;
  let sum = 0;
  for (let i = start; i < start + len; i++) {
    const s = slots[i];
    if (!s || !s.valid) return null;
    sum += s.gco2;
  }
  return sum / len;
}

/** F_BestWindow: the lowest-average start in [first, last]; strict < keeps the earliest on a tie. */
export function bestWindow(slots: readonly Slot[], count: number, first: number, last: number, len: number): { start: number; avg: number } | null {
  let best: { start: number; avg: number } | null = null;
  for (let s = first; s <= last; s++) {
    const avg = windowAvg(slots, count, s, len);
    if (avg !== null && (best === null || avg < best.avg)) best = { start: s, avg };
  }
  return best;
}

/** FB_PlanWindow. */
export function planWindow(i: PlanInput): Plan {
  const count = Math.min(i.slots.length, MAX_SLOTS);
  const len = Math.max(1, Math.min(i.runSlots, MAX_SLOTS));
  const deadline = Math.min(i.deadlineSlots, MAX_SLOTS);
  const lastStart = Math.min(deadline - len, count - len);
  const now = windowAvg(i.slots, count, 0, len);
  const done = (start: number, avg: number, reason: Reason): Plan => {
    const savingPct = now !== null && now > 0 ? ((now - avg) / now) * 100 : 0;
    return { start, windowAvg: avg, runNowAvg: now ?? 0, runNowValid: now !== null, savingPct, runNow: start === 0, reason };
  };

  if (deadline - len <= 0) return done(0, now ?? 0, "must_run");
  if (i.priceValid && i.priceGbpMwh < 0) return done(0, now ?? 0, "negative_price");
  const best = bestWindow(i.slots, count, 0, lastStart, len);
  if (best === null) return done(0, now ?? 0, "no_data_failsafe");
  if (best.start === 0 && i.priceCapGbpMwh > 0 && i.priceValid && i.priceGbpMwh >= i.priceCapGbpMwh) {
    const later = bestWindow(i.slots, count, 1, lastStart, len);
    if (later !== null) return done(later.start, later.avg, "price_cap_defer");
  }
  return done(best.start, best.avg, "carbon_window");
}
