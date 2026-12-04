import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config";
import { failurePolicy } from "../../src/payments/exposure";
import { bearerAuth, createFacilitatorClients } from "../../src/payments/facilitator-clients";

const PAY_TO = "0x00000000000000000000000000000000000000aa";
const TOKEN = "f".repeat(32);
const base = { PAY_TO, LOG_LEVEL: "silent" };
const prod = { ...base, NODE_ENV: "production", DATABASE_URL: "postgres://x", ADMIN_TOKEN: "a".repeat(32), BASE_RPC_URL: "https://sepolia.base.org" };

describe("self-hosted facilitator config", () => {
  it("FACILITATOR=url requires a token in production", () => {
    expect(() => loadConfig({ ...prod, FACILITATOR: "url", FACILITATOR_URL: "http://f:8090" })).toThrow(/FACILITATOR_AUTH_TOKEN/);
    expect(() => loadConfig({ ...prod, FACILITATOR: "url", FACILITATOR_URL: "http://f:8090", FACILITATOR_AUTH_TOKEN: TOKEN })).not.toThrow();
  });

  it("a fallback facilitator requires a token in production", () => {
    const cdp = { FACILITATOR: "cdp", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "secret", X402_NETWORK: "eip155:84532" };
    expect(() => loadConfig({ ...prod, ...cdp, FALLBACK_FACILITATOR_URL: "http://f:8090" })).toThrow(/FALLBACK_FACILITATOR_AUTH_TOKEN/);
    expect(() => loadConfig({ ...prod, ...cdp, FALLBACK_FACILITATOR_URL: "http://f:8090", FALLBACK_FACILITATOR_AUTH_TOKEN: TOKEN })).not.toThrow();
  });

  it("tokens are optional outside production", () => {
    expect(() => loadConfig({ ...base, FACILITATOR: "url", FACILITATOR_URL: "http://f:8090", FALLBACK_FACILITATOR_URL: "http://g:8090" })).not.toThrow();
  });

  it("rejects a short token", () => {
    expect(() => loadConfig({ ...base, FACILITATOR: "url", FACILITATOR_URL: "http://f:8090", FACILITATOR_AUTH_TOKEN: "short" })).toThrow(/FACILITATOR_AUTH_TOKEN/);
  });
});

describe("served-early failure policy", () => {
  it("defaults to a 24 h hold and a 30 day demotion", () => {
    expect(failurePolicy(loadConfig(base))).toEqual({ holdMs: 86_400_000, demoteMs: 30 * 86_400_000 });
  });

  it("refuses a zero or negative window, and a demotion shorter than the hold", () => {
    expect(() => loadConfig({ ...base, EXPOSURE_FAILED_HOLD_HOURS: "0" })).toThrow(/EXPOSURE_FAILED_HOLD_HOURS/);
    expect(() => loadConfig({ ...base, ASYNC_DEMOTE_AFTER_FAILURE_DAYS: "-1" })).toThrow(/ASYNC_DEMOTE_AFTER_FAILURE_DAYS/);
    expect(() => loadConfig({ ...base, EXPOSURE_FAILED_HOLD_HOURS: "48", ASYNC_DEMOTE_AFTER_FAILURE_DAYS: "1" })).toThrow(/at least EXPOSURE_FAILED_HOLD_HOURS/);
    expect(failurePolicy(loadConfig({ ...base, EXPOSURE_FAILED_HOLD_HOURS: "48", ASYNC_DEMOTE_AFTER_FAILURE_DAYS: "2" }))).toEqual({ holdMs: 172_800_000, demoteMs: 172_800_000 });
  });
});

describe("FX provider", () => {
  it("fixed FX is refused in production (crypto must be valued at spot)", () => {
    const cdp = { FACILITATOR: "cdp", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "secret" };
    expect(() => loadConfig({ ...prod, ...cdp, FX_PROVIDER: "fixed" })).toThrow(/FX_PROVIDER/);
    expect(loadConfig({ ...prod, ...cdp }).FX_PROVIDER).toBe("coinbase");
    expect(loadConfig({ ...base, FX_PROVIDER: "fixed" }).FX_PROVIDER).toBe("fixed");
  });
});

describe("facilitator clients", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("bearerAuth is keyed by facilitator path (the shape HTTPFacilitatorClient requires)", async () => {
    const h = await bearerAuth(TOKEN)();
    for (const p of ["verify", "settle", "supported"] as const) expect(h[p]).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it("sends the token to the primary and fallback self-hosted facilitators", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ kinds: [], extensions: [], signers: {} }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const cfg = loadConfig({
      ...base,
      FACILITATOR: "url",
      FACILITATOR_URL: "http://primary:8090",
      FACILITATOR_AUTH_TOKEN: TOKEN,
      FALLBACK_FACILITATOR_URL: "http://fallback:8090/",
      FALLBACK_FACILITATOR_AUTH_TOKEN: "g".repeat(32),
    });
    const { primary, fallback } = createFacilitatorClients(cfg);
    await primary.getSupported();
    await fallback!.getSupported();
    expect(seen).toEqual([
      { url: "http://primary:8090/supported", auth: `Bearer ${TOKEN}` },
      { url: "http://fallback:8090/supported", auth: `Bearer ${"g".repeat(32)}` },
    ]);
  });

  it("sends no Authorization header to x402.org, and no fallback unless configured", async () => {
    const seen: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("authorization"));
      return new Response(JSON.stringify({ kinds: [], extensions: [], signers: {} }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const { primary, fallback } = createFacilitatorClients(loadConfig({ ...base, FACILITATOR_AUTH_TOKEN: TOKEN }));
    await primary.getSupported();
    expect(seen).toEqual([null]);
    expect(fallback).toBeUndefined();
  });
});

describe("on-chain settlement check", () => {
  it("is required in production: without it a settle that timed out but mined is written off as not charged (I14)", () => {
    const { BASE_RPC_URL: _, ...noRpc } = prod;
    expect(() => loadConfig({ ...noRpc, FACILITATOR: "x402org" })).toThrow(/BASE_RPC_URL/);
    expect(() => loadConfig({ ...prod, FACILITATOR: "x402org" })).not.toThrow();
  });
});

describe("product alert config", () => {
  it("treats an empty ALERT_WEBHOOK_URL as unset, refuses a malformed one, defaults the threshold to 5 min", () => {
    expect(loadConfig({ ...base, ALERT_WEBHOOK_URL: "" }).ALERT_WEBHOOK_URL).toBeUndefined();
    expect(() => loadConfig({ ...base, ALERT_WEBHOOK_URL: "not a url" })).toThrow(/ALERT_WEBHOOK_URL/);
    expect(loadConfig({ ...base, ALERT_WEBHOOK_URL: "https://hooks.slack.test/x" }).ALERT_WEBHOOK_URL).toBe("https://hooks.slack.test/x");
    expect(loadConfig(base).PRODUCT_ALERT_AFTER_MS).toBe(300_000);
    expect(() => loadConfig({ ...base, PRODUCT_ALERT_AFTER_MS: "0" })).toThrow(/PRODUCT_ALERT_AFTER_MS/);
    expect(loadConfig({ ...base, PRODUCT_ALERT_AFTER_MS: "" }).PRODUCT_ALERT_AFTER_MS).toBe(300_000);
  });
});


describe("trading feed config", () => {
  it("is off by default and needs the version store (DATABASE_URL) when on", () => {
    expect(loadConfig(base).TRADING_ENABLED).toBe(false);
    expect(() => loadConfig({ ...base, TRADING_ENABLED: "true" })).toThrow(/TRADING_ENABLED/);
    expect(loadConfig({ ...base, TRADING_ENABLED: "true", DATABASE_URL: "postgres://x" }).TRADING_ENABLED).toBe(true);
  });
});

describe("site intelligence config", () => {
  it("is off by default and needs the version store when on", () => {
    expect(loadConfig(base).SITES_ENABLED).toBe(false);
    expect(() => loadConfig({ ...base, SITES_ENABLED: "true" })).toThrow(/SITES_ENABLED/);
    expect(loadConfig({ ...base, SITES_ENABLED: "true", DATABASE_URL: "postgres://x" }).SITES_ENABLED).toBe(true);
  });
});

describe("receipts config", () => {
  const KEY = "0x" + "1".repeat(64);
  const ANCHOR = "0x00000000000000000000000000000000000000a1";
  it("off by default; an empty key (a cleared dashboard variable) is off, not a boot failure", () => {
    expect(loadConfig(base).RECEIPT_SIGNER_KEY).toBeUndefined();
    expect(loadConfig({ ...base, RECEIPT_SIGNER_KEY: "", RECEIPT_ANCHOR_ADDRESS: "" }).RECEIPT_SIGNER_KEY).toBeUndefined();
  });
  it("the key must be a 32-byte hex private key", () => {
    expect(() => loadConfig({ ...base, RECEIPT_SIGNER_KEY: "0x1234" })).toThrow(/RECEIPT_SIGNER_KEY/);
    expect(loadConfig({ ...base, RECEIPT_SIGNER_KEY: KEY }).RECEIPT_ANCHOR_INTERVAL_MINUTES).toBe(60);
  });
  it("anchoring needs the signer (the contract's publisher) and an RPC", () => {
    expect(() => loadConfig({ ...base, RECEIPT_ANCHOR_ADDRESS: ANCHOR, BASE_RPC_URL: "https://sepolia.base.org" })).toThrow(/RECEIPT_SIGNER_KEY/);
    expect(() => loadConfig({ ...base, RECEIPT_SIGNER_KEY: KEY, RECEIPT_ANCHOR_ADDRESS: ANCHOR })).toThrow(/BASE_RPC_URL/);
    expect(() => loadConfig({ ...base, RECEIPT_SIGNER_KEY: KEY, RECEIPT_ANCHOR_ADDRESS: ANCHOR, BASE_RPC_URL: "https://sepolia.base.org" })).not.toThrow();
  });
  it("refuses PAY_TO's own key: the revenue wallet must not be a hot key", () => {
    const pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    expect(() => loadConfig({ ...base, PAY_TO: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", RECEIPT_SIGNER_KEY: pk })).toThrow(/must not be PAY_TO/);
  });
  it("the interval is at least 5 minutes", () => {
    expect(() => loadConfig({ ...base, RECEIPT_SIGNER_KEY: KEY, RECEIPT_ANCHOR_INTERVAL_MINUTES: "1" })).toThrow(/RECEIPT_ANCHOR_INTERVAL_MINUTES/);
  });
});
