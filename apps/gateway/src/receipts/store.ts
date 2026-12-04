import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import pg from "pg";
import type { Address, Hex } from "viem";
import type { ReceiptJson } from "./receipt";

export interface StoredReceipt {
  id: string;
  digest: Hex;
  message: ReceiptJson;
  signature: Hex;
  signer: Address;
  issuedAt: Date;
  /** The async x402 payment this receipt waits on: it is batched only once that payment settles. */
  awaitingPayment: string | null;
}

export interface BatchRow {
  id: number;
  root: Hex;
  count: number;
  fromTime: Date;
  toTime: Date;
  /** pending: built, root not yet confirmed on chain. anchored: anchoredAt(root) > 0 on chain. */
  status: "pending" | "anchored";
  txHash: Hex | null;
  anchoredAt: Date | null;
  chain: string;
  contract: Address;
}

export interface ReceiptRecord extends StoredReceipt {
  batch: BatchRow | null;
  /** StandardMerkleTree proof for this receipt's digest in its batch; null until batched. */
  proof: Hex[] | null;
}

export interface MerkleBatch {
  root: Hex;
  /** proofs[i] is the proof for digests[i]. */
  proofs: Hex[][];
}

/**
 * OpenZeppelin StandardMerkleTree over bytes32 digests, as ReceiptAnchor.verify checks it.
 *
 * Proofs are read from the tree's heap array (node i's sibling is i±1, its parent (i-1)/2), the
 * same walk as tree.getProof, which also re-validates each value and made a 10k batch take ~5 s.
 * Tests check every proof against getProof and the contract's own verify.
 */
export function buildMerkle(digests: Hex[]): MerkleBatch {
  const tree = StandardMerkleTree.of(
    digests.map((d) => [d]),
    ["bytes32"],
  );
  const { tree: nodes, values } = tree.dump();
  const proofs = values.map(({ treeIndex }) => {
    const proof: Hex[] = [];
    for (let i = treeIndex; i > 0; i = (i - 1) >> 1) proof.push(nodes[i % 2 === 1 ? i + 1 : i - 1] as Hex);
    return proof;
  });
  return { root: tree.root as Hex, proofs };
}

export interface ReceiptStore {
  /** Idempotent on id. */
  insert(rows: StoredReceipt[]): Promise<void>;
  get(id: string): Promise<ReceiptRecord | null>;
  /**
   * Runs fn as the only anchoring replica. Returns undefined, without running fn, when another
   * replica holds the lock (Postgres session advisory lock; a dead replica's lock dies with it).
   */
  withAnchorLock<T>(fn: () => Promise<T>): Promise<T | undefined>;
  /** The oldest batch for this chain and contract whose root is not yet confirmed on chain. */
  pendingBatch(meta: { chain: string; contract: Address }): Promise<BatchRow | null>;
  /**
   * Takes up to `max` unbatched receipts (oldest first) that are ready (not waiting on an unsettled
   * payment), builds their tree and records the batch, its root and each receipt's proof in one
   * transaction. Null when there is nothing to batch.
   */
  openBatch(max: number, meta: { chain: string; contract: Address }): Promise<BatchRow | null>;
  setBatchTx(batchId: number, txHash: Hex): Promise<void>;
  markAnchored(batchId: number, at: Date): Promise<void>;
  /** Ready receipts not yet in a batch (a metric: should fall to ~0 every interval). */
  unbatchedCount(): Promise<number>;
  close(): Promise<void>;
}

export class MemoryReceiptStore implements ReceiptStore {
  rows = new Map<string, StoredReceipt & { batchId: number | null; proof: Hex[] | null }>();
  batches: BatchRow[] = [];
  private locked = false;

  /** paymentSettled: how a pending receipt's payment is checked (the gateway's payment store). */
  constructor(private readonly paymentSettled: (paymentId: string) => Promise<boolean> = async () => true) {}

  private async ready() {
    const out = [];
    for (const r of this.rows.values()) if (r.batchId === null && (r.awaitingPayment === null || (await this.paymentSettled(r.awaitingPayment)))) out.push(r);
    return out;
  }

  async insert(rows: StoredReceipt[]) {
    for (const r of rows) if (!this.rows.has(r.id)) this.rows.set(r.id, { ...r, batchId: null, proof: null });
  }

  async get(id: string): Promise<ReceiptRecord | null> {
    const r = this.rows.get(id);
    if (!r) return null;
    const { batchId, ...rest } = r;
    return { ...rest, batch: batchId === null ? null : { ...this.batches[batchId - 1]! } };
  }

  async withAnchorLock<T>(fn: () => Promise<T>) {
    if (this.locked) return undefined;
    this.locked = true;
    try {
      return await fn();
    } finally {
      this.locked = false;
    }
  }

  async pendingBatch(meta: { chain: string; contract: Address }) {
    const b = this.batches.find((x) => x.status === "pending" && x.chain === meta.chain && x.contract === meta.contract);
    return b ? { ...b } : null;
  }

  async openBatch(max: number, meta: { chain: string; contract: Address }) {
    const todo = (await this.ready())
      .sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime() || (a.id < b.id ? -1 : 1))
      .slice(0, max);
    if (!todo.length) return null;
    const m = buildMerkle(todo.map((r) => r.digest));
    const batch: BatchRow = {
      id: this.batches.length + 1,
      root: m.root,
      count: todo.length,
      fromTime: todo[0]!.issuedAt,
      toTime: todo[todo.length - 1]!.issuedAt,
      status: "pending",
      txHash: null,
      anchoredAt: null,
      ...meta,
    };
    this.batches.push(batch);
    todo.forEach((r, i) => Object.assign(r, { batchId: batch.id, proof: m.proofs[i] }));
    return { ...batch };
  }

  async setBatchTx(batchId: number, txHash: Hex) {
    this.batches[batchId - 1]!.txHash = txHash;
  }

  async markAnchored(batchId: number, at: Date) {
    Object.assign(this.batches[batchId - 1]!, { status: "anchored", anchoredAt: at });
  }

  async unbatchedCount() {
    return (await this.ready()).length;
  }

  async close() {}
}

/** A receipt is ready when it waits on no payment, or its payment has settled (same database). */
const READY = "and (r.awaiting_payment is null or exists (select 1 from x402_payments p where p.id = r.awaiting_payment and p.status = 'settled'))";

/** Shared by every replica: one advisory lock key for the anchor leader (any constant unused elsewhere). */
const ANCHOR_LOCK = 727_101;

type BatchDb = { id: string; root: string; count: number; from_time: Date; to_time: Date; status: BatchRow["status"]; tx_hash: string | null; anchored_at: Date | null; chain: string; contract: string };
const batchOf = (r: BatchDb): BatchRow => ({
  id: Number(r.id),
  root: r.root as Hex,
  count: r.count,
  fromTime: r.from_time,
  toTime: r.to_time,
  status: r.status,
  txHash: r.tx_hash as Hex | null,
  anchoredAt: r.anchored_at,
  chain: r.chain,
  contract: r.contract as Address,
});

export class PgReceiptStore implements ReceiptStore {
  private pool: pg.Pool;

  constructor(databaseUrl: string) {
    // Small: one bulk insert per flush and one anchor tick an hour.
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    // An idle client's connection dying (a Postgres restart) must not become an uncaught exception.
    this.pool.on("error", (e) => this.onError(e));
  }

  onError: (e: Error) => void = () => {};

  async insert(rows: StoredReceipt[]) {
    if (!rows.length) return;
    await this.pool.query(
      `insert into receipts (id, digest, message, signature, signer, issued_at, awaiting_payment)
       select * from unnest($1::text[], $2::text[], $3::jsonb[], $4::text[], $5::text[], $6::timestamptz[], $7::uuid[])
       on conflict (id) do nothing`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.digest),
        rows.map((r) => JSON.stringify(r.message)),
        rows.map((r) => r.signature),
        rows.map((r) => r.signer),
        rows.map((r) => r.issuedAt),
        rows.map((r) => r.awaitingPayment),
      ],
    );
  }

  async get(id: string): Promise<ReceiptRecord | null> {
    const { rows } = await this.pool.query(
      `select r.id, r.digest, r.message, r.signature, r.signer, r.issued_at, r.proof, r.awaiting_payment,
              b.id as b_id, b.root, b.count, b.from_time, b.to_time, b.status, b.tx_hash, b.anchored_at, b.chain, b.contract
         from receipts r left join receipt_batches b on b.id = r.batch_id where r.id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      digest: r.digest,
      message: r.message,
      signature: r.signature,
      signer: r.signer,
      issuedAt: r.issued_at,
      awaitingPayment: r.awaiting_payment,
      proof: r.proof,
      batch: r.b_id === null ? null : batchOf({ ...r, id: r.b_id }),
    };
  }

  async withAnchorLock<T>(fn: () => Promise<T>) {
    const c = await this.pool.connect();
    // Held for a whole tick (minutes, waiting on chain): a dropped connection meanwhile must not crash
    // the process. The lock dies with the connection; the tick's next query fails and is retried.
    let broken: Error | undefined;
    const onErr = (e: Error) => {
      broken = e;
      this.onError(e);
    };
    c.on("error", onErr);
    try {
      const { rows } = await c.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [ANCHOR_LOCK]);
      if (!rows[0]!.ok) return undefined;
      try {
        return await fn();
      } finally {
        await c.query("select pg_advisory_unlock($1)", [ANCHOR_LOCK]).catch(() => {});
      }
    } finally {
      c.off("error", onErr);
      c.release(broken);
    }
  }

  async pendingBatch(meta: { chain: string; contract: Address }) {
    const { rows } = await this.pool.query<BatchDb>("select * from receipt_batches where status = 'pending' and chain = $1 and contract = $2 order by id limit 1", [meta.chain, meta.contract]);
    return rows[0] ? batchOf(rows[0]) : null;
  }

  async openBatch(max: number, meta: { chain: string; contract: Address }) {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const { rows } = await c.query<{ id: string; digest: Hex; issued_at: Date }>(
        `select r.id, r.digest, r.issued_at from receipts r
          where r.batch_id is null ${READY}
          order by r.issued_at, r.id limit $1 for update of r skip locked`,
        [max],
      );
      if (!rows.length) {
        await c.query("rollback");
        return null;
      }
      const m = buildMerkle(rows.map((r) => r.digest));
      const b = await c.query<BatchDb>(
        `insert into receipt_batches (root, count, from_time, to_time, status, chain, contract)
         values ($1, $2, $3, $4, 'pending', $5, $6) returning *`,
        [m.root, rows.length, rows[0]!.issued_at, rows[rows.length - 1]!.issued_at, meta.chain, meta.contract],
      );
      const batch = batchOf(b.rows[0]!);
      await c.query(
        `update receipts r set batch_id = $1, proof = u.proof
           from unnest($2::text[], $3::jsonb[]) as u(id, proof) where r.id = u.id`,
        [batch.id, rows.map((r) => r.id), m.proofs.map((p) => JSON.stringify(p))],
      );
      await c.query("commit");
      return batch;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async setBatchTx(batchId: number, txHash: Hex) {
    await this.pool.query("update receipt_batches set tx_hash = $2 where id = $1", [batchId, txHash]);
  }

  async markAnchored(batchId: number, at: Date) {
    await this.pool.query("update receipt_batches set status = 'anchored', anchored_at = $2 where id = $1", [batchId, at]);
  }

  async unbatchedCount() {
    const { rows } = await this.pool.query<{ n: string }>(`select count(*) as n from receipts r where r.batch_id is null ${READY}`);
    return Number(rows[0]!.n);
  }

  async close() {
    await this.pool.end();
  }
}
