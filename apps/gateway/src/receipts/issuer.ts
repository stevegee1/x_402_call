import { randomBytes } from "node:crypto";
import type { LocalAccount } from "viem";
import type { Logger } from "../logger";
import type { Metrics } from "../metrics";
import { sha256Hex, signReceipt, toJson, type PaymentStatus, type Rail, type ReceiptMessage, type SignedReceipt, type Unit } from "./receipt";
import type { ReceiptRecord, ReceiptStore, StoredReceipt } from "./store";

/** What the billing layer charged for one delivered response. */
export interface Charge {
  rail: Rail;
  payer: string;
  paymentRef: string;
  amount: bigint;
  unit: Unit;
  paymentStatus: PaymentStatus;
}

export interface IssuerOptions {
  chainId: number;
  sellerAgentId: bigint;
  /** Receipts are written in bulk this often, off the request path (sessions read at memory speed). */
  flushMs: number;
  /** Flush early once this many are waiting. */
  flushAt: number;
  /**
   * Most receipts held while the store is unreachable. Past it the oldest are dropped from the
   * write queue (counted in receipts_dropped_total): their signed headers stay valid offline, they
   * are just never anchored. The bound keeps a long outage from exhausting memory.
   */
  maxQueued: number;
}

/**
 * Signs a receipt for every delivered paid response and queues it for the store. Signing is local
 * (no network): about a millisecond. A crash loses at most one flush interval of queued receipts
 * from the anchor; the buyer still holds each one, signed, in its X-Receipt header.
 */
export class ReceiptIssuer {
  private queue: StoredReceipt[] = [];
  private timer?: NodeJS.Timeout;
  private flushing: Promise<void> | null = null;
  /** Ids in the write in flight: they are not dropped by the overflow guard (they are being written). */
  private writing = new Set<string>();

  constructor(
    private readonly store: ReceiptStore,
    private readonly account: LocalAccount,
    readonly opts: IssuerOptions,
    private readonly log: Logger,
    private readonly metrics: Metrics,
  ) {}

  get signer() {
    return this.account.address;
  }

  async issue(resource: string, body: ArrayBuffer, charge: Charge, nowMs = Date.now()): Promise<SignedReceipt> {
    const message: ReceiptMessage = {
      id: `rcpt_${randomBytes(16).toString("hex")}`,
      sellerAgentId: this.opts.sellerAgentId,
      resource,
      responseHash: sha256Hex(body),
      ...charge,
      issuedAt: BigInt(Math.floor(nowMs / 1000)),
    };
    const signed = await signReceipt(this.account, message, this.opts.chainId);
    this.queue.push({ id: message.id, digest: signed.digest, message: toJson(message), signature: signed.signature, signer: signed.signer, issuedAt: new Date(Number(message.issuedAt) * 1000), awaitingPayment: charge.paymentStatus === "pending" ? charge.paymentRef : null });
    if (this.queue.length > this.opts.maxQueued) {
      // Oldest first, skipping rows the write in flight is already sending.
      let excess = this.queue.length - this.opts.maxQueued;
      const dropped: StoredReceipt[] = [];
      this.queue = this.queue.filter((r) => {
        if (excess > 0 && !this.writing.has(r.id)) {
          excess--;
          dropped.push(r);
          return false;
        }
        return true;
      });
      // When the oldest rows are mid-write, newer ones go instead (the row just issued always can).
      if (dropped.length) {
        this.metrics.inc("receipts_dropped_total", {}, dropped.length);
        this.log.error({ dropped: dropped.length }, "receipt queue full (store unreachable?): oldest receipts will not be anchored");
      }
    }
    this.metrics.inc("receipts_issued_total", { rail: charge.rail });
    if (this.queue.length >= this.opts.flushAt) void this.flush();
    return signed;
  }

  /** A stored receipt, or one still waiting to be written (not yet in a batch either way). */
  async get(id: string): Promise<ReceiptRecord | null> {
    const queued = this.queue.find((r) => r.id === id);
    if (queued) return { ...queued, batch: null, proof: null };
    return this.store.get(id);
  }

  start() {
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs);
    this.timer.unref?.();
  }

  /** Writes everything queued. One write at a time; a failed write keeps its rows for the next. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      try {
        while (this.queue.length) {
          const rows = this.queue.slice(0, 1000);
          for (const r of rows) this.writing.add(r.id);
          try {
            await this.store.insert(rows);
          } catch (e) {
            this.writing.clear();
            this.metrics.inc("receipts_write_errors_total");
            this.log.warn({ err: e, queued: this.queue.length }, "receipt write failed; retrying next flush");
            return;
          }
          // By id, not position: the overflow guard in issue() may have trimmed the front meanwhile.
          const written = new Set(rows.map((r) => r.id));
          this.queue = this.queue.filter((r) => !written.has(r.id));
          this.writing.clear();
        }
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  /** Stops the timer and writes what is queued (call before the store closes). */
  async stop() {
    clearInterval(this.timer);
    await this.flush();
  }

  queued() {
    return this.queue.length;
  }
}
