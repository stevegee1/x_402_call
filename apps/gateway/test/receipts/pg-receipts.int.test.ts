import { keccak256, toHex, type Address, type Hex } from "viem";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PgReceiptStore, type StoredReceipt } from "../../src/receipts/store";
import { createTestDb } from "../store/pg-db";
import { PgStore } from "../../src/store/pg";
import { newPayment, settlementJournal } from "../store/fixtures";

const meta = { chain: "eip155:84532", contract: "0x00000000000000000000000000000000000000a1" as Address };
const row = (i: number): StoredReceipt => ({
  id: `rcpt_${i.toString(16).padStart(32, "0")}`,
  digest: keccak256(toHex(`d${i}`)),
  message: { id: `rcpt_${i}`, sellerAgentId: "0", resource: "/v1/x", responseHash: keccak256(toHex(`b${i}`)), rail: "credits", payer: "acct", paymentRef: "r", amount: "1", unit: "GBP_MICROS", paymentStatus: "paid", issuedAt: String(1_800_000_000 + i) },
  signature: "0x00" as Hex,
  signer: "0x00000000000000000000000000000000000000b0" as Address,
  issuedAt: new Date((1_800_000_000 + i) * 1000),
  awaitingPayment: null,
});

describe("PgReceiptStore", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let a: PgReceiptStore;
  let b: PgReceiptStore; // a second replica
  beforeEach(async () => {
    db = await createTestDb();
    a = new PgReceiptStore(db.url);
    b = new PgReceiptStore(db.url);
  });
  afterEach(async () => {
    await a.close();
    await b.close();
    await db.drop();
  });

  it("inserts idempotently, batches oldest first with proofs, and marks anchored", async () => {
    await a.insert([row(3), row(1), row(2)]);
    await a.insert([row(1)]); // a retried flush
    expect(await a.unbatchedCount()).toBe(3);
    const batch = (await a.openBatch(2, meta))!;
    expect(batch).toMatchObject({ count: 2, status: "pending", fromTime: row(1).issuedAt, toTime: row(2).issuedAt, ...meta });
    expect(await a.unbatchedCount()).toBe(1);
    const r1 = (await a.get(row(1).id))!;
    expect(StandardMerkleTree.verify(batch.root, ["bytes32"], [r1.digest], r1.proof!)).toBe(true);
    expect(r1.message).toEqual(row(1).message);
    expect((await a.get(row(3).id))!.batch).toBeNull();
    expect((await a.pendingBatch(meta))!.id).toBe(batch.id);
    await a.setBatchTx(batch.id, keccak256(toHex("tx")));
    await a.markAnchored(batch.id, new Date(1_800_000_100_000));
    expect(await a.pendingBatch(meta)).toBeNull();
    expect((await b.get(row(2).id))!.batch).toMatchObject({ status: "anchored", txHash: keccak256(toHex("tx")), anchoredAt: new Date(1_800_000_100_000) });
  });

  it("nothing to batch: null, no empty batch row", async () => {
    expect(await a.openBatch(10, meta)).toBeNull();
    expect(await a.pendingBatch(meta)).toBeNull();
  });

  it("only one replica holds the anchor lock; it is free again after", async () => {
    let inner: unknown = "unset";
    const outer = await a.withAnchorLock(async () => {
      inner = await b.withAnchorLock(async () => "b ran");
      return "a ran";
    });
    expect(outer).toBe("a ran");
    expect(inner).toBeUndefined();
    expect(await b.withAnchorLock(async () => "b ran")).toBe("b ran");
  });

  it("two replicas batching at once never put a receipt in two batches", async () => {
    await a.insert(Array.from({ length: 50 }, (_, i) => row(i + 1)));
    const [x, y] = await Promise.all([a.openBatch(30, meta), b.openBatch(30, meta)]);
    // SKIP LOCKED: each takes rows the other isn't holding. Nothing is lost or counted twice.
    expect((x?.count ?? 0) + (y?.count ?? 0) + (await a.unbatchedCount())).toBe(50);
    const second = await a.openBatch(50, meta);
    expect((x?.count ?? 0) + (y?.count ?? 0) + (second?.count ?? 0)).toBe(50);
  });

  it("a pending receipt is batched only once its async payment settles", async () => {
    const payments = new PgStore(db.url);
    try {
      const p = newPayment();
      await payments.insertPayment(p);
      await a.insert([{ ...row(1), awaitingPayment: p.id }, row(2)]);
      expect(await a.unbatchedCount()).toBe(1);
      expect((await a.openBatch(10, meta))!.count).toBe(1); // row(2) only
      expect(await a.openBatch(10, meta)).toBeNull();
      await payments.settlePayment(p.id, "0xtx", settlementJournal(p.id));
      expect(await a.unbatchedCount()).toBe(1);
      expect((await a.openBatch(10, meta))!.count).toBe(1);
      expect((await a.get(row(1).id))!.awaitingPayment).toBe(p.id);
    } finally {
      await payments.close();
    }
  });

  it("the schema refuses malformed ids and digests", async () => {
    await expect(a.insert([{ ...row(1), id: "nope" }])).rejects.toThrow();
    await expect(a.insert([{ ...row(1), digest: "0xABC" as Hex }])).rejects.toThrow();
  });
});
