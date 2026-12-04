/**
 * The live TwinCAT demo (/demo/twincat): what a Beckhoff controller running
 * examples/twincat-carbon-scheduler would decide right now, on data bought through our own rails.
 *
 * Buying: the forecast and price are bought with a house credits key (DEMO_CREDITS_KEY) through the
 * gateway's own request pipeline, in process: the same auth, billing, ledger and freshness checks
 * a customer's controller goes through, so every refresh shows up as a real, metered sale.
 *
 * Planning: the example's own code (planWindow, LoadScheduler), imported, not copied, so the page
 * shows exactly the logic the PLC twin is tested against (53 shared cases, also run on the PLC).
 *
 * Spend: a page view never buys more than once per region per DEMO_CACHE_SECONDS (and never more
 * than once per half-hour slot boundary crossing), concurrent views share one purchase, and a
 * per-replica daily budget stops buying altogether; past it, visitors see the last bought data.
 * Changing the job (length, deadline, cap) replans on the cached data for free. Refreshes in flight
 * are reserved against the budget, so a burst across every region can't overshoot it, and a region
 * whose refresh failed waits DEMO_DEFAULTS.retrySeconds before the demo tries it again. The spend is
 * kept in memory: a restart resets it, so the bound is per replica per process per UTC day.
 */
import { FeedError, fetchPlanInputs, REGIONS, REQUEST_TIMEOUT_MS, type FeedResult } from "@mx/twincat-demo/feed";
import { MAX_SLOTS, planWindow, REASON_CODE, type Plan, type Reason } from "@mx/twincat-demo/plan";
import { cycle, IDLE_POLL, LoadScheduler, type Feed, type FeedPoll, type State } from "@mx/twincat-demo/scheduler";
import { SLOT_SECONDS, slotStart, unixToIso } from "@mx/twincat-demo/time";
import { CREDITS_BALANCE_HEADER, CREDITS_CHARGED_HEADER, RECEIPT_HEADER } from "../payments/billing";
import { decodeReceiptHeader } from "../receipts/receipt";

/** Half-hours bought per refresh: 24 h, the longest deadline the page offers. */
export const HORIZON_SLOTS = 48;
/** What one controller refresh costs on credits (history GBP 0.042 + latest GBP 0.010). */
export const REFRESH_GBP = 0.052;
export const DEMO_DEFAULTS = { retrySeconds: 60, timeoutMs: REQUEST_TIMEOUT_MS } as const;
/** Origin for in-process calls; routing is by path, so the host is never looked at. */
const INTERNAL_ORIGIN = "http://gateway.internal";

export type Region = (typeof REGIONS)[number];
export const isRegion = (r: string): r is Region => (REGIONS as readonly string[]).includes(r);

/** One billed (or refused) call the demo made, as the gateway answered it. */
export interface Purchase {
  path: string;
  status: number;
  chargedGbp: number;
  /** House balance after the call, from the billing header; null when the call was refused. */
  balanceGbp: number | null;
  requestId: string | null;
  atUnix: number;
  /** The signed receipt that came back with the call (docs/receipts.md); null if refused or receipts are off. */
  receipt: { id: string; signer: string; responseHash: string; issuedAt: number } | null;
}

interface Bought {
  result: FeedResult;
  boughtAtUnix: number;
  purchases: Purchase[];
}

/** Why there is nothing to show; the page prints the message. */
export class DemoUnavailable extends Error {
  constructor(public code: "budget_spent" | "house_out_of_credits" | "house_key_rejected" | "data_unavailable", message: string) {
    super(message);
  }
}

export interface DemoOptions {
  apiKey: string;
  cacheSeconds: number;
  dailyBudgetGbp: number;
  /** Seconds before a region whose refresh failed is tried again (each try writes to the ledger). */
  retrySeconds: number;
  /** Per-call timeout, as the PLC's tTimeout. */
  timeoutMs: number;
}

export interface Job {
  region: Region;
  runSlots: number;
  deadlineSlots: number;
  priceCapGbpMwh: number;
}

function receiptOf(h: string | null): Purchase["receipt"] {
  if (!h) return null;
  try {
    const r = decodeReceiptHeader(h);
    return { id: r.receipt.id, signer: r.signer, responseHash: r.receipt.responseHash, issuedAt: Number(r.receipt.issuedAt) };
  } catch {
    return null;
  }
}

/** Bought data shifted to the slot containing `nowUnix` (a cached refresh ages into later slots). */
export function shiftTo(r: FeedResult, nowUnix: number): FeedResult {
  const k = Math.max(0, (slotStart(nowUnix) - r.slotStartUnix) / SLOT_SECONDS);
  return { ...r, slotStartUnix: r.slotStartUnix + k * SLOT_SECONDS, slots: r.slots.slice(k) };
}

export interface ControllerEvent {
  at: string;
  state: State;
  load: boolean;
  note: string;
}

const REASON_BY_CODE = new Map(Object.entries(REASON_CODE).map(([k, v]) => [v, k as Reason]));
/** How the controller log names each reason (Plan.reason keeps the codes for the API). */
const REASON_WORDS: Record<Reason, string> = {
  carbon_window: "cleanest window",
  must_run: "latest start reached",
  negative_price: "negative price",
  price_cap_defer: "deferred by the price cap",
  no_data_failsafe: "no forecast, failsafe start",
};

/**
 * The controller's day, minute by minute, as PRG_LoadScheduler runs it: the scheduler is the
 * example's LoadScheduler, the feed replays the bought forecast (each refresh sees it from that
 * minute's slot on). Revisions after now are unknown, so replans here keep the plan; on a real
 * controller each one buys the latest forecast and can move the start.
 */
export function simulateController(bought: FeedResult, job: Pick<Job, "runSlots" | "deadlineSlots" | "priceCapGbpMwh">, nowUnix: number, replanSeconds = 7200) {
  let prev = false;
  let next: FeedResult | null = null;
  const feed: Feed = {
    poll(execute: boolean, t: number): FeedPoll {
      if (!execute) {
        prev = false;
        return IDLE_POLL;
      }
      if (!prev) {
        prev = true;
        next = shiftTo(bought, t);
        return { ...IDLE_POLL, busy: true };
      }
      return { ...IDLE_POLL, done: true, result: next, chargedCalls: 2 };
    },
  };
  const s = new LoadScheduler({ runSlots: job.runSlots, deadlineSlots: job.deadlineSlots, priceCapGbpMwh: job.priceCapGbpMwh, replanSeconds, retrySeconds: 60 });
  const events: ControllerEvent[] = [];
  const hhmm = (t: number) => unixToIso(t).slice(11, 16);
  let last = "idle/false";
  const until = nowUnix + (job.deadlineSlots + 1) * SLOT_SECONDS;
  for (let t = nowUnix; t <= until; t += 60) {
    cycle(s, feed, t, true, false); // the job is requested at now, as the page's plan assumes
    const key = `${s.state}/${s.loadEnable}`;
    if (key !== last) {
      let note = "";
      if (s.state === "fetch") note = `buys the forecast and price (GBP ${REFRESH_GBP.toFixed(3)})`;
      else if (s.state === "wait" && s.plan) note = s.plan.start === 0 ? "start now" : `planned start ${hhmm(s.plannedStartUnix)} UTC (${REASON_WORDS[s.plan.reason]})`;
      else if (s.state === "run") note = `load on (${REASON_WORDS[REASON_BY_CODE.get(s.startReason) ?? "must_run"]}), off at ${hhmm(s.runEndUnix)} UTC`;
      else if (s.state === "idle") note = "load off, job done";
      events.push({ at: unixToIso(t), state: s.state, load: s.loadEnable, note });
    }
    last = key;
    if (s.state === "idle" && t > nowUnix) break;
  }
  return { events, refreshes: s.refreshes, billedCalls: s.chargedCalls, costGbp: Math.round(s.refreshes * REFRESH_GBP * 1000) / 1000 };
}

export interface DemoView {
  region: Region;
  now: string;
  slotStart: string;
  deadline: string;
  latestStart: string;
  slots: Array<{ from: string; gco2: number | null }>;
  price: { valid: boolean; gbpMwh: number | null };
  plan: Plan & { startAt: string; endAt: string };
  controller: ReturnType<typeof simulateController>;
  purchase: {
    source: "bought" | "cache" | "budget" | "fallback";
    boughtAt: string;
    ageSeconds: number;
    calls: Purchase[];
    /** The refresh that failed this time, when the page fell back to older data. */
    error: string | null;
  };
  budget: { spentTodayGbp: number; dailyGbp: number };
}

export class TwincatDemo {
  private cache = new Map<Region, Bought>();
  private inflight = new Map<Region, Promise<Bought>>();
  /** A region whose last refresh failed is not tried again until this time (as the PLC's retry). */
  private failed = new Map<Region, { untilUnix: number; error: unknown }>();
  private spend = { day: "", gbp: 0 };
  /** GBP set aside for refreshes in flight: the budget check counts them before they are billed. */
  private reserved = 0;

  constructor(
    private readonly gatewayFetch: (req: Request) => Response | Promise<Response>,
    private readonly opts: DemoOptions,
    private readonly nowMs: () => number = Date.now,
    private readonly onPurchase: (region: Region, p: Purchase[]) => void = () => {},
  ) {}

  /** GBP spent today (UTC) on this replica. */
  spentToday(): number {
    this.rollDay();
    return this.spend.gbp;
  }

  private rollDay() {
    const day = unixToIso(Math.floor(this.nowMs() / 1000)).slice(0, 10);
    if (day !== this.spend.day) this.spend = { day, gbp: 0 };
  }

  private book(gbp: number) {
    this.rollDay();
    this.spend.gbp += gbp;
  }

  /** One refresh, exactly as a controller makes it, through the gateway's own pipeline. */
  private async buy(region: Region, nowUnix: number): Promise<Bought> {
    const purchases: Purchase[] = [];
    let finished = false;
    const record = (req: Request, res: Response) => {
      const micros = (h: string) => {
        const v = res.headers.get(h);
        return v === null || !/^-?\d+$/.test(v) ? null : Number(v) / 1e6;
      };
      const p: Purchase = {
        path: new URL(req.url).pathname + new URL(req.url).search,
        status: res.status,
        chargedGbp: micros(CREDITS_CHARGED_HEADER) ?? 0,
        balanceGbp: micros(CREDITS_BALANCE_HEADER),
        requestId: res.headers.get("x-request-id"),
        atUnix: Math.floor(this.nowMs() / 1000),
        receipt: receiptOf(res.headers.get(RECEIPT_HEADER)),
      };
      // A call that answers after its refresh gave up (timed out) still cost money: book it now.
      if (finished) {
        this.book(p.chargedGbp);
        this.onPurchase(region, [p]);
      } else purchases.push(p);
      return res;
    };
    const recording = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const call = Promise.resolve(this.gatewayFetch(req)).then((res) => record(req, res));
      // In process there is no socket for the timeout to cut: race the call against the client's signal.
      const signal = init?.signal;
      if (!signal) return call;
      return Promise.race([
        call,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    }) as typeof fetch;
    try {
      const result = await fetchPlanInputs({ baseUrl: INTERNAL_ORIGIN, apiKey: this.opts.apiKey, region, horizonSlots: HORIZON_SLOTS }, nowUnix, recording, this.opts.timeoutMs);
      return { result, boughtAtUnix: nowUnix, purchases };
    } finally {
      // Booked whatever happened: a refresh that failed after a billed call still cost money.
      finished = true;
      this.book(purchases.reduce((a, p) => a + p.chargedGbp, 0));
      this.onPurchase(region, purchases);
    }
  }

  private unavailable(e: unknown): DemoUnavailable {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof FeedError && e.status === 402) return new DemoUnavailable("house_out_of_credits", "The demo's house account is out of credits. Top it up in /admin.");
    if (e instanceof FeedError && (e.status === 401 || e.status === 403))
      return new DemoUnavailable("house_key_rejected", `The gateway rejected the demo's house key (HTTP ${e.status}). Check DEMO_CREDITS_KEY and the house account.`);
    return new DemoUnavailable("data_unavailable", `The trading feed could not serve the forecast just now (${message}). Refused calls are not charged; try again in a minute.`);
  }

  /** The data to plan on: cached, freshly bought, or (budget spent, refresh failed) the last bought. */
  async data(region: Region): Promise<{ bought: Bought; source: DemoView["purchase"]["source"]; error: string | null }> {
    const nowUnix = Math.floor(this.nowMs() / 1000);
    const cached = this.cache.get(region);
    // Reusable while it still covers the current slot.
    const usable = (b: Bought | undefined) => b !== undefined && shiftTo(b.result, nowUnix).slots.length > 0;
    if (cached && nowUnix - cached.boughtAtUnix < this.opts.cacheSeconds && slotStart(nowUnix) === cached.result.slotStartUnix) return { bought: cached, source: "cache", error: null };

    let pending = this.inflight.get(region);
    if (!pending) {
      const failed = this.failed.get(region);
      if (failed && nowUnix < failed.untilUnix) {
        if (usable(cached)) return { bought: cached!, source: "fallback", error: failed.error instanceof Error ? failed.error.message : String(failed.error) };
        throw this.unavailable(failed.error);
      }
      // Refreshes in flight (any region) count against the budget before they are billed.
      if (this.spentToday() + this.reserved + REFRESH_GBP > this.opts.dailyBudgetGbp + 1e-9) {
        if (usable(cached)) return { bought: cached!, source: "budget", error: null };
        throw new DemoUnavailable("budget_spent", "Today's demo budget is spent. The demo buys again after midnight UTC.");
      }
      this.reserved += REFRESH_GBP;
      pending = this.buy(region, nowUnix).finally(() => {
        this.reserved -= REFRESH_GBP;
        this.inflight.delete(region);
      });
      pending.then(
        () => this.failed.delete(region),
        (error: unknown) => this.failed.set(region, { untilUnix: Math.floor(this.nowMs() / 1000) + this.opts.retrySeconds, error }),
      );
      this.inflight.set(region, pending);
    }
    try {
      const bought = await pending;
      this.cache.set(region, bought);
      return { bought, source: "bought", error: null };
    } catch (e) {
      if (usable(cached)) return { bought: cached!, source: "fallback", error: e instanceof Error ? e.message : String(e) };
      throw this.unavailable(e);
    }
  }

  async view(job: Job): Promise<DemoView> {
    const { bought, source, error } = await this.data(job.region);
    const nowUnix = Math.floor(this.nowMs() / 1000);
    const r = shiftTo(bought.result, nowUnix);
    const deadlineUnix = nowUnix + job.deadlineSlots * SLOT_SECONDS;
    // As FB_LoadScheduler plans: the deadline counted from now, in whole slots from the slot start.
    const plan = planWindow({
      slots: r.slots,
      runSlots: job.runSlots,
      deadlineSlots: Math.min(MAX_SLOTS, Math.trunc((deadlineUnix - r.slotStartUnix) / SLOT_SECONDS)),
      priceValid: r.priceValid,
      priceGbpMwh: r.priceGbpMwh,
      priceCapGbpMwh: job.priceCapGbpMwh,
    });
    const startUnix = plan.start === 0 ? nowUnix : r.slotStartUnix + plan.start * SLOT_SECONDS;
    return {
      region: job.region,
      now: unixToIso(nowUnix),
      slotStart: unixToIso(r.slotStartUnix),
      deadline: unixToIso(deadlineUnix),
      latestStart: unixToIso(deadlineUnix - job.runSlots * SLOT_SECONDS),
      slots: r.slots.map((s, i) => ({ from: unixToIso(r.slotStartUnix + i * SLOT_SECONDS), gco2: s.valid ? s.gco2 : null })),
      price: { valid: r.priceValid, gbpMwh: r.priceValid ? r.priceGbpMwh : null },
      plan: { ...plan, startAt: unixToIso(startUnix), endAt: unixToIso(startUnix + job.runSlots * SLOT_SECONDS) },
      controller: simulateController(bought.result, job, nowUnix),
      purchase: { source, boughtAt: unixToIso(bought.boughtAtUnix), ageSeconds: nowUnix - bought.boughtAtUnix, calls: bought.purchases, error },
      budget: { spentTodayGbp: Math.round(this.spentToday() * 1e6) / 1e6, dailyGbp: this.opts.dailyBudgetGbp },
    };
  }
}

