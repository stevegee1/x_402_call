import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger";
import { Metrics } from "../../src/metrics";
import { ReceiptAnchorer, type AnchorChain } from "../../src/receipts/anchor";
import { ReceiptIssuer, type Charge } from "../../src/receipts/issuer";
import { recoverReceiptSigner, fromJson } from "../../src/receipts/receipt";
import { MemoryReceiptStore, type BatchRow } from "../../src/receipts/store";
import { RECEIPT_TEST_KEY } from "../helpers";

const log = createLogger("silent");
const CONTRACT = "0x00000000000000000000000000000000000000a1" as Address;
const charge: Charge = { rail: "credits", payer: "acct_1", paymentRef: "req", amount: 42_000n, unit: "GBP_MICROS", paymentStatus: "paid" };
const body = new TextEncoder().encode("{}").buffer as ArrayBuffer;

/** ReceiptAnchor, in memory: anchoredAt per root, block time, and switchable failure modes. */
class FakeChain implements AnchorChain {
  chain = "eip155:84532";
  contract = CONTRACT;
  roots = new Map<Hex, bigint>();
  sent: Hex[] = [];
  now = 1_800_000_000n;
  /** "land": the tx mines; "timeout": it mines but we never hear; "drop": never mines; "revert": mines and reverts. */
  mode: "land" | "timeout" | "drop" | "revert" = "land";
  async anchoredAt(root: Hex) {
    return this.roots.get(root) ?? 0n;
  }
  async submit(b: Pick<BatchRow, "root">) {
    this.sent.push(b.root);
    if (this.mode === "land" || this.mode === "timeout") {
      if (!this.roots.has(b.root)) this.roots.set(b.root, this.now);
    }
    return keccak256(toHex(`tx${this.sent.length}`));
  }
  async wait(): Promise<"success" | "reverted" | "timeout"> {
    return this.mode === "land" ? "success" : this.mode === "revert" ? "reverted" : "timeout";
  }
}

describe("receipt issuer", () => {
  let store: MemoryReceiptStore;
  let metrics: Metrics;
  let issuer: ReceiptIssuer;
  beforeEach(() => {
    store = new MemoryReceiptStore();
    metrics = new Metrics();
    issuer = new ReceiptIssuer(store, privateKeyToAccount(RECEIPT_TEST_KEY), { chainId: 84532, sellerAgentId: 7n, flushMs: 1_000, flushAt: 3, maxQueued: 5 }, log, metrics);
  });

  it("signs at once and writes in bulk; a queued receipt is already readable", async () => {
    const r = await issuer.issue("/v1/x?a=1", body, charge, 1_800_000_000_500);
    expect(r.message).toMatchObject({ resource: "/v1/x?a=1", sellerAgentId: 7n, issuedAt: 1_800_000_000n, ...charge });
    expect(r.message.id).toMatch(/^rcpt_[0-9a-f]{32}$/);
    expect(store.rows.size).toBe(0);
    expect((await issuer.get(r.message.id))?.digest).toBe(r.digest);
    await issuer.flush();
    expect(store.rows.size).toBe(1);
    const stored = (await store.get(r.message.id))!;
    expect(await recoverReceiptSigner(fromJson(stored.message), stored.signature, 84532)).toBe(privateKeyToAccount(RECEIPT_TEST_KEY).address);
  });

  it("flushes early at flushAt", async () => {
    for (let i = 0; i < 3; i++) await issuer.issue("/v1/x", body, charge);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.rows.size).toBe(3);
  });

  it("a failed write keeps every receipt for the next flush", async () => {
    const insert = store.insert.bind(store);
    let fail = true;
    store.insert = async (rows) => (fail ? Promise.reject(new Error("db down")) : insert(rows));
    await issuer.issue("/v1/x", body, charge);
    await issuer.flush();
    expect(issuer.queued()).toBe(1);
    expect(metrics.get("receipts_write_errors_total")).toBe(1);
    fail = false;
    await issuer.flush();
    expect(issuer.queued()).toBe(0);
    expect(store.rows.size).toBe(1);
  });

  it("an outage past maxQueued drops the oldest only, even while a write is in flight", async () => {
    let release!: () => void;
    const insert = store.insert.bind(store);
    const batches: string[][] = [];
    store.insert = async (rows) => {
      batches.push(rows.map((r) => r.id));
      if (batches.length === 1) await new Promise<void>((r) => (release = r)); // only the first write stalls
      return insert(rows);
    };
    const ids: string[] = [];
    issuer = new ReceiptIssuer(store, privateKeyToAccount(RECEIPT_TEST_KEY), { chainId: 84532, sellerAgentId: 0n, flushMs: 1_000, flushAt: 1_000, maxQueued: 3 }, log, metrics);
    for (let i = 0; i < 2; i++) ids.push((await issuer.issue("/v1/x", body, charge)).message.id);
    const writing = issuer.flush(); // holds ids[0..1]
    for (let i = 0; i < 3; i++) ids.push((await issuer.issue("/v1/x", body, charge)).message.id); // overflow drops ids[0], ids[1]
    release();
    await writing;
    // The in-flight write landed, then the same flush wrote the three newer rows: none was lost to the
    // overflow trim, and nothing was written twice. (Positional removal would have dropped ids[2..3].)
    expect(batches).toEqual([ids.slice(0, 2), ids.slice(2)]);
    expect(issuer.queued()).toBe(0);
    expect(store.rows.size).toBe(5);
    expect(metrics.get("receipts_dropped_total")).toBe(2);
  });
});

describe("receipt anchoring", () => {
  let store: MemoryReceiptStore;
  let chain: FakeChain;
  let metrics: Metrics;
  let issuer: ReceiptIssuer;
  const anchorer = (batchMax = 100, batchesPerTick = 10) => new ReceiptAnchorer(store, chain, { intervalMs: 3_600_000, batchMax, batchesPerTick }, log, metrics, () => issuer.flush());
  const issueN = async (n: number) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await issuer.issue(`/v1/x?i=${i}`, body, charge, 1_800_000_000_000 + i * 1000));
    return out;
  };

  beforeEach(() => {
    store = new MemoryReceiptStore();
    chain = new FakeChain();
    metrics = new Metrics();
    issuer = new ReceiptIssuer(store, privateKeyToAccount(RECEIPT_TEST_KEY), { chainId: 84532, sellerAgentId: 0n, flushMs: 1_000, flushAt: 1_000, maxQueued: 100_000 }, log, metrics);
  });

  it("batches what was issued since the last anchor (queued ones too), anchors the root, and every proof verifies", async () => {
    const rs = await issueN(5);
    await anchorer().tick();
    expect(chain.sent).toHaveLength(1);
    expect(store.batches).toHaveLength(1);
    const b = store.batches[0]!;
    expect(b).toMatchObject({ status: "anchored", count: 5, chain: "eip155:84532", contract: CONTRACT, anchoredAt: new Date(1_800_000_000_000) });
    expect(b.fromTime.getTime()).toBe(1_800_000_000_000);
    expect(b.toTime.getTime()).toBe(1_800_000_004_000);
    expect(chain.roots.has(b.root)).toBe(true);
    const { StandardMerkleTree } = await import("@openzeppelin/merkle-tree");
    for (const r of rs) {
      const rec = (await store.get(r.message.id))!;
      expect(rec.batch?.status).toBe("anchored");
      expect(StandardMerkleTree.verify(b.root, ["bytes32"], [r.digest], rec.proof!)).toBe(true);
    }
    expect(metrics.get("receipts_anchored_total")).toBe(5);
    expect(metrics.get("receipts_unbatched")).toBe(0);
  });

  it("nothing issued: no batch, no transaction", async () => {
    await anchorer().tick();
    expect(chain.sent).toHaveLength(0);
    expect(store.batches).toHaveLength(0);
  });

  it("a confirmation that never arrives is settled by the contract next tick, without sending again", async () => {
    await issueN(2);
    chain.mode = "timeout"; // mined, but we never heard
    await anchorer().tick();
    expect(store.batches[0]!.status).toBe("pending");
    expect(store.batches[0]!.txHash).toMatch(/^0x/);
    chain.mode = "land";
    await anchorer().tick();
    expect(chain.sent).toHaveLength(1);
    expect(store.batches[0]!.status).toBe("anchored");
    expect(metrics.get("receipt_anchor_batches_total", { result: "found" })).toBe(1);
  });

  it("a dropped transaction is sent again; new receipts wait for the next batch, not the stuck one", async () => {
    await issueN(2);
    chain.mode = "drop";
    await anchorer().tick();
    await issueN(3);
    chain.mode = "land";
    await anchorer().tick();
    expect(chain.sent).toHaveLength(3); // dropped send, its resend, then the second batch
    expect(store.batches.map((b) => [b.count, b.status])).toEqual([
      [2, "anchored"],
      [3, "anchored"],
    ]);
  });

  it("a revert with the root not on chain (publisher key wrong, no gas) leaves it pending and counted", async () => {
    await issueN(1);
    chain.mode = "revert";
    await anchorer().tick();
    expect(store.batches[0]!.status).toBe("pending");
    expect(metrics.get("receipt_anchor_batches_total", { result: "reverted" })).toBe(1);
  });

  it("a revert because the root already landed (a duplicate send) counts as anchored", async () => {
    await issueN(1);
    chain.mode = "timeout";
    await anchorer().tick();
    chain.mode = "revert";
    // Simulate the pending check racing a late landing: the first read says no, the post-revert read says yes.
    const root = store.batches[0]!.root;
    const at = chain.roots.get(root)!;
    chain.roots.delete(root);
    const submit = chain.submit.bind(chain);
    chain.submit = async (b) => {
      chain.roots.set(root, at);
      return submit(b);
    };
    await anchorer().tick();
    expect(store.batches[0]!.status).toBe("anchored");
  });

  it("drains a backlog in batches of batchMax, at most batchesPerTick per tick", async () => {
    await issueN(7);
    await anchorer(3, 2).tick();
    expect(store.batches.map((b) => b.count)).toEqual([3, 3]);
    await anchorer(3, 2).tick();
    expect(store.batches.map((b) => b.count)).toEqual([3, 3, 1]);
    expect(store.batches.every((b) => b.status === "anchored")).toBe(true);
  });

  it("only one replica anchors at a time", async () => {
    await issueN(1);
    let ran = false;
    await store.withAnchorLock(async () => {
      await anchorer().tick();
      ran = true;
    });
    expect(ran).toBe(true);
    expect(chain.sent).toHaveLength(0);
    expect(metrics.get("receipt_anchor_ticks_total", { result: "not_leader" })).toBe(1);
  });

  it("an RPC failure is logged and retried next interval, never thrown", async () => {
    await issueN(1);
    chain.anchoredAt = async () => Promise.reject(new Error("rpc down"));
    await expect(anchorer().tick()).resolves.toBeUndefined();
    expect(metrics.get("receipt_anchor_ticks_total", { result: "error" })).toBe(1);
    expect(store.batches[0]!.status).toBe("pending");
  });
});
