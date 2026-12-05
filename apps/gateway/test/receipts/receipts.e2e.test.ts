import { createPolicyClient, DEFAULT_BREAKERS } from "@mx/policy-sdk";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger";
import { RECEIPT_HEADER, RECEIPT_ID_HEADER } from "../../src/payments/billing";
import { ReceiptAnchorer, type AnchorChain } from "../../src/receipts/anchor";
import { decodeReceiptHeader, recoverReceiptSigner, sha256Hex } from "../../src/receipts/receipt";
import { MemoryReceiptStore } from "../../src/receipts/store";
import { AcmeProduct } from "../platform/fake-product";
import { ADMIN_TOKEN, BASE_URL, createTestEnv, RECEIPT_TEST_KEY, type TestEnv } from "../helpers";

const READING = `${BASE_URL}/v1/acme/north/reading`;
const SIGNER = privateKeyToAccount(RECEIPT_TEST_KEY).address;
const CONTRACT = "0x00000000000000000000000000000000000000a1" as Address;
const admin = { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" };

async function fundedKey(env: TestEnv) {
  const body = await (
    await env.fetch(`${BASE_URL}/v1/credits/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company: "Receipts Ltd", email: "r@receipts.example", country: "GB" }) })
  ).json();
  await env.fetch(`${BASE_URL}/admin/credits/${body.account_id}/topup`, { method: "POST", headers: admin, body: JSON.stringify({ net_gbp: 10, reference: `INV-${body.account_id}` }) });
  return { key: body.api_key as string, accountId: body.account_id as string };
}
const buyer = (env: TestEnv) =>
  createPolicyClient({
    policy: { agentId: "r", maxPricePerRequestUsd: 25, dailyBudgetUsd: 100, dailyBudgetGbp: 100, allowedNetworks: ["eip155:84532"], allowedOrigins: [BASE_URL], breakers: DEFAULT_BREAKERS },
    signer: privateKeyToAccount(generatePrivateKey()),
    fetch: env.fetch,
  });

/** Checks the receipt a response carries against the bytes it carried, offline. */
async function receiptOf(res: Response) {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const h = res.headers.get(RECEIPT_HEADER);
  expect(h, "X-Receipt").toBeTruthy();
  const r = decodeReceiptHeader(h!);
  expect(r.receipt.id).toBe(res.headers.get(RECEIPT_ID_HEADER));
  expect(r.signer).toBe(SIGNER);
  expect(r.chainId).toBe(84532);
  expect(await recoverReceiptSigner(r.receipt, r.signature, r.chainId)).toBe(SIGNER);
  expect(r.receipt.responseHash).toBe(sha256Hex(bytes));
  return r.receipt;
}

describe("purchase receipts on every rail", () => {
  let env: TestEnv;
  let acme: AcmeProduct;
  let store: MemoryReceiptStore;
  beforeEach(async () => {
    acme = new AcmeProduct();
    store = new MemoryReceiptStore();
    env = await createTestEnv({}, { products: [acme], sessions: true, receipts: { store, anchorContract: CONTRACT }, sellerIdentity: { agentRegistry: "eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "42" } });
  });
  afterEach(() => vi.restoreAllMocks());

  it("credits: the receipt names the account, the GBP charged and the exact bytes served", async () => {
    const { key, accountId } = await fundedKey(env);
    const res = await env.fetch(`${READING}?unit=c`, { headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    const r = await receiptOf(res);
    expect(r).toMatchObject({ rail: "credits", payer: accountId, amount: 40_000n, unit: "GBP_MICROS", resource: "/v1/acme/north/reading?unit=c", sellerAgentId: 42n });
    expect(r.paymentRef).toBe(res.headers.get("x-request-id"));
  });

  it("x402: the receipt names the payer wallet, the USDC amount and the payment", async () => {
    const res = await buyer(env).fetch(READING);
    expect(res.status).toBe(200);
    const id = res.headers.get("X-Payment-Id")!;
    const row = (await env.store.getPayment(id))!;
    const r = await receiptOf(res);
    expect(r).toMatchObject({ rail: "x402", payer: row.payer, paymentRef: id, amount: 50_000n, unit: "USDC_ATOMIC" });
  });

  it("session reads carry no receipt by default (the hot path stays at memory speed); the purchase does", async () => {
    const bought = await buyer(env).fetch(`${BASE_URL}/v1/sessions/usd1`);
    expect(decodeReceiptHeader(bought.headers.get(RECEIPT_HEADER)!).receipt).toMatchObject({ rail: "x402", resource: "/v1/sessions/usd1", amount: 1_000_000n });
    const s = await bought.json();
    const res = await env.fetch(READING, { headers: { authorization: `Session ${s.session_token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(res.headers.get(RECEIPT_ID_HEADER)).toBeNull();
    await env.deps.receipts!.issuer.flush();
    expect([...store.rows.values()].filter((r) => r.message.rail === "session")).toHaveLength(0);
  });

  it("RECEIPT_SESSION_READS=true: every session read gets its own receipt, tied to the session", async () => {
    env = await createTestEnv({ RECEIPT_SESSION_READS: "true" }, { products: [acme], sessions: true, receipts: { store, anchorContract: CONTRACT } });
    const s = await (await buyer(env).fetch(`${BASE_URL}/v1/sessions/usd1`)).json();
    const a = await receiptOf(await env.fetch(READING, { headers: { authorization: `Session ${s.session_token}` } }));
    const b = await receiptOf(await env.fetch(READING, { headers: { authorization: `Session ${s.session_token}` } }));
    expect(a).toMatchObject({ rail: "session", payer: s.session_id, paymentRef: s.session_id, amount: 50_000n, unit: "USDC_ATOMIC" });
    expect(b.id).not.toBe(a.id);
  });

  it("nothing charged, no receipt: 402, stale data, a failed handler (refunded)", async () => {
    const { key } = await fundedKey(env);
    expect((await env.fetch(READING)).headers.get(RECEIPT_HEADER)).toBeNull();
    acme.fresh = false;
    const stale = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    expect(stale.status).toBe(503);
    expect(stale.headers.get(RECEIPT_HEADER)).toBeNull();
    acme.fresh = true;
    acme.handlerStatus = 500;
    const failed = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    expect(failed.status).toBe(500);
    expect(failed.headers.get(RECEIPT_HEADER)).toBeNull();
    await env.deps.receipts!.issuer.flush();
    expect(store.rows.size).toBe(0);
  });

  it("free endpoints carry no receipt", async () => {
    const res = await env.fetch(`${BASE_URL}/v1/catalog`);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
  });

  it("a receipt that can't be signed never costs the buyer the data they paid for", async () => {
    const { key } = await fundedKey(env);
    vi.spyOn(env.deps.receipts!.issuer, "issue").mockRejectedValueOnce(new Error("hsm unavailable"));
    const res = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ site: "north", value: 42, mode: "live" });
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(env.deps.metrics.get("receipts_skipped_total", { reason: "error" })).toBe(1);
  });

  it("browsers can read the receipt headers (CORS)", async () => {
    const { key } = await fundedKey(env);
    const res = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    expect(res.headers.get("access-control-expose-headers")).toContain("X-Receipt, X-Receipt-Id");
  });

  it("GET /v1/receipts/{id}: queued, then anchored with a proof the contract would accept", async () => {
    const { key } = await fundedKey(env);
    const res = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    const id = res.headers.get(RECEIPT_ID_HEADER)!;
    const q = await (await env.fetch(`${BASE_URL}/v1/receipts/${id}`)).json();
    expect(q).toMatchObject({ id, signer: SIGNER, receipt: { rail: "credits", amount: "40000" }, anchor: { status: "queued", contract: CONTRACT, chain: "eip155:84532" } });
    expect(q.seller).toMatchObject({ agent_id: "42", signer_is_agent_wallet: null });
    expect(q.eip712.domain).toEqual({ name: "AIRivets Receipt", version: "1", chainId: 84532 });

    const roots = new Map<Hex, bigint>();
    const chain: AnchorChain = {
      chain: "eip155:84532",
      contract: CONTRACT,
      anchoredAt: async (r) => roots.get(r) ?? 0n,
      submit: async (b) => (roots.set(b.root, 1_800_000_000n), keccak256(toHex("tx"))),
      wait: async () => "success",
      txState: async () => "succeeded", replace: async () => Promise.reject(new Error("no stuck sends here")),
    };
    const issuer = env.deps.receipts!.issuer;
    await new ReceiptAnchorer(store, chain, { intervalMs: 3_600_000, batchMax: 100, batchesPerTick: 1 }, createLogger("silent"), env.deps.metrics, () => issuer.flush()).tick();

    const a = await (await env.fetch(`${BASE_URL}/v1/receipts/${id}`)).json();
    expect(a.anchor).toMatchObject({ status: "anchored", anchored_at: "2027-01-15T08:00:00.000Z", contract: CONTRACT, explorer: `https://sepolia.basescan.org/tx/${keccak256(toHex("tx"))}` });
    expect(StandardMerkleTree.verify(a.anchor.root, ["bytes32"], [a.digest], a.anchor.proof)).toBe(true);
  });

  it("GET /v1/receipts/{id}: unknown or malformed ids are 404, and the id is all it takes", async () => {
    expect((await env.fetch(`${BASE_URL}/v1/receipts/rcpt_00000000000000000000000000000000`)).status).toBe(404);
    expect((await env.fetch(`${BASE_URL}/v1/receipts/rcpt_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz`)).status).toBe(404);
    expect((await env.fetch(`${BASE_URL}/v1/receipts/RCPT_X`)).status).toBe(404);
  });

  it("the API docs describe receipts, with the real signer and contract", async () => {
    const docs = async () => (await env.fetch(`${BASE_URL}/docs`, { headers: { accept: "text/html" } })).text();
    const html = await docs();
    expect(html).toContain('<a href="#receipts">Receipts</a>');
    expect(html).toContain(SIGNER);
    expect(html).toContain(CONTRACT);
    // The agent is named only once the chain confirmed the signer is its wallet.
    expect(html).not.toContain("ERC-8004 agent #42");
    env.deps.receipts!.agentWallet = { status: "match", wallet: SIGNER };
    expect(await docs()).toContain("ERC-8004 agent #42");
    env.deps.receipts!.agentWallet = { status: "mismatch", wallet: "0x0000000000000000000000000000000000000001" };
    expect(await docs()).not.toContain("ERC-8004 agent #42");
  });
});

describe("receipts off", () => {
  it("no signer key: no header, the route says so, the docs don't mention them", async () => {
    const env = await createTestEnv({}, { products: [new AcmeProduct()] });
    const { key } = await fundedKey(env);
    const res = await env.fetch(READING, { headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    expect((await env.fetch(`${BASE_URL}/v1/receipts/rcpt_00000000000000000000000000000000`)).status).toBe(404);
    expect(await (await env.fetch(`${BASE_URL}/docs`, { headers: { accept: "text/html" } })).text()).not.toContain('id="receipts"');
  });
});
