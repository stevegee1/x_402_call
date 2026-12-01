/**
 * Contract test for the TwinCAT demo (examples/twincat-carbon-scheduler): its client, which mirrors
 * the PLC's FB_WearebaseFeed call for call, against the real trading product, paying with a credits
 * key. If the history or latest response shape, the paths or the credits rail change, this fails
 * before a controller in the field does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedError, fetchPlanInputs } from "../../../../../examples/twincat-carbon-scheduler/src/feed";
import { planWindow } from "../../../../../examples/twincat-carbon-scheduler/src/plan";
import { TradingProduct } from "../../../src/products/trading";
import { TRADING_DATASETS } from "../../../src/products/trading/datasets";
import { ADMIN_TOKEN, BASE_URL, createTestEnv, type TestEnv } from "../../helpers";
import { CUR, MultiFakeStore, P, storeRows, T0, tradingSources, value } from "./fixtures";

describe("TwinCAT demo client against the trading feed, on credits", () => {
  let env: TestEnv;
  let store: MultiFakeStore;
  let caches: Awaited<ReturnType<typeof tradingSources>>["caches"];

  beforeEach(async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    store = new MultiFakeStore(storeRows());
    const built = await tradingSources(store, new Map());
    caches = built.caches;
    env = await createTestEnv({}, { products: [new TradingProduct(built.sources, Date.now)] });
  });
  afterEach(() => vi.useRealTimers());

  async function creditsKey(netGbp: number) {
    const signup = await (await env.fetch(`${BASE_URL}/v1/credits/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company: "Integrator Ltd", email: "i@b.test", country: "GB" }) })).json();
    if (netGbp > 0) await env.fetch(`${BASE_URL}/admin/credits/${signup.account_id}/topup`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ net_gbp: netGbp, reference: "t" }) });
    return signup.api_key as string;
  }
  const balance = async (key: string) => (await (await env.fetch(`${BASE_URL}/v1/credits/balance`, { headers: { authorization: `Bearer ${key}` } })).json()).balance_gbp as number;
  const nowUnix = T0 / 1000;
  const cfg = (apiKey: string) => ({ baseUrl: BASE_URL, apiKey, region: "london", horizonSlots: 48 });

  it("reads 24 h of the regional forecast from the current half-hour and the latest SSP, for GBP 0.052", async () => {
    const key = await creditsKey(5);
    const r = await fetchPlanInputs(cfg(key), nowUnix, env.fetch);
    const londonIdx = TRADING_DATASETS.find((d) => d.key === "regional_carbon_intensity")!.spec.regions.indexOf("london");
    const sspIdx = TRADING_DATASETS.find((d) => d.key === "system_prices")!.spec.regions.indexOf("ssp");
    expect(r.slotStartUnix).toBe(CUR / 1000);
    expect(r.slots).toHaveLength(48);
    expect(r.slots.every((s) => s.valid)).toBe(true);
    r.slots.forEach((s, i) => expect(s.gco2).toBe(value(CUR + i * P, londonIdx))); // the revision, not the first version
    expect(r).toMatchObject({ priceValid: true, priceGbpMwh: value(CUR, sspIdx), chargedCalls: 2 });
    expect(await balance(key)).toBeCloseTo(5 - 0.052, 6);
  });

  it("a revised forecast with an evening dip moves the planned start onto the dip", async () => {
    const key = await creditsKey(5);
    for (let i = 6; i < 10; i++) store.append("neso.regional_carbon_intensity", "london", CUR + i * P, 50, T0 - 60_000);
    await caches.get("regional_carbon_intensity")!.refresh();
    const r = await fetchPlanInputs(cfg(key), nowUnix, env.fetch);
    const plan = planWindow({ slots: r.slots, runSlots: 4, deadlineSlots: 24, priceValid: r.priceValid, priceGbpMwh: r.priceGbpMwh, priceCapGbpMwh: 0 });
    expect(plan).toMatchObject({ start: 6, reason: "carbon_window", windowAvg: 50 });
  });

  it("an account with no credits gets 402 with the operator message, and is charged nothing", async () => {
    const key = await creditsKey(0);
    const err = await fetchPlanInputs(cfg(key), nowUnix, env.fetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedError);
    expect(err).toMatchObject({ status: 402, message: "out of credits: top up the account" });
    expect(await balance(key)).toBe(0);
  });

  it("a stale forecast is refused (503) and the refresh fails without a charge", async () => {
    const key = await creditsKey(5);
    vi.setSystemTime(T0 + 25 * 60_000); // ingest last ran at T0 - 1 min: 26 min ago, past the 20 min limit
    const err = await fetchPlanInputs(cfg(key), nowUnix + 25 * 60, env.fetch).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503 });
    expect(await balance(key)).toBe(5);
  });
});
