import { createPolicyClient, DEFAULT_BREAKERS } from "@mx/policy-sdk";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger";
import { RECEIPT_HEADER, RECEIPT_ID_HEADER } from "../../src/payments/billing";
import { ReceiptAnchorer, type AnchorChain } from "../../src/receipts/anchor";
import { decodeReceiptHeader } from "../../src/receipts/receipt";
import { MemoryReceiptStore } from "../../src/receipts/store";
import { AcmeProduct } from "../platform/fake-product";
import { BASE_URL, createTestEnv, type TestEnv } from "../helpers";

/**
 * Receipts on every x402 path (billing.ts): issued if and only if the charge stands and the data is
 * in that response. An async payment, served before it settles, gets a "pending" receipt that is
 * anchored only once the payment settles.
 */
const READING = `${BASE_URL}/v1/acme/north/reading`;
const CONTRACT = "0x00000000000000000000000000000000000000a1" as Address;

function buyer(env: TestEnv) {
  const sent: string[] = [];
  const f = ((input: string | URL | Request, init?: RequestInit) => {
    const sig = new Headers(init?.headers).get("payment-signature") ?? (input instanceof Request ? input.headers.get("payment-signature") : null);
    if (sig) sent.push(sig);
    return env.fetch(input, init);
  }) as typeof fetch;
  const client = createPolicyClient({
    policy: { agentId: "r", maxPricePerRequestUsd: 25, dailyBudgetUsd: 100, dailyBudgetGbp: 100, allowedNetworks: ["eip155:84532"], allowedOrigins: [BASE_URL], breakers: DEFAULT_BREAKERS },
    signer: privateKeyToAccount(generatePrivateKey()),
    fetch: f,
    owedResend: { attempts: 0 },
  });
  return { fetch: client.fetch, lastSignature: () => sent.at(-1)! };
}
const receipt = (res: Response) => decodeReceiptHeader(res.headers.get(RECEIPT_HEADER)!).receipt;

async function setup(mode: "sync" | "async") {
  const acme = new AcmeProduct();
  let store!: MemoryReceiptStore;
  const env = await createTestEnv({ SETTLEMENT_MODE: mode }, { products: [acme], sessions: true, receipts: { anchorContract: CONTRACT } });
  // The helper wires the memory store to this env's payments; reach it for batching checks.
  store = (env.deps.receipts!.issuer as unknown as { store: MemoryReceiptStore }).store;
  const roots = new Map<Hex, bigint>();
  const chain: AnchorChain = { chain: "eip155:84532", contract: CONTRACT, anchoredAt: async (r) => roots.get(r) ?? 0n, submit: async (b) => (roots.set(b.root, 1_800_000_000n), keccak256(toHex(b.root))), wait: async () => "success", txState: async () => "succeeded", replace: async () => Promise.reject(new Error("no stuck sends here")) };
  const issuer = env.deps.receipts!.issuer;
  const anchor = () => new ReceiptAnchorer(store, chain, { intervalMs: 3_600_000, batchMax: 100, batchesPerTick: 5 }, createLogger("silent"), env.deps.metrics, () => issuer.flush()).tick();
  return { env, acme, store, anchor };
}

describe("x402 receipts: async (served before settlement)", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup("async");
  });

  it("signs a pending receipt, anchored only after the payment settles", async () => {
    const res = await buyer(s.env).fetch(READING);
    expect(res.headers.get("X-Settlement")).toBe("pending");
    const r = receipt(res);
    expect(r).toMatchObject({ rail: "x402", paymentStatus: "pending", paymentRef: res.headers.get("X-Payment-Id") });
    const id = r.id;

    const before = await (await s.env.fetch(`${BASE_URL}/v1/receipts/${id}`)).json();
    expect(before.payment).toMatchObject({ status: "verified", anchored_only_if_settled: true });

    await s.anchor(); // payment not settled yet: nothing to anchor
    expect(s.store.batches).toHaveLength(0);

    await s.env.deps.settler.tick(new Date(Date.now() + 10_000));
    expect((await s.env.store.getPayment(r.paymentRef))!.status).toBe("settled");
    await s.anchor();
    expect(s.store.batches).toHaveLength(1);
    const after = await (await s.env.fetch(`${BASE_URL}/v1/receipts/${id}`)).json();
    expect(after.payment.status).toBe("settled");
    expect(after.anchor.status).toBe("anchored");
  });

  it("a pending receipt whose payment fails is never anchored", async () => {
    s.env.facilitator.settleFails = "insufficient_funds";
    const r = receipt(await buyer(s.env).fetch(READING));
    await s.env.deps.settler.tick(new Date(Date.now() + 10_000));
    expect((await s.env.store.getPayment(r.paymentRef))!.status).not.toBe("settled");
    await s.anchor();
    expect(s.store.batches).toHaveLength(0);
    expect((await (await s.env.fetch(`${BASE_URL}/v1/receipts/${r.id}`)).json()).anchor.status).toBe("queued");
  });

  it("a handler failure is cancelled: no receipt", async () => {
    s.acme.handlerStatus = 500;
    const res = await buyer(s.env).fetch(READING);
    expect(res.status).toBe(500);
    expect(res.headers.get(RECEIPT_ID_HEADER)).toBeNull();
  });
});

describe("x402 receipts: sync (settled before the data goes out)", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup("sync");
  });

  it("a settled, delivered payment gets a paid receipt, anchored at the next tick", async () => {
    const res = await buyer(s.env).fetch(READING);
    expect(res.headers.get("X-Settlement")).toBe("settled");
    expect(receipt(res)).toMatchObject({ rail: "x402", paymentStatus: "paid", amount: 50_000n });
    await s.anchor();
    expect(s.store.batches).toHaveLength(1);
  });

  it("buying a session (settled first) gets a paid receipt", async () => {
    const res = await buyer(s.env).fetch(`${BASE_URL}/v1/sessions/usd1`);
    expect(res.status).toBe(201);
    expect(receipt(res)).toMatchObject({ rail: "x402", paymentStatus: "paid", resource: "/v1/sessions/usd1" });
  });

  it("owed: no receipt while settling, one receipt when the resend delivers", async () => {
    const b = buyer(s.env);
    s.env.facilitator.settleThrows = "timeout of 10000ms exceeded";
    const first = await b.fetch(READING);
    expect(first.status).toBe(503);
    expect(first.headers.get(RECEIPT_ID_HEADER)).toBeNull();
    s.env.facilitator.settleThrows = undefined;
    await s.env.deps.settler.tick(new Date(Date.now() + 5_000));
    const got = await s.env.fetch(READING, { headers: { "payment-signature": b.lastSignature() } });
    expect(got.status).toBe(200);
    expect(receipt(got)).toMatchObject({ rail: "x402", paymentStatus: "paid", paymentRef: got.headers.get("X-Payment-Id") });
    await s.env.deps.receipts!.issuer.flush();
    expect(s.store.rows.size).toBe(1);
  });

  it("a client gone during the settle gets no receipt (it never got the data); its resend does", async () => {
    const b = buyer(s.env);
    const abort = new AbortController();
    s.env.facilitator.onSettle = () => abort.abort();
    const res = await b.fetch(new Request(READING, { signal: abort.signal }));
    s.env.facilitator.onSettle = undefined;
    expect(res.headers.get("X-Payment-Owed")).toBe("true");
    expect(res.headers.get(RECEIPT_ID_HEADER)).toBeNull();
    const got = await s.env.fetch(READING, { headers: { "payment-signature": b.lastSignature() } });
    expect(receipt(got).paymentStatus).toBe("paid");
  });
});

describe("x402 receipts: header size", () => {
  it("a huge query string sends only the id; the full receipt is at /v1/receipts/{id}", async () => {
    const s = await setup("sync");
    const res = await buyer(s.env).fetch(`${READING}?pad=${"x".repeat(9_000)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    const id = res.headers.get(RECEIPT_ID_HEADER)!;
    expect((await (await s.env.fetch(`${BASE_URL}/v1/receipts/${id}`)).json()).receipt.resource).toHaveLength(`/v1/acme/north/reading?pad=`.length + 9_000);
  });
});
