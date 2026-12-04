/**
 * The live TwinCAT demo (/demo/twincat): buys through the gateway's own credits pipeline, in
 * process, against the real TradingProduct; plans with the example's own code. Covers what it
 * charges, when it buys again, what it shows when it can't buy, and the page it serves.
 */
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planWindow } from "@mx/twincat-demo/plan";
import { loadConfig } from "../../src/config";
import type { AppEnv } from "../../src/context";
import { DemoUnavailable, REFRESH_GBP, shiftTo, simulateController, TwincatDemo } from "../../src/demo/twincat";
import { TradingProduct } from "../../src/products/trading";
import { DEMO_JS, demoRoutes, PLAYBACK_CORE } from "../../src/routes/demo";
import { ADMIN_TOKEN, BASE_URL, createTestEnv, PAY_TO, RECEIPT_TEST_KEY, type TestEnv } from "../helpers";
import { privateKeyToAccount } from "viem/accounts";
import { createLogger } from "../../src/logger";
import { ReceiptIssuer } from "../../src/receipts/issuer";
import { MemoryReceiptStore } from "../../src/receipts/store";
import { CUR, MultiFakeStore, P, storeRows, T0, tradingSources, value } from "../products/trading/fixtures";
import { TRADING_DATASETS } from "../../src/products/trading/datasets";

const LONDON = TRADING_DATASETS.find((d) => d.key === "regional_carbon_intensity")!.spec.regions.indexOf("london");

describe("TwinCAT live demo", () => {
  let env: TestEnv;
  let store: MultiFakeStore;
  let caches: Awaited<ReturnType<typeof tradingSources>>["caches"];
  let ingest: Map<string, number | null>;
  /** Every call the demo made into the gateway, by path. */
  let gatewayCalls: string[];

  /** Time passes with ingest-env and the follower running: the feed stays fresh. */
  async function advanceTo(t: number, { ingestRuns = true } = {}) {
    vi.setSystemTime(t);
    if (ingestRuns) for (const d of TRADING_DATASETS) ingest.set(d.key, t - 60_000);
    for (const c of caches.values()) await c.refresh();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    store = new MultiFakeStore(storeRows());
    ingest = new Map();
    gatewayCalls = [];
    const built = await tradingSources(store, ingest);
    caches = built.caches;
    env = await createTestEnv({}, { products: [new TradingProduct(built.sources, Date.now)] });
  });
  afterEach(() => vi.useRealTimers());

  async function houseKey(netGbp: number) {
    const signup = await (await env.fetch(`${BASE_URL}/v1/credits/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company: "AIRivets demo", email: "demo@b.test", country: "GB" }) })).json();
    if (netGbp > 0) await env.fetch(`${BASE_URL}/admin/credits/${signup.account_id}/topup`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ net_gbp: netGbp, reference: "t" }) });
    return signup.api_key as string;
  }
  const balance = async (key: string) => (await (await env.fetch(`${BASE_URL}/v1/credits/balance`, { headers: { authorization: `Bearer ${key}` } })).json()).balance_gbp as number;

  /** The demo routes mounted with this key, buying through the test gateway like the real wiring does. */
  function demoApp(key: string, cfg: { budget?: number; cacheSeconds?: number } = {}) {
    const d = { ...env.deps, cfg: { ...env.deps.cfg, DEMO_CREDITS_KEY: key, DEMO_DAILY_BUDGET_GBP: cfg.budget ?? 2, DEMO_CACHE_SECONDS: cfg.cacheSeconds ?? 600 } };
    const app = new Hono<AppEnv>().route("/", demoRoutes(d, (req) => {
      gatewayCalls.push(new URL(req.url).pathname);
      return env.app.fetch(req);
    }));
    return (path: string, ip = "198.51.100.1") => app.request(path, { headers: { "x-real-ip": ip, accept: "application/json" } });
  }
  const plan = async (get: ReturnType<typeof demoApp>, q = "") => {
    const res = await get(`/demo/twincat/plan${q}`);
    return { status: res.status, body: await res.json() };
  };

  it("buys 24 h of the regional forecast and the latest price through the credits rail, and plans on it", async () => {
    const key = await houseKey(5);
    const { status, body } = await plan(demoApp(key));
    expect(status).toBe(200);
    expect(body.region).toBe("london");
    expect(body.slots).toHaveLength(48);
    body.slots.forEach((s: { from: string; gco2: number }, i: number) => expect(s.gco2).toBe(value(CUR + i * P, LONDON)));
    expect(body.purchase.source).toBe("bought");
    expect(body.purchase.calls.map((c: { status: number }) => c.status)).toEqual([200, 200]);
    expect(body.purchase.calls[0].path).toMatch(/^\/v1\/trading\/regional_carbon_intensity\/london\/history\?from=2026-11-17T12:00:00Z&to=2026-11-18T12:00:00Z$/);
    expect(body.purchase.calls.map((c: { chargedGbp: number }) => c.chargedGbp)).toEqual([0.042, 0.01]);
    expect(body.purchase.calls[1].balanceGbp).toBeCloseTo(5 - REFRESH_GBP, 6);
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6); // a real sale on the house account
    expect(body.budget.spentTodayGbp).toBeCloseTo(REFRESH_GBP, 6);
    // The fixture rises every slot, so the cleanest 2 h window is now.
    expect(body.plan).toMatchObject({ start: 0, runNow: true, reason: "carbon_window", startAt: "2026-11-17T12:10:00Z", endAt: "2026-11-17T14:10:00Z" });
    expect(body.deadline).toBe("2026-11-18T00:10:00Z");
    expect(body.latestStart).toBe("2026-11-17T22:10:00Z");
  });

  it("after each query, shows the signed receipt for every call it bought, and where it stands on chain", async () => {
    const key = await houseKey(5);
    const rstore = new MemoryReceiptStore();
    const issuer = new ReceiptIssuer(rstore, privateKeyToAccount(RECEIPT_TEST_KEY), { chainId: 84532, sellerAgentId: 42n, flushMs: 1_000, flushAt: 500, maxQueued: 1_000 }, createLogger("silent"), env.deps.metrics);
    env.deps.receipts = { issuer, anchorContract: "0x00000000000000000000000000000000000000a1", agentWallet: { status: "match" } };
    env.deps.sellerIdentity = { agentRegistry: "eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "42" };
    const get = demoApp(key);
    const { body } = await plan(get);
    expect(body.purchase.calls.map((c: { receipt: { id: string } | null }) => c.receipt?.id)).toEqual([expect.stringMatching(/^rcpt_/), expect.stringMatching(/^rcpt_/)]);
    expect(body.receipts).toMatchObject({ enabled: true, signer: issuer.signer, sellerAgentId: "42", signerIsAgentWallet: true, intervalMinutes: 60 });
    expect(body.receipts.calls.map((c: { status: string; path: string }) => [c.status, c.path.split("?")[0]])).toEqual([
      ["queued", "/v1/trading/regional_carbon_intensity/london/history"],
      ["queued", "/v1/trading/system_prices/latest"],
    ]);
    // A replan on cached data shows the same receipts (no new purchase, no new receipt).
    const again = await plan(get, "?run_hours=1");
    expect(again.body.receipts.calls.map((c: { id: string }) => c.id)).toEqual(body.receipts.calls.map((c: { id: string }) => c.id));
    await issuer.flush();
    expect(rstore.rows.size).toBe(2);
  });

  it("without receipts the plan says so and the page hides the card", async () => {
    const { body } = await plan(demoApp(await houseKey(5)));
    expect(body.receipts).toEqual({ enabled: false });
    expect(body.purchase.calls.every((c: { receipt: unknown }) => c.receipt === null)).toBe(true);
  });

  it("an evening dip moves the start onto the dip, and the controller switches the load there", async () => {
    const key = await houseKey(5);
    for (let i = 6; i < 10; i++) store.append("neso.regional_carbon_intensity", "london", CUR + i * P, 50, T0 - 60_000);
    await caches.get("regional_carbon_intensity")!.refresh();
    const { body } = await plan(demoApp(key));
    expect(body.plan).toMatchObject({ start: 6, reason: "carbon_window", windowAvg: 50, startAt: "2026-11-17T15:00:00Z", endAt: "2026-11-17T17:00:00Z" });
    expect(body.plan.savingPct).toBeGreaterThan(0);
    const ev = body.controller.events as Array<{ at: string; state: string; load: boolean }>;
    expect(ev[0]).toMatchObject({ at: "2026-11-17T12:10:00Z", state: "fetch", load: false });
    expect(ev.find((e) => e.state === "run")).toMatchObject({ at: "2026-11-17T15:00:00Z", load: true });
    expect(ev.at(-1)).toMatchObject({ at: "2026-11-17T17:00:00Z", state: "idle", load: false });
    // Waits 12:11 → 15:00 with a replan every 2 h: refreshes at 12:10 and 14:12.
    expect(body.controller.refreshes).toBe(2);
    expect(body.controller.costGbp).toBeCloseTo(2 * REFRESH_GBP, 6);
  });

  it("the replay's kilograms add up to the plan's own averages, and its timeline follows the controller", async () => {
    const key = await houseKey(5);
    for (let i = 6; i < 10; i++) store.append("neso.regional_carbon_intensity", "london", CUR + i * P, 50, T0 - 60_000);
    await caches.get("regional_carbon_intensity")!.refresh();
    const { body: v } = await plan(demoApp(key));
    const core = new Function(`${PLAYBACK_CORE}; return { kgSoFar, stateAt, playSpan, kg, kgDiff };`)() as {
      kg: (v: number) => string;
      kgDiff: (a: number, b: number) => string;
      kgSoFar: (slots: unknown[], s0: number, n: number, startMs: number, tMs: number, kw: number) => number;
      stateAt: (events: unknown[], tMs: number) => { state: string } | null;
      playSpan: (v: unknown) => [number, number];
    };
    const [a, b] = core.playSpan(v);
    const startMs = Date.parse(v.plan.startAt), endMs = Date.parse(v.plan.endAt), nowMs = Date.parse(v.now);
    expect(a).toBe(nowMs);
    expect(b).toBeGreaterThan(endMs); // the replay ends after the job, so "done" is shown
    // 100 kW for 2 h (4 slots): window average × 100 × 2 / 1000 kg, the same numbers as savingPct.
    expect(core.kgSoFar(v.slots, v.plan.start, 4, startMs, b, 100)).toBeCloseTo((v.plan.windowAvg * 100 * 2) / 1000, 9);
    expect(core.kgSoFar(v.slots, 0, 4, nowMs, b, 100)).toBeCloseTo((v.plan.runNowAvg * 100 * 2) / 1000, 9);
    expect(core.kgSoFar(v.slots, v.plan.start, 4, startMs, startMs, 100)).toBe(0); // nothing before the start
    expect(core.kgSoFar(v.slots, v.plan.start, 4, startMs, startMs + 30 * 60_000, 100)).toBeCloseTo((50 * 100 * 0.5) / 1000, 9); // one half hour at 50 g
    expect(core.stateAt(v.controller.events, nowMs)?.state).toBe("fetch");
    expect(core.stateAt(v.controller.events, startMs - 60_000)?.state).toBe("wait");
    expect(core.stateAt(v.controller.events, startMs)?.state).toBe("run");
    expect(core.stateAt(v.controller.events, b)?.state).toBe("idle");
    expect(core.stateAt(v.controller.events, nowMs - 1)).toBeNull();
    // The saving is the difference of the shown figures: 50.4 vs 31.9 reads "50 kg", "32 kg", saved "18 kg" (not 19).
    expect([core.kg(50.4), core.kg(31.9), core.kgDiff(50.4, 31.9)]).toEqual(["50 kg", "32 kg", "18 kg"]);
    expect([core.kg(4.26), core.kgDiff(4.26, 1.04)]).toEqual(["4.3 kg", "3.3 kg"]);
  });

  it("matches the example's planner on the same slots (one implementation, not a copy)", async () => {
    const key = await houseKey(5);
    for (let i = 20; i < 24; i++) store.append("neso.regional_carbon_intensity", "london", CUR + i * P, 40, T0 - 60_000);
    await caches.get("regional_carbon_intensity")!.refresh();
    const { body } = await plan(demoApp(key), "?run_hours=1.5&deadline_hours=11&price_cap=0");
    const slots = body.slots.map((s: { gco2: number | null }) => ({ gco2: s.gco2 ?? 0, valid: s.gco2 !== null }));
    // Deadline 11 h from 12:10 is 23:10: 22 whole slots from 12:00.
    const expected = planWindow({ slots, runSlots: 3, deadlineSlots: 22, priceValid: body.price.valid, priceGbpMwh: body.price.gbpMwh ?? 0, priceCapGbpMwh: 0 });
    expect(body.plan).toMatchObject({ start: expected.start, windowAvg: expected.windowAvg, reason: expected.reason });
    expect(body.plan.start).toBe(19); // 21:30 → 23:00 fits; 22:00 → 23:30 would miss the deadline
  });

  it("reuses a bought forecast: changing the job replans for free, and concurrent views share one purchase", async () => {
    const key = await houseKey(5);
    const get = demoApp(key);
    const all = await Promise.all([plan(get), plan(get), plan(get, "?run_hours=4&deadline_hours=20")]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6);
    await advanceTo(T0 + 5 * 60_000);
    const again = await plan(get, "?run_hours=0.5&deadline_hours=1");
    expect(again.body.purchase).toMatchObject({ source: "cache", ageSeconds: 300, boughtAt: "2026-11-17T12:10:00Z" });
    expect(again.body.plan.reason).toBe("carbon_window");
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6);
    // Another region is another purchase.
    const ns = await plan(get, "?region=north_scotland");
    expect(ns.body.purchase.source).toBe("bought");
    expect(await balance(key)).toBeCloseTo(5 - 2 * REFRESH_GBP, 6);
  });

  it("buys again when the cache expires or the half-hour turns, never before", async () => {
    const key = await houseKey(5);
    const get = demoApp(key, { cacheSeconds: 600 });
    await plan(get);
    await advanceTo(T0 + 9 * 60_000); // 12:19, 9 min old, same slot
    expect((await plan(get)).body.purchase.source).toBe("cache");
    await advanceTo(T0 + 11 * 60_000); // 12:21, 11 min old
    const r11 = await plan(get);
    expect(r11.body.purchase.source).toBe("bought");
    await advanceTo(T0 + 20 * 60_000); // 12:30: 9 min old but a new slot
    const turned = await plan(get);
    expect(turned.body.purchase.source).toBe("bought");
    expect(turned.body.slotStart).toBe("2026-11-17T12:30:00Z");
    expect(await balance(key)).toBeCloseTo(5 - 3 * REFRESH_GBP, 6);
  });

  it("stops buying at the daily budget: shows the last bought data, or says why when there is none", async () => {
    const key = await houseKey(5);
    const get = demoApp(key, { budget: 0.06 }); // one refresh
    expect((await plan(get)).body.purchase.source).toBe("bought");
    await advanceTo(T0 + 11 * 60_000);
    const over = await plan(get);
    expect(over.status).toBe(200);
    expect(over.body.purchase).toMatchObject({ source: "budget", ageSeconds: 660 });
    expect(over.body.slots[0].from).toBe("2026-11-17T12:00:00Z");
    const none = await plan(get, "?region=south_wales");
    expect(none).toMatchObject({ status: 503, body: { error: "budget_spent" } });
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6);
    // A new UTC day resets it.
    await advanceTo(Date.parse("2026-11-18T00:05:00Z"));
    const next = await plan(get, "?region=south_wales");
    expect(next.body.purchase).toMatchObject({ source: "bought" });
    expect(next.body.budget.spentTodayGbp).toBeCloseTo(REFRESH_GBP, 6);
    expect(await balance(key)).toBeCloseTo(5 - 2 * REFRESH_GBP, 6);
  });

  it("a burst across every region at once can't overshoot the budget: in-flight refreshes are reserved", async () => {
    const key = await houseKey(5);
    const get = demoApp(key, { budget: 0.2 }); // room for 3 refreshes (0.156), not 4 (0.208)
    const REGIONS14 = ["north_scotland", "south_scotland", "north_west_england", "north_east_england", "yorkshire", "north_wales_merseyside", "south_wales", "west_midlands", "east_midlands", "east_england", "south_west_england", "south_england", "london", "south_east_england"];
    const all = await Promise.all(REGIONS14.map((r, i) => plan(get, `?region=${r}`).then((x) => ({ ...x, ip: i }))));
    expect(all.filter((r) => r.status === 200)).toHaveLength(3);
    expect(all.filter((r) => r.status === 503).every((r) => r.body.error === "budget_spent")).toBe(true);
    expect(await balance(key)).toBeCloseTo(5 - 3 * REFRESH_GBP, 6);
    expect(5 - (await balance(key))).toBeLessThanOrEqual(0.2 + REFRESH_GBP);
  });

  it("after a refused refresh, a region is not tried again for a minute (each try writes to the ledger)", async () => {
    const key = await houseKey(5);
    const get = demoApp(key);
    await advanceTo(T0 + 25 * 60_000, { ingestRuns: false }); // stale: the feed refuses
    expect((await plan(get, "?region=yorkshire")).body.error).toBe("data_unavailable");
    expect((await plan(get, "?region=yorkshire")).body.error).toBe("data_unavailable");
    expect(gatewayCalls).toHaveLength(1);
    await advanceTo(T0 + 26 * 60_000 + 1_000, { ingestRuns: false });
    await plan(get, "?region=yorkshire");
    expect(gatewayCalls).toHaveLength(2);
    // Recovered: buys normally, and the failure is forgotten.
    await advanceTo(T0 + 27 * 60_000 + 2_000);
    expect((await plan(get, "?region=yorkshire")).body.purchase.source).toBe("bought");
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6);
  });

  it("a house key the gateway rejects says so (retrying will not help)", async () => {
    const r = await plan(demoApp("mk_test_notarealkey"));
    expect(r).toMatchObject({ status: 503, body: { error: "house_key_rejected" } });
    expect(r.body.message).toMatch(/HTTP 401.*DEMO_CREDITS_KEY/);
  });

  it("a house account with no credits says so and is charged nothing", async () => {
    const key = await houseKey(0);
    const r = await plan(demoApp(key));
    expect(r).toMatchObject({ status: 503, body: { error: "house_out_of_credits" } });
    expect(await balance(key)).toBe(0);
  });

  it("a stale feed falls back to the last bought data; with none, it refuses without a charge", async () => {
    const key = await houseKey(5);
    const get = demoApp(key);
    await plan(get);
    await advanceTo(T0 + 25 * 60_000, { ingestRuns: false }); // ingest last ran 26 min ago: the feed refuses (503, uncharged)
    const stale = await plan(get, "?deadline_hours=12");
    // 12:35 is a new slot, so it tried to buy, failed, and showed the 12:10 purchase.
    expect(stale.status).toBe(200);
    expect(stale.body.purchase).toMatchObject({ source: "fallback", boughtAt: "2026-11-17T12:10:00Z" });
    expect(stale.body.purchase.error).toMatch(/stale/);
    expect(stale.body.slotStart).toBe("2026-11-17T12:30:00Z");
    expect(stale.body.slots).toHaveLength(47);
    const other = await plan(get, "?region=yorkshire");
    expect(other).toMatchObject({ status: 503, body: { error: "data_unavailable" } });
    expect(await balance(key)).toBeCloseTo(5 - REFRESH_GBP, 6);
  });

  it("refuses bad jobs before buying anything", async () => {
    const key = await houseKey(5);
    const get = demoApp(key);
    for (const q of ["?region=mars", "?run_hours=0.25", "?run_hours=9", "?deadline_hours=25", "?run_hours=4&deadline_hours=3", "?price_cap=-1", "?run_hours=abc"]) {
      expect((await plan(get, q)).status, q).toBe(400);
    }
    expect(await balance(key)).toBe(5);
  });

  it("rate limits one client IP without blocking others", async () => {
    const key = await houseKey(5);
    const get = demoApp(key);
    for (let i = 0; i < 60; i++) expect((await get("/demo/twincat/plan?region=mars", "203.0.113.9")).status).toBe(400);
    expect((await get("/demo/twincat/plan", "203.0.113.9")).status).toBe(429);
    expect((await get("/demo/twincat/plan", "203.0.113.10")).status).toBe(200);
  });

  it("serves the page with a hash-pinned script that parses", async () => {
    const key = await houseKey(5);
    const res = await demoApp(key)("/demo/twincat");
    expect(res.status).toBe(200);
    const html = await res.text();
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(DEMO_JS).digest("base64")}'`);
    expect(csp).toContain("connect-src 'self'");
    expect(html).toContain(`<script>${DEMO_JS}</script>`);
    expect(html).toContain('<option value="north_scotland">North Scotland</option>');
    expect(() => new Function(DEMO_JS)).not.toThrow();
    // Plain-English verdict first, the replay next, engineering detail folded away.
    const at = (needle: string) => html.indexOf(needle);
    expect(at('id="verdict"')).toBeGreaterThan(0);
    expect(at('id="verdict"')).toBeLessThan(at('id="replay"'));
    expect(at('id="replay"')).toBeLessThan(at('<details class="card eng">'));
    expect(at('<details class="card eng">')).toBeLessThan(at('id="calls"'));
    expect(html).toContain('<button class="btn tonal" id="play" type="button">Play tonight</button>');
    expect(html).toContain('<input id="power" type="number"');
    // The receipt card sits right under the verdict: it is the first thing after the answer.
    expect(at('id="verdict"')).toBeLessThan(at('id="receipt-card"'));
    expect(at('id="receipt-card"')).toBeLessThan(at('id="replay"'));
    expect(html).toContain('<section class="card receipt" id="receipt-card" aria-labelledby="rc-h" hidden>');
    // The sales copy names no price: the lede says what the controller does, not what it costs.
    const lede = /<p class="lede">(.*?)<\/p>/s.exec(html)![1]!;
    expect(lede).toContain("buys the carbon forecast from our API, picks the cleanest hours");
    expect(lede).not.toMatch(/\d\s*p\b|GBP|£/);
  });
});

describe("TwinCAT demo wiring", () => {
  it("is off without DEMO_CREDITS_KEY: both paths 404", async () => {
    const env = await createTestEnv();
    expect((await env.fetch(`${BASE_URL}/demo/twincat`)).status).toBe(404);
    expect((await env.fetch(`${BASE_URL}/demo/twincat/plan`)).status).toBe(404);
    for (const page of ["/", "/catalog"]) expect(await (await env.fetch(`${BASE_URL}${page}`, { headers: { accept: "text/html" } })).text()).not.toContain('href="/demo/twincat"');
  });

  it("with a key, the main nav links the demo on the home page and every docs page, current on its own", async () => {
    const env = await createTestEnv({ DEMO_CREDITS_KEY: "mk_test_notarealkey", TRADING_ENABLED: "true", DATABASE_URL: "postgres://unused/test" });
    const nav = async (page: string) => /<nav aria-label="Main" class="nav-desk">(.*?)<\/nav>/s.exec(await (await env.fetch(`${BASE_URL}${page}`, { headers: { accept: "text/html" } })).text())![1];
    expect(await nav("/")).toContain('<a href="/demo/twincat">Live demo</a>');
    expect(await nav("/catalog")).toContain('<a href="/demo/twincat">Live demo</a>');
    expect(await nav("/demo/twincat")).toContain('<a href="/demo/twincat" aria-current="page">Live demo</a>');
  });

  it("with a key, createApp mounts it and buys through itself (no trading product here, so the buy is refused)", async () => {
    const env = await createTestEnv({ DEMO_CREDITS_KEY: "mk_test_notarealkey", TRADING_ENABLED: "true", DATABASE_URL: "postgres://unused/test" });
    expect((await env.fetch(`${BASE_URL}/demo/twincat`)).status).toBe(200);
    const res = await env.fetch(`${BASE_URL}/demo/twincat/plan`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "data_unavailable" });
  });

  it("config: the key must look like a credits key and needs the trading feed; empty means off", () => {
    const base = { NODE_ENV: "test", PUBLIC_BASE_URL: BASE_URL, PAY_TO, FACILITATOR: "url", FACILITATOR_URL: "http://f.test", DATABASE_URL: "postgres://x/y" };
    expect(() => loadConfig({ ...base, DEMO_CREDITS_KEY: "mk_test_abc" })).toThrow(/TRADING_ENABLED/);
    expect(() => loadConfig({ ...base, TRADING_ENABLED: "true", DEMO_CREDITS_KEY: "sk_live_abc" })).toThrow(/credits API key/);
    expect(loadConfig({ ...base, DEMO_CREDITS_KEY: "" }).DEMO_CREDITS_KEY).toBeUndefined();
    expect(loadConfig({ ...base, TRADING_ENABLED: "true", DEMO_CREDITS_KEY: "mk_test_abc" })).toMatchObject({ DEMO_CACHE_SECONDS: 600, DEMO_DAILY_BUDGET_GBP: 2 });
  });
});

describe("simulateController", () => {
  const t0 = Date.parse("2026-12-01T21:10:00Z") / 1000;
  const flat = (n: number, v = 100) => ({ slotStartUnix: t0 - 600, slots: Array.from({ length: n }, () => ({ gco2: v, valid: true })), priceValid: false, priceGbpMwh: 0, chargedCalls: 2 });

  it("no slack: starts at once and buys nothing", () => {
    const r = simulateController(flat(48), { runSlots: 4, deadlineSlots: 4, priceCapGbpMwh: 0 }, t0);
    expect(r.events.map((e) => e.state)).toEqual(["run", "idle"]);
    expect(r.events[0]).toMatchObject({ at: "2026-12-01T21:10:00Z", load: true });
    expect(r.events[1]!.at).toBe("2026-12-01T23:10:00Z");
    expect(r).toMatchObject({ refreshes: 0, costGbp: 0 });
  });

  it("no forecast at all: the failsafe still runs the job before the deadline", () => {
    const empty = { ...flat(48), slots: Array.from({ length: 48 }, () => ({ gco2: 0, valid: false })) };
    const r = simulateController(empty, { runSlots: 2, deadlineSlots: 8, priceCapGbpMwh: 0 }, t0);
    const run = r.events.find((e) => e.state === "run")!;
    expect(run.note).toMatch(/no forecast, failsafe start/);
    expect(Date.parse(r.events.at(-1)!.at) / 1000).toBeLessThanOrEqual(t0 + 8 * 1800);
  });

  it("shiftTo ages cached data into the current slot", () => {
    const s = shiftTo(flat(48), t0 + 3600);
    expect(s.slotStartUnix).toBe(t0 - 600 + 3600);
    expect(s.slots).toHaveLength(46);
    expect(shiftTo(flat(48), t0 - 7200).slots).toHaveLength(48); // a clock behind the data never shifts back
  });
});

describe("TwincatDemo with a gateway call that hangs", () => {
  it("times out instead of wedging the region, and books the charge if the call answers late", async () => {
    let release: (r: Response) => void = () => {};
    let hang = true;
    const fetchImpl = (req: Request) => {
      if (hang && new URL(req.url).pathname.includes("/history")) return new Promise<Response>((r) => (release = r));
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json", "X-Credits-Charged-Gbp-Micros": "42000" } });
    };
    const demo = new TwincatDemo(fetchImpl, { apiKey: "mk_test_x", cacheSeconds: 600, dailyBudgetGbp: 2, retrySeconds: 0, timeoutMs: 30 });
    const err = await demo.data("london").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DemoUnavailable);
    expect((err as DemoUnavailable).message).toMatch(/timed out/);
    expect(demo.spentToday()).toBe(0);
    // The abandoned call answers, billed: the spend is booked even though nobody waited for it.
    release(new Response("{}", { status: 200, headers: { "X-Credits-Charged-Gbp-Micros": "42000" } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(demo.spentToday()).toBeCloseTo(0.042, 6);
    // Not wedged: the next request buys.
    hang = false;
    expect((await demo.data("london")).source).toBe("bought");
    expect(demo.spentToday()).toBeCloseTo(0.042 + 0.084, 6);
  });
});
