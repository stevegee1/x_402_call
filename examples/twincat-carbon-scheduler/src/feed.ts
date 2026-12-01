/**
 * The two gateway calls the PLC makes per refresh, and how their bodies become plan inputs.
 * Mirrors FB_WearebaseFeed in ../twincat/src: same URLs, same header, same slot mapping, same
 * status handling. The gateway contract test (apps/gateway/test/products/trading/
 * twincat-feed.e2e.test.ts) runs this against the real trading product with a credits key.
 */
import { MAX_SLOTS, type Slot } from "./plan";
import { isoToUnix, SLOT_SECONDS, slotStart, unixToIso } from "./time";

/** Credits prices per call (GBP net of VAT), from apps/gateway/src/products/trading/resources.ts. */
export const CREDITS_GBP = { history: 0.042, latest: 0.01 } as const;

/** The 14 NESO distribution regions the trading feed sells (regional_carbon_intensity series). */
export const REGIONS = [
  "north_scotland", "south_scotland", "north_west_england", "north_east_england", "yorkshire", "north_wales_merseyside", "south_wales",
  "west_midlands", "east_midlands", "east_england", "south_west_england", "south_england", "london", "south_east_england",
] as const;

/** A price older than this (period start before now's slot minus 1 h) is not acted on. */
export const PRICE_MAX_AGE_SECONDS = 3600;

export interface FeedConfig {
  baseUrl: string;
  /** A credits API key, "mk_live_…" or "mk_test_…". */
  apiKey: string;
  region: string;
  /** Half-hours of forecast to fetch, 1..MAX_SLOTS. */
  horizonSlots: number;
}

export interface FeedResult {
  slotStartUnix: number;
  slots: Slot[];
  priceValid: boolean;
  priceGbpMwh: number;
  /** 200 responses: each one was billed. */
  chargedCalls: number;
}

/** Per-request timeout, as tTimeout on FB_WearebaseFeed (covers sending and waiting). */
export const REQUEST_TIMEOUT_MS = 20_000;

/** A failed refresh. chargedCalls > 0 means the carbon call was billed before it failed. */
export class FeedError extends Error {
  constructor(public status: number, message: string, public chargedCalls = 0) {
    super(message);
  }
}

/** E_FeedError text on the PLC: what the operator sees for each refusal. None of these is charged. */
export function statusMessage(status: number): string {
  switch (status) {
    case 400: return "bad request (check region and horizon)";
    case 401: return "API key rejected";
    case 402: return "out of credits: top up the account";
    case 404: return "no forecast recorded for this range yet";
    case 503: return "data stale or store unavailable: retry later";
    default: return `HTTP ${status}`;
  }
}

export const historyPath = (region: string, startUnix: number, horizonSlots: number) =>
  `/v1/trading/regional_carbon_intensity/${region}/history?from=${unixToIso(startUnix)}&to=${unixToIso(startUnix + horizonSlots * SLOT_SECONDS)}`;
export const PRICE_PATH = "/v1/trading/system_prices/latest";

interface Period {
  from?: unknown;
  value?: unknown;
  quality?: unknown;
  series?: unknown;
}

/** Carbon history body → slots. Only quality "ok" periods on a slot boundary inside the horizon count. */
export function slotsFromHistory(body: { data?: Period[] }, slotStartUnix: number, horizonSlots: number): Slot[] {
  const n = Math.min(horizonSlots, MAX_SLOTS);
  const slots: Slot[] = Array.from({ length: n }, () => ({ gco2: 0, valid: false }));
  for (const p of body.data ?? []) {
    const t = typeof p.from === "string" ? isoToUnix(p.from) : -1;
    if (t < 0 || p.quality !== "ok" || typeof p.value !== "number") continue;
    const off = t - slotStartUnix;
    if (off < 0 || off % SLOT_SECONDS !== 0 || off / SLOT_SECONDS >= n) continue;
    slots[off / SLOT_SECONDS] = { gco2: p.value, valid: true };
  }
  return slots;
}

/** Latest system prices body → the SSP, if it is "ok" and recent enough to act on. */
export function priceFromLatest(body: { data?: Period[] }, slotStartUnix: number): { valid: boolean; gbpMwh: number } {
  const ssp = (body.data ?? []).find((p) => p.series === "ssp");
  const t = ssp && typeof ssp.from === "string" ? isoToUnix(ssp.from) : -1;
  if (!ssp || t < 0 || ssp.quality !== "ok" || typeof ssp.value !== "number" || t < slotStartUnix - PRICE_MAX_AGE_SECONDS) return { valid: false, gbpMwh: 0 };
  return { valid: true, gbpMwh: ssp.value };
}

/**
 * One refresh: carbon history for the horizon, then the latest price. A failed price call does not
 * fail the refresh (the plan runs on carbon alone); a failed carbon call does.
 */
export async function fetchPlanInputs(cfg: FeedConfig, nowUnix: number, fetchImpl: typeof fetch = fetch, timeoutMs = REQUEST_TIMEOUT_MS): Promise<FeedResult> {
  if (!(cfg.horizonSlots >= 1 && cfg.horizonSlots <= MAX_SLOTS)) throw new FeedError(0, `horizonSlots must be 1..${MAX_SLOTS}`);
  const start = slotStart(nowUnix);
  const get = (path: string) =>
    fetchImpl(`${cfg.baseUrl.replace(/\/$/, "")}${path}`, { headers: { authorization: `Bearer ${cfg.apiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });

  const carbon = await get(historyPath(cfg.region, start, cfg.horizonSlots)).catch((e: unknown) => {
    throw new FeedError(0, (e as Error)?.name === "TimeoutError" ? "carbon request timed out" : "carbon request failed");
  });
  if (carbon.status !== 200) throw new FeedError(carbon.status, statusMessage(carbon.status));
  // From here the call is billed: a body we cannot read still counts, and the scheduler backs off.
  let body: { data?: Period[] };
  try {
    body = (await carbon.json()) as { data?: Period[] };
  } catch {
    throw new FeedError(200, "carbon response is not JSON", 1);
  }
  const slots = slotsFromHistory(body, start, cfg.horizonSlots);

  let charged = 1;
  let price = { valid: false, gbpMwh: 0 };
  try {
    const latest = await get(PRICE_PATH);
    if (latest.status === 200) {
      charged++;
      price = priceFromLatest((await latest.json()) as { data?: Period[] }, start);
    }
  } catch {
    // Price is optional: plan on carbon alone, as FB_WearebaseFeed does.
  }
  return { slotStartUnix: start, slots, priceValid: price.valid, priceGbpMwh: price.gbpMwh, chargedCalls: charged };
}
