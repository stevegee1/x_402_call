import { HttpRequestError, keccak256, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger";
import { Metrics } from "../../src/metrics";
import { ReceiptAnchorer, replacementFees, txStateOf, type AnchorChain, type TxState } from "../../src/receipts/anchor";
import { ReceiptIssuer, type Charge } from "../../src/receipts/issuer";
import { recoverReceiptSigner, fromJson } from "../../src/receipts/receipt";
import { MemoryReceiptStore, type BatchRow } from "../../src/receipts/store";
import { RECEIPT_TEST_KEY } from "../helpers";

const log = createLogger("silent");
const CONTRACT = "0x00000000000000000000000000000000000000a1" as Address;
const charge: Charge = { rail: "credits", payer: "acct_1", paymentRef: "req", amount: 42_000n, unit: "GBP_MICROS", paymentStatus: "paid" };
const body = new TextEncoder().encode("{}").buffer as ArrayBuffer;

/**
 * ReceiptAnchor and a mempool, in memory. Each send is a transaction with a state; `mode` decides
 * what the next send does. "land": mines (reverting if the root is already anchored). "timeout": mines,
 * but wait() never hears. "drop": vanishes. "revert": mines and reverts. "stuck": sits in the mempool
 * until mine() (or a replacement) takes it.
 */
class FakeChain implements AnchorChain {
  chain = "eip155:84532";
  contract = CONTRACT;
  roots = new Map<Hex, bigint>();
  sent: Hex[] = [];
  replaced: Hex[] = [];
  txs = new Map<Hex, { root: Hex; state: TxState }>();
  now = 1_800_000_000n;
  mode: "land" | "timeout" | "drop" | "revert" | "stuck" = "land";
  async anchoredAt(root: Hex) {
    return this.roots.get(root) ?? 0n;
  }
  private send(root: Hex): Hex {
    const hash = keccak256(toHex(`tx${this.txs.size + 1}`));
    this.sent.push(hash);
    const state: TxState = this.mode === "drop" ? "unknown" : this.mode === "stuck" ? "pending" : this.mode === "revert" ? "reverted" : "succeeded";
    this.txs.set(hash, { root, state });
    if (state === "succeeded") this.land(hash);
    return hash;
  }
  /** A mined anchor(): first one for a root anchors it, a duplicate reverts (AlreadyAnchored). */
  private land(hash: Hex) {
    const tx = this.txs.get(hash)!;
    if (this.roots.has(tx.root)) tx.state = "reverted";
    else {
      this.roots.set(tx.root, this.now);
      tx.state = "succeeded";
    }
  }
  /** A pending transaction gets mined. */
  mine(hash: Hex) {
    this.land(hash);
  }
  async submit(b: Pick<BatchRow, "root">) {
    return this.send(b.root);
  }
  async replace(hash: Hex, b: Pick<BatchRow, "root">) {
    const old = this.txs.get(hash)!;
    expect(old.state, "only a pending send is replaced").toBe("pending");
    old.state = "unknown"; // the same nonce now belongs to the replacement
    this.replaced.push(hash);
    return this.send(b.root);
  }
  async wait(hash: Hex): Promise<"success" | "reverted" | "timeout"> {
    const s = this.txs.get(hash)!.state;
    if (this.mode === "timeout" || s === "pending" || s === "unknown") return "timeout";
    return s === "succeeded" ? "success" : "reverted";
  }
  async txState(hash: Hex): Promise<TxState> {
    return this.txs.get(hash)?.state ?? "unknown";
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

  it("an outage past maxQueued drops the oldest rows not being written; each receipt is written or counted dropped, never both", async () => {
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
    for (let i = 0; i < 3; i++) ids.push((await issuer.issue("/v1/x", body, charge)).message.id); // 5 queued, cap 3
    // ids[0..1] are mid-write, so the two oldest rows NOT in flight go: ids[2], ids[3].
    expect(metrics.get("receipts_dropped_total")).toBe(2);
    release();
    await writing;
    // The in-flight write landed, then the same flush wrote what was left. Nothing written twice,
    // and nothing both written and counted as dropped (the old over-count).
    expect(batches).toEqual([ids.slice(0, 2), [ids[4]]]);
    expect(issuer.queued()).toBe(0);
    expect([...store.rows.keys()].sort()).toEqual([ids[0], ids[1], ids[4]].sort());
    expect(store.rows.size + metrics.get("receipts_dropped_total")!).toBe(ids.length);
  });
});

describe("receipt issuer, write failures", () => {
  it("after a failed write its rows are droppable again: the overflow guard is not stuck protecting them", async () => {
    const store = new MemoryReceiptStore();
    const metrics = new Metrics();
    store.insert = async () => Promise.reject(new Error("db down"));
    const issuer = new ReceiptIssuer(store, privateKeyToAccount(RECEIPT_TEST_KEY), { chainId: 84532, sellerAgentId: 0n, flushMs: 1_000, flushAt: 1_000, maxQueued: 2 }, log, metrics);
    const a = await issuer.issue("/v1/x", body, charge);
    await issuer.issue("/v1/x", body, charge);
    await issuer.flush(); // fails, both kept
    expect(issuer.queued()).toBe(2);
    await issuer.issue("/v1/x", body, charge); // over the cap: the oldest goes
    expect(issuer.queued()).toBe(2);
    expect(await issuer.get(a.message.id)).toBeNull();
    expect(metrics.get("receipts_dropped_total")).toBe(1);
  });
});

describe("receipt anchoring", () => {
  let store: MemoryReceiptStore;
  let chain: FakeChain;
  let metrics: Metrics;
  let issuer: ReceiptIssuer;
  const anchorer = (batchMax = 100, batchesPerTick = 10) => (one ??= new ReceiptAnchorer(store, chain, { intervalMs: 3_600_000, batchMax, batchesPerTick, replaceAfterTicks: 2 }, log, metrics, () => issuer.flush()));
  let one: ReceiptAnchorer | undefined;
  const issueN = async (n: number) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await issuer.issue(`/v1/x?i=${i}`, body, charge, 1_800_000_000_000 + i * 1000));
    return out;
  };

  beforeEach(() => {
    store = new MemoryReceiptStore();
    one = undefined; // one anchorer per test: it remembers what it sent, like the real process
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

  it("a send still in the mempool is waited for, not sent again behind it; when it lands, it is the one linked", async () => {
    await issueN(2);
    chain.mode = "stuck";
    await anchorer().tick();
    const tx = store.batches[0]!.txHash!;
    await anchorer().tick();
    expect(chain.sent).toEqual([tx]); // no second send queued behind the first
    expect(metrics.get("receipt_anchor_batches_total", { result: "still_pending" })).toBe(1);
    chain.mine(tx);
    await anchorer().tick();
    expect(chain.sent).toEqual([tx]);
    expect(store.batches[0]).toMatchObject({ status: "anchored", txHash: tx });
  });

  it("a send stuck past replaceAfterTicks is replaced on its nonce with higher fees, and the replacement is linked", async () => {
    await issueN(2);
    chain.mode = "stuck";
    await anchorer().tick(); // tx1 sent, stuck
    await anchorer().tick(); // waited once
    chain.mode = "land";
    await anchorer().tick(); // second stuck tick: replaced
    const [tx1, tx2] = chain.sent;
    expect(chain.replaced).toEqual([tx1]);
    expect(store.batches[0]).toMatchObject({ status: "anchored", txHash: tx2 });
    expect(metrics.get("receipt_anchor_batches_total", { result: "replaced" })).toBe(1);
    expect(metrics.get("receipts_anchored_total")).toBe(2);
  });

  it("a replacement that sticks too is waited for afresh, then linked once it lands", async () => {
    await issueN(1);
    chain.mode = "stuck";
    for (let i = 0; i < 3; i++) await anchorer().tick(); // send, wait, replace
    expect(chain.sent).toHaveLength(2);
    await anchorer().tick(); // the replacement gets its own grace, not an instant second replace
    expect(chain.sent).toHaveLength(2);
    chain.mine(chain.sent[1]!);
    await anchorer().tick();
    expect(store.batches[0]).toMatchObject({ status: "anchored", txHash: chain.sent[1] });
  });

  it("an RPC error while checking a sent transaction never triggers a resend", async () => {
    await issueN(1);
    chain.mode = "stuck";
    await anchorer().tick();
    chain.txState = async () => Promise.reject(new HttpRequestError({ url: "https://rpc.example", status: 429 }));
    chain.mode = "land";
    await anchorer().tick();
    expect(chain.sent).toHaveLength(1);
    expect(store.batches[0]!.status).toBe("pending");
    expect(metrics.get("receipt_anchor_ticks_total", { result: "error" })).toBe(1);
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
    // Anchored, and linked to the send that landed (tx1), not the duplicate that reverted (tx2).
    expect(store.batches[0]).toMatchObject({ status: "anchored", txHash: chain.sent[0] });
  });

  it("anchoring is recorded even if the RPC fails while picking which transaction to link", async () => {
    await issueN(1);
    chain.mode = "timeout";
    await anchorer().tick();
    chain.txState = async () => Promise.reject(new Error("rpc down"));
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

describe("viem transaction state", () => {
  const hash = keccak256(toHex("h"));
  const client = (receipt: () => Promise<unknown>, tx: () => Promise<unknown>) => ({ getTransactionReceipt: receipt, getTransaction: tx }) as unknown as Parameters<typeof txStateOf>[0];
  const notMined = () => Promise.reject(new TransactionReceiptNotFoundError({ hash }));
  const rpc429 = () => Promise.reject(new HttpRequestError({ url: "https://rpc.example", status: 429 }));
  const never = () => Promise.reject(new Error("not called"));

  it("mined: succeeded or reverted from the receipt", async () => {
    expect(await txStateOf(client(async () => ({ status: "success" }), never), hash)).toBe("succeeded");
    expect(await txStateOf(client(async () => ({ status: "reverted" }), never), hash)).toBe("reverted");
  });
  it("in the mempool: no receipt, transaction known with no block", async () => {
    expect(await txStateOf(client(notMined, async () => ({ blockNumber: null })), hash)).toBe("pending");
  });
  it("gone: no receipt and the node does not know it", async () => {
    expect(await txStateOf(client(notMined, () => Promise.reject(new TransactionNotFoundError({ hash }))), hash)).toBe("unknown");
  });
  it("mined between the two calls is not called pending (the next tick reads its receipt)", async () => {
    expect(await txStateOf(client(notMined, async () => ({ blockNumber: 5n })), hash)).toBe("unknown");
  });
  it("an RPC failure on either call is thrown, never read as dropped", async () => {
    await expect(txStateOf(client(rpc429, never), hash)).rejects.toBeInstanceOf(HttpRequestError);
    await expect(txStateOf(client(notMined, rpc429), hash)).rejects.toBeInstanceOf(HttpRequestError);
  });
});

describe("replacement fees", () => {
  const market = { maxFeePerGas: 1_000n, maxPriorityFeePerGas: 100n };
  it("at least 30% over the stuck send (nodes refuse under 10%)", () => {
    expect(replacementFees({ maxFeePerGas: 10_000n, maxPriorityFeePerGas: 1_000n }, market)).toEqual({ maxFeePerGas: 13_001n, maxPriorityFeePerGas: 1_301n });
  });
  it("at least the market, when fees rose past the bump", () => {
    expect(replacementFees({ maxFeePerGas: 100n, maxPriorityFeePerGas: 10n }, market)).toEqual({ maxFeePerGas: 1_000n, maxPriorityFeePerGas: 100n });
  });
  it("a legacy send is bumped from its gas price; the cap never sits under the tip", () => {
    expect(replacementFees({ gasPrice: 2_000n }, market)).toEqual({ maxFeePerGas: 2_601n, maxPriorityFeePerGas: 2_601n });
  });
});
