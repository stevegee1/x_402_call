import { createPublicClient, createWalletClient, http, parseAbi, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Chain, type Hex, type LocalAccount, type PublicClient } from "viem";
import type { Logger } from "../logger";
import type { Metrics } from "../metrics";
import type { BatchRow, ReceiptStore } from "./store";

export const RECEIPT_ANCHOR_ABI = parseAbi([
  "function anchor(bytes32 root, uint256 count, uint64 fromTime, uint64 toTime)",
  "function anchoredAt(bytes32 root) view returns (uint256)",
  "function verify(bytes32 root, bytes32 digest, bytes32[] proof) view returns (bool)",
  "function publisher() view returns (address)",
]);

/** The chain side of anchoring; a seam for tests. */
export interface AnchorChain {
  chain: string;
  contract: Address;
  /** Block timestamp the root was anchored at (unix seconds), 0n if never. */
  anchoredAt(root: Hex): Promise<bigint>;
  submit(b: Pick<BatchRow, "root" | "count" | "fromTime" | "toTime">): Promise<Hex>;
  /** "timeout": still unknown; the next tick asks the contract instead of trusting this tx. */
  wait(hash: Hex): Promise<"success" | "reverted" | "timeout">;
  /**
   * Where an earlier send stands: mined (succeeded or reverted), still in the mempool, or unknown to
   * the node (dropped, replaced, never seen). Throws on an RPC failure: a flaky node must never look
   * like a dropped transaction, or we would send again behind one that is still pending.
   */
  txState(hash: Hex): Promise<TxState>;
  /**
   * Sends anchor(b) again on the nonce of `hash` with higher fees, replacing it in the mempool. For
   * a send stuck behind a fee spike: without it, the stuck nonce blocks every later anchor.
   */
  replace(hash: Hex, b: Pick<BatchRow, "root" | "count" | "fromTime" | "toTime">): Promise<Hex>;
}

export type TxState = "succeeded" | "reverted" | "pending" | "unknown";

/** viem's two "not found" errors mean "not mined" and "not known"; any other error is the RPC's and is thrown. */
export async function txStateOf(pub: Pick<PublicClient, "getTransactionReceipt" | "getTransaction">, hash: Hex): Promise<TxState> {
  try {
    const r = await pub.getTransactionReceipt({ hash });
    return r.status === "success" ? "succeeded" : "reverted";
  } catch (e) {
    if (!(e instanceof TransactionReceiptNotFoundError)) throw e;
  }
  try {
    const tx = await pub.getTransaction({ hash });
    // Mined between the two calls: let the next tick read its receipt rather than call it pending for ever.
    return tx.blockNumber === null ? "pending" : "unknown";
  } catch (e) {
    if (e instanceof TransactionNotFoundError) return "unknown";
    throw e;
  }
}

/** Replacement fees: at least 30% over the stuck send (nodes require 10%+) and at least today's market. */
export function replacementFees(stuck: { maxFeePerGas?: bigint | null; maxPriorityFeePerGas?: bigint | null; gasPrice?: bigint | null }, market: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) {
  const bump = (x: bigint) => (x * 13n) / 10n + 1n;
  const max = (...xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a));
  const prevTip = stuck.maxPriorityFeePerGas ?? stuck.gasPrice ?? 0n;
  const prevMax = stuck.maxFeePerGas ?? stuck.gasPrice ?? 0n;
  const maxPriorityFeePerGas = max(bump(prevTip), market.maxPriorityFeePerGas);
  return { maxPriorityFeePerGas, maxFeePerGas: max(bump(prevMax), market.maxFeePerGas, maxPriorityFeePerGas) };
}

const anchorArgs = (b: Pick<BatchRow, "root" | "count" | "fromTime" | "toTime">) => [b.root, BigInt(b.count), BigInt(Math.floor(b.fromTime.getTime() / 1000)), BigInt(Math.floor(b.toTime.getTime() / 1000))] as const;

export function viemAnchorChain(o: { network: string; chain: Chain; rpcUrl: string; contract: Address; account: LocalAccount; waitTimeoutMs?: number }): AnchorChain {
  const transport = http(o.rpcUrl, { timeout: 15_000 });
  const pub = createPublicClient({ chain: o.chain, transport });
  const wallet = createWalletClient({ chain: o.chain, transport, account: o.account });
  return {
    chain: o.network,
    contract: o.contract,
    anchoredAt: (root) => pub.readContract({ address: o.contract, abi: RECEIPT_ANCHOR_ABI, functionName: "anchoredAt", args: [root] }),
    submit: (b) => wallet.writeContract({ address: o.contract, abi: RECEIPT_ANCHOR_ABI, functionName: "anchor", args: anchorArgs(b) }),
    txState: (hash) => txStateOf(pub, hash),
    async replace(hash, b) {
      const [stuck, market] = await Promise.all([pub.getTransaction({ hash }), pub.estimateFeesPerGas()]);
      // The stuck send's gas limit, not a fresh estimate: the node estimates against pending state,
      // where the stuck send has already anchored this root, so estimating reverts (AlreadyAnchored)
      // and the replacement would never go out (caught by e2e/test/receipt-anchor.e2e.ts).
      return wallet.writeContract({ address: o.contract, abi: RECEIPT_ANCHOR_ABI, functionName: "anchor", args: anchorArgs(b), nonce: stuck.nonce, gas: stuck.gas, ...replacementFees(stuck, market) });
    },
    async wait(hash) {
      try {
        const r = await pub.waitForTransactionReceipt({ hash, timeout: o.waitTimeoutMs ?? 120_000 });
        return r.status === "success" ? "success" : "reverted";
      } catch {
        return "timeout";
      }
    },
  };
}

export interface AnchorOptions {
  intervalMs: number;
  /** Receipts per batch (one transaction each). */
  batchMax: number;
  /** Batches per tick, so a backlog drains without one tick running for ever. */
  batchesPerTick: number;
  /** Ticks a send may sit in the mempool before it is replaced with higher fees (default 2). */
  replaceAfterTicks?: number;
}

/**
 * Posts a Merkle root of the receipts issued since the last anchor to ReceiptAnchor, once an
 * interval, on one replica at a time (ReceiptStore.withAnchorLock).
 *
 * Crash safety: the batch (root and every proof) is committed before any transaction is sent, and
 * the chain, not our own record, decides whether a root is anchored. A tick that finds a pending
 * batch first asks anchoredAt(root): if a previous tick's transaction landed, it is marked anchored
 * without sending again; if not, it is sent again. A duplicate that lands second reverts with
 * AlreadyAnchored (a little gas, never a second record).
 *
 * A send still in the mempool is waited for, not sent again (a second send would only queue behind
 * it on the next nonce). After replaceAfterTicks ticks it is replaced on the same nonce with higher
 * fees, so a fee spike can't block anchoring for ever. Whichever send lands, the batch links the
 * transaction that actually anchored it.
 */
export class ReceiptAnchorer {
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  /** Consecutive ticks each batch's last send has sat in the mempool (this process). */
  private stuck = new Map<number, number>();
  /** Every hash sent per batch (this process), to link whichever one anchored it. */
  private sent = new Map<number, Hex[]>();

  constructor(
    private readonly store: ReceiptStore,
    private readonly chain: AnchorChain,
    private readonly opts: AnchorOptions,
    private readonly log: Logger,
    private readonly metrics: Metrics,
    private readonly beforeTick: () => Promise<void> = async () => {},
  ) {}

  start() {
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs);
    // Soon after boot too, so a batch left pending by a restart is finished without waiting an hour.
    this.first = setTimeout(() => void this.tick(), 30_000);
    this.timer.unref?.();
    this.first.unref?.();
  }

  /**
   * Stops scheduling. A tick in flight is not awaited (it may be waiting minutes on the chain): it is
   * crash-safe by design, and the next process finishes its batch.
   */
  stop() {
    clearInterval(this.timer);
    clearTimeout(this.first);
  }

  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        await this.beforeTick(); // the issuer's queue reaches the store before we batch it
        const led = await this.store.withAnchorLock(() => this.drain());
        if (led === undefined) this.metrics.inc("receipt_anchor_ticks_total", { result: "not_leader" });
      } catch (e) {
        this.metrics.inc("receipt_anchor_ticks_total", { result: "error" });
        this.log.error({ err: e }, "receipt anchor tick failed; retrying next interval");
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async drain() {
    const meta = { chain: this.chain.chain, contract: this.chain.contract };
    for (let i = 0; i < this.opts.batchesPerTick; i++) {
      const b = (await this.store.pendingBatch(meta)) ?? (await this.store.openBatch(this.opts.batchMax, meta));
      if (!b) break;
      if (!(await this.anchor(b))) break; // unknown or failed: the next tick re-checks this batch first
    }
    this.metrics.set("receipts_unbatched", await this.store.unbatchedCount());
    this.metrics.inc("receipt_anchor_ticks_total", { result: "ok" });
  }

  /** True once the root is confirmed on chain. */
  private async anchor(b: BatchRow): Promise<boolean> {
    const candidates = () => [...new Set([...(b.txHash ? [b.txHash] : []), ...(this.sent.get(b.id) ?? [])])];
    const already = await this.chain.anchoredAt(b.root);
    if (already > 0n) return this.confirmed(b, already, "found", candidates());

    let hash: Hex;
    if (b.txHash && (await this.chain.txState(b.txHash)) === "pending") {
      const ticks = (this.stuck.get(b.id) ?? 0) + 1;
      this.stuck.set(b.id, ticks);
      if (ticks < (this.opts.replaceAfterTicks ?? 2)) {
        this.metrics.inc("receipt_anchor_batches_total", { result: "still_pending" });
        this.log.warn({ batch: b.id, tx: b.txHash, ticks }, "receipt anchor still in the mempool; waiting, not sending again");
        return false;
      }
      this.metrics.inc("receipt_anchor_batches_total", { result: "replaced" });
      this.log.error({ batch: b.id, tx: b.txHash, ticks }, "receipt anchor stuck in the mempool; replacing it with higher fees");
      hash = await this.chain.replace(b.txHash, b);
    } else {
      hash = await this.chain.submit(b);
    }
    this.stuck.delete(b.id);
    this.sent.set(b.id, [...(this.sent.get(b.id) ?? []), hash]);
    await this.store.setBatchTx(b.id, hash);
    this.log.info({ batch: b.id, root: b.root, count: b.count, tx: hash }, "receipt batch sent for anchoring");
    const outcome = await this.chain.wait(hash);
    if (outcome === "timeout") {
      this.metrics.inc("receipt_anchor_batches_total", { result: "timeout" });
      return false;
    }
    // Reverted: most likely AlreadyAnchored (an earlier send landed first). The contract decides.
    const at = await this.chain.anchoredAt(b.root);
    if (at > 0n) return outcome === "success" ? this.confirmed(b, at, "sent", []) : this.confirmed(b, at, "found", candidates());
    this.metrics.inc("receipt_anchor_batches_total", { result: "reverted" });
    this.log.error({ batch: b.id, root: b.root, tx: hash }, "receipt anchor reverted and the root is not on chain (publisher key? gas?)");
    return false;
  }

  /**
   * Marks the batch anchored. Found (landed by an earlier or replaced send): link the transaction
   * that succeeded, not merely the last one sent. Best effort: the anchor itself is what matters.
   */
  private async confirmed(b: BatchRow, at: bigint, how: "sent" | "found", candidates: Hex[]) {
    if (how === "found" && candidates.length) {
      try {
        for (const h of candidates) {
          if ((await this.chain.txState(h)) === "succeeded") {
            await this.store.setBatchTx(b.id, h);
            break;
          }
        }
      } catch (e) {
        this.log.warn({ err: e, batch: b.id }, "could not look up which transaction anchored the batch; keeping the last one sent");
      }
    }
    await this.store.markAnchored(b.id, new Date(Number(at) * 1000));
    this.stuck.delete(b.id);
    this.sent.delete(b.id);
    this.metrics.inc("receipt_anchor_batches_total", { result: how });
    this.metrics.inc("receipts_anchored_total", {}, b.count);
    return true;
  }
}
