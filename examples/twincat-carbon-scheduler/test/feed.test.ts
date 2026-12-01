import { describe, expect, it } from "vitest";
import { FeedError, fetchPlanInputs, historyPath, PRICE_PATH, priceFromLatest, slotsFromHistory, statusMessage } from "../src/feed";

const S = Date.parse("2026-12-01T21:00:00Z") / 1000;
const at = (i: number) => new Date((S + i * 1800) * 1000).toISOString();

describe("slotsFromHistory", () => {
  it("places each ok period in its half-hour and drops everything else", () => {
    const slots = slotsFromHistory(
      {
        data: [
          { from: at(-1), value: 1, quality: "ok" }, // before the horizon
          { from: at(0), value: 100, quality: "ok" },
          { from: at(1), value: null, quality: "missing" },
          { from: at(2), value: 999, quality: "rejected" },
          { from: new Date((S + 3 * 1800 + 60) * 1000).toISOString(), value: 5, quality: "ok" }, // off the boundary
          { from: "garbage", value: 5, quality: "ok" },
          { from: at(4), value: "12", quality: "ok" }, // not a number
          { from: at(5), value: 80, quality: "ok" },
          { from: at(6), value: 70, quality: "ok" }, // beyond a 6-slot horizon
        ],
      },
      S,
      6,
    );
    expect(slots).toEqual([
      { gco2: 100, valid: true },
      { gco2: 0, valid: false },
      { gco2: 0, valid: false },
      { gco2: 0, valid: false },
      { gco2: 0, valid: false },
      { gco2: 80, valid: true },
    ]);
  });

  it("tolerates a body with no data and caps the horizon at MAX_SLOTS", () => {
    expect(slotsFromHistory({}, S, 3)).toHaveLength(3);
    expect(slotsFromHistory({ data: [] }, S, 500)).toHaveLength(96);
  });
});

describe("priceFromLatest", () => {
  const body = (from: string, quality = "ok", value: unknown = -12.5) => ({ data: [{ series: "sbp", from, value: 300, quality: "ok" }, { series: "ssp", from, value, quality }] });
  it("takes the SSP when ok and recent", () => expect(priceFromLatest(body(at(-1)), S)).toEqual({ valid: true, gbpMwh: -12.5 }));
  it("accepts a price exactly an hour old and refuses an older one", () => {
    expect(priceFromLatest(body(at(-2)), S).valid).toBe(true);
    expect(priceFromLatest(body(new Date((S - 3601) * 1000).toISOString()), S).valid).toBe(false);
  });
  it("refuses missing, non-ok or non-numeric prices", () => {
    expect(priceFromLatest({ data: [] }, S).valid).toBe(false);
    expect(priceFromLatest(body(at(0), "missing", null), S).valid).toBe(false);
    expect(priceFromLatest(body(at(0), "ok", "1"), S).valid).toBe(false);
  });
});

describe("fetchPlanInputs", () => {
  const now = S + 600;
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fake = (routes: Record<string, () => Response | Promise<Response>>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const path = url.replace("https://gw.test", "");
      const r = routes[path.startsWith("/v1/trading/regional") ? "carbon" : path];
      if (!r) throw new Error(`unexpected ${url}`);
      return r();
    }) as typeof fetch;
  const cfg = { baseUrl: "https://gw.test/", apiKey: "mk_test_abc", region: "london", horizonSlots: 4 };
  const carbon = () => Response.json({ data: [0, 1, 2, 3].map((i) => ({ from: at(i), value: 100 + i, quality: "ok" })) });
  const price = () => Response.json({ data: [{ series: "ssp", from: at(0), value: 42, quality: "ok" }] });

  it("asks for the horizon from the current half-hour with the credits key, then the latest price", async () => {
    calls.length = 0;
    const r = await fetchPlanInputs(cfg, now, fake({ carbon, [PRICE_PATH]: price }));
    expect(calls.map((c) => c.url)).toEqual([
      "https://gw.test/v1/trading/regional_carbon_intensity/london/history?from=2026-12-01T21:00:00Z&to=2026-12-01T23:00:00Z",
      "https://gw.test/v1/trading/system_prices/latest",
    ]);
    expect(calls.every((c) => c.auth === "Bearer mk_test_abc")).toBe(true);
    expect(r).toEqual({ slotStartUnix: S, slots: [100, 101, 102, 103].map((g) => ({ gco2: g, valid: true })), priceValid: true, priceGbpMwh: 42, chargedCalls: 2 });
    expect(historyPath("london", S, 4)).toBe(calls[0]!.url.replace("https://gw.test", ""));
  });

  it.each([400, 401, 402, 404, 503])("a %i on the carbon call fails the refresh with the operator message", async (status) => {
    await expect(fetchPlanInputs(cfg, now, fake({ carbon: () => new Response("{}", { status }) }))).rejects.toMatchObject({ status, message: statusMessage(status) });
  });

  it("a failed price call still completes the refresh on carbon alone, counting only billed calls", async () => {
    const down = await fetchPlanInputs(cfg, now, fake({ carbon, [PRICE_PATH]: () => new Response("{}", { status: 503 }) }));
    expect(down).toMatchObject({ priceValid: false, chargedCalls: 1 });
    const offline = await fetchPlanInputs(cfg, now, fake({ carbon, [PRICE_PATH]: () => Promise.reject(new Error("ECONNRESET")) }));
    expect(offline).toMatchObject({ priceValid: false, chargedCalls: 1 });
  });

  it("a 200 carbon body that is not JSON fails the refresh but reports the billed call", async () => {
    const err = await fetchPlanInputs(cfg, now, fake({ carbon: () => new Response("<html>", { status: 200 }) })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeedError);
    expect(err).toMatchObject({ status: 200, message: "carbon response is not JSON", chargedCalls: 1 });
  });

  it("a 200 price body that is not JSON leaves the price invalid and keeps the refresh", async () => {
    const r = await fetchPlanInputs(cfg, now, fake({ carbon, [PRICE_PATH]: () => new Response("oops", { status: 200 }) }));
    expect(r).toMatchObject({ priceValid: false, chargedCalls: 2 });
  });

  it("times each request out, like tTimeout on the PLC: a hung carbon call fails unbilled, a hung price call is skipped", async () => {
    const hang = (_: unknown, init?: RequestInit) =>
      new Promise<Response>((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal!.reason)));
    const hangingCarbon = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("regional") ? hang(input, init) : price())) as typeof fetch;
    await expect(fetchPlanInputs(cfg, now, hangingCarbon, 30)).rejects.toMatchObject({ status: 0, message: "carbon request timed out", chargedCalls: 0 });
    const hangingPrice = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("regional") ? carbon() : hang(input, init))) as typeof fetch;
    expect(await fetchPlanInputs(cfg, now, hangingPrice, 30)).toMatchObject({ priceValid: false, chargedCalls: 1 });
  });

  it("refuses a horizon outside 1..MAX_SLOTS before calling anything", async () => {
    calls.length = 0;
    await expect(fetchPlanInputs({ ...cfg, horizonSlots: 0 }, now, fake({}))).rejects.toBeInstanceOf(FeedError);
    await expect(fetchPlanInputs({ ...cfg, horizonSlots: 97 }, now, fake({}))).rejects.toBeInstanceOf(FeedError);
    expect(calls).toHaveLength(0);
  });
});
