/**
 * The meeting demo: what the PLC would decide, run on a laptop with the same logic.
 *
 * Live, against a gateway with a credits key (two billed calls, GBP 0.052):
 *   pnpm --filter @mx/twincat-demo demo --gateway https://<gateway> --key mk_test_... --region london
 * Offline, on a recorded NESO forecast (no network, no charge):
 *   pnpm --filter @mx/twincat-demo demo --fixture fixtures/london-2026-12-01T21.json --now 2026-12-01T21:10:00Z
 *
 * Options: --run-slots 4 (2 h)  --deadline-slots 24 (12 h)  --price-cap 0  --horizon 48
 *          --price <GBP/MWh> (offline: pretend latest SSP)  --simulate (step the PLC state machine
 *          through the job minute by minute and print when the load switches)
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CREDITS_GBP, fetchPlanInputs, type FeedResult, priceFromLatest, REGIONS, slotsFromHistory } from "./feed";
import { MAX_SLOTS, planWindow, type Plan } from "./plan";
import { asyncFeed, cycle, LoadScheduler, type SchedulerConfig } from "./scheduler";
import { isoToUnix, SLOT_SECONDS, slotStart, unixToIso } from "./time";

export interface DemoOptions {
  gateway?: string;
  key?: string;
  region: string;
  fixture?: string;
  now?: string;
  runSlots: number;
  deadlineSlots: number;
  priceCap: number;
  horizon: number;
  price?: number;
  simulate: boolean;
}

export function parseOptions(argv: string[]): DemoOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      gateway: { type: "string" },
      key: { type: "string" },
      region: { type: "string", default: "london" },
      fixture: { type: "string" },
      now: { type: "string" },
      "run-slots": { type: "string", default: "4" },
      "deadline-slots": { type: "string", default: "24" },
      "price-cap": { type: "string", default: "0" },
      horizon: { type: "string", default: "48" },
      price: { type: "string" },
      simulate: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const int = (k: string, v: string, lo: number, hi: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${k} must be a whole number ${lo}..${hi}`);
    return n;
  };
  const o: DemoOptions = {
    gateway: values.gateway,
    key: values.key ?? process.env.WEAREBASE_API_KEY,
    region: values.region!,
    fixture: values.fixture,
    now: values.now,
    runSlots: int("run-slots", values["run-slots"]!, 1, MAX_SLOTS),
    deadlineSlots: int("deadline-slots", values["deadline-slots"]!, 1, MAX_SLOTS),
    priceCap: Number(values["price-cap"]),
    horizon: int("horizon", values.horizon!, 1, MAX_SLOTS),
    price: values.price === undefined ? undefined : Number(values.price),
    simulate: values.simulate!,
  };
  if (!REGIONS.includes(o.region as (typeof REGIONS)[number])) throw new Error(`--region must be one of: ${REGIONS.join(", ")}`);
  if (!Number.isFinite(o.priceCap) || o.priceCap < 0) throw new Error("--price-cap must be >= 0 (0 = off)");
  if (o.price !== undefined && !Number.isFinite(o.price)) throw new Error("--price must be a number");
  if (!o.fixture && !(o.gateway && o.key)) throw new Error("give --fixture <file>, or --gateway <url> with --key (or WEAREBASE_API_KEY)");
  if (o.fixture && o.gateway) throw new Error("--fixture and --gateway are exclusive");
  return o;
}

/** Offline refresh from a recorded history body: same mapping as the live client, no charge. */
export function fixtureRefresh(body: unknown, horizon: number, price?: number) {
  return async (nowUnix: number): Promise<FeedResult> => {
    const start = slotStart(nowUnix);
    const p = price === undefined ? { valid: false, gbpMwh: 0 } : priceFromLatest({ data: [{ series: "ssp", from: unixToIso(start), value: price, quality: "ok" }] }, start);
    return { slotStartUnix: start, slots: slotsFromHistory(body as { data?: [] }, start, horizon), priceValid: p.valid, priceGbpMwh: p.gbpMwh, chargedCalls: 0 };
  };
}

const REASON_TEXT: Record<Plan["reason"], string> = {
  carbon_window: "lowest average carbon window before the deadline",
  must_run: "no slack before the deadline: start now",
  negative_price: "imbalance price below zero: start now",
  price_cap_defer: "price at or above the cap: deferred to the best later window",
  no_data_failsafe: "no complete forecast window: start now so the job completes",
};

const hhmm = (unix: number) => unixToIso(unix).slice(11, 16);

/** The printed report: a bar per half-hour, the window marked, the decision and its cost. */
export function render(r: FeedResult, plan: Plan, o: Pick<DemoOptions, "runSlots" | "deadlineSlots" | "region">, chargedGbp: number): string {
  const valid = r.slots.filter((s) => s.valid).map((s) => s.gco2);
  const max = Math.max(1, ...valid);
  const lines = [`Region ${o.region}, forecast from ${unixToIso(r.slotStartUnix)} (${r.slots.length} half-hours)`, ""];
  r.slots.forEach((s, i) => {
    const t = r.slotStartUnix + i * SLOT_SECONDS;
    const inWindow = i >= plan.start && i < plan.start + o.runSlots;
    const mark = inWindow ? "RUN " : i >= o.deadlineSlots ? "    " : " .  ";
    const bar = s.valid ? "#".repeat(Math.round((s.gco2 / max) * 40)) : "(no forecast)";
    lines.push(`${hhmm(t)} ${mark}${s.valid ? String(Math.round(s.gco2)).padStart(4) : "   -"} ${bar}${i === o.deadlineSlots - 1 ? "   <- deadline" : ""}`);
  });
  const start = r.slotStartUnix + plan.start * SLOT_SECONDS;
  lines.push(
    "",
    `Decision: start ${plan.runNow ? "NOW" : `at ${hhmm(start)} UTC`} for ${(o.runSlots * SLOT_SECONDS) / 3600} h  (${REASON_TEXT[plan.reason]})`,
    `Window average ${plan.windowAvg.toFixed(1)} gCO2/kWh` +
      (plan.runNowValid ? ` vs ${plan.runNowAvg.toFixed(1)} if started now: ${plan.savingPct.toFixed(1)}% less carbon` : ""),
    r.priceValid ? `Latest system sell price ${r.priceGbpMwh.toFixed(2)} GBP/MWh` : "No current price used",
    `Cost of this refresh: GBP ${chargedGbp.toFixed(3)} (${r.chargedCalls} billed call${r.chargedCalls === 1 ? "" : "s"})`,
  );
  return lines.join("\n");
}

/** Steps the scheduler minute by minute through one job and lists every state change. */
export async function simulate(refresh: (nowUnix: number) => Promise<FeedResult>, cfg: SchedulerConfig, startUnix: number): Promise<string[]> {
  const feed = asyncFeed(refresh);
  const s = new LoadScheduler(cfg);
  const log: string[] = [];
  let last = "";
  const endBy = slotStart(startUnix) + (cfg.deadlineSlots + 1) * SLOT_SECONDS;
  for (let t = startUnix; t <= endBy; t += 60) {
    cycle(s, feed, t, t > startUnix, false); // the request rises on the second cycle and stays high
    await feed.settled();
    const line = `${s.state}${s.loadEnable ? " LOAD ON" : ""}`;
    if (line !== last) log.push(`${hhmm(t)} ${line}${s.lastError ? ` (${s.lastError})` : ""}`);
    last = line;
    if (s.state === "idle" && t > startUnix + 60) break;
  }
  log.push(`refreshes ${s.refreshes}, billed calls ${s.chargedCalls}`);
  return log;
}

async function main() {
  const o = parseOptions(process.argv.slice(2));
  const nowUnix = o.now ? isoToUnix(o.now) : Math.floor(Date.now() / 1000);
  if (nowUnix < 0) throw new Error("--now must look like 2026-12-01T21:10:00Z");
  const refresh = o.fixture
    ? fixtureRefresh(JSON.parse(readFileSync(o.fixture, "utf8")), o.horizon, o.price)
    : (t: number) => fetchPlanInputs({ baseUrl: o.gateway!, apiKey: o.key!, region: o.region, horizonSlots: o.horizon }, t);

  const r = await refresh(nowUnix);
  const plan = planWindow({ slots: r.slots, runSlots: o.runSlots, deadlineSlots: o.deadlineSlots, priceValid: r.priceValid, priceGbpMwh: r.priceGbpMwh, priceCapGbpMwh: o.priceCap });
  const charged = r.chargedCalls >= 1 ? CREDITS_GBP.history + (r.chargedCalls >= 2 ? CREDITS_GBP.latest : 0) : 0;
  console.log(render(r, plan, o, charged));

  if (o.simulate) {
    if (!o.fixture) throw new Error("--simulate runs offline only (it would bill every replan); use --fixture");
    console.log("\nPLC state machine, minute by minute:");
    for (const l of await simulate(refresh, { runSlots: o.runSlots, deadlineSlots: o.deadlineSlots, priceCapGbpMwh: o.priceCap, replanSeconds: 7200, retrySeconds: 60 }, nowUnix)) console.log(`  ${l}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
