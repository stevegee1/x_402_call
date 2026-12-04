import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Chain, type Hex, type LocalAccount } from "viem";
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
}

export function viemAnchorChain(o: { network: string; chain: Chain; rpcUrl: string; contract: Address; account: LocalAccount; waitTimeoutMs?: number }): AnchorChain {
  const transport = http(o.rpcUrl, { timeout: 15_000 });
  const pub = createPublicClient({ chain: o.chain, transport });
  const wallet = createWalletClient({ chain: o.chain, transport, account: o.account });
  return {
    chain: o.network,
    contract: o.contract,
    anchoredAt: (root) => pub.readContract({ address: o.contract, abi: RECEIPT_ANCHOR_ABI, functionName: "anchoredAt", args: [root] }),
    submit: (b) =>
      wallet.writeContract({
        address: o.contract,
        abi: RECEIPT_ANCHOR_ABI,
        functionName: "anchor",
        args: [b.root, BigInt(b.count), BigInt(Math.floor(b.fromTime.getTime() / 1000)), BigInt(Math.floor(b.toTime.getTime() / 1000))],
      }),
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
 */
export class ReceiptAnchorer {
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running: Promise<void> | null = null;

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
    const already = await this.chain.anchoredAt(b.root);
    if (already > 0n) return this.confirmed(b, already, "found");
    const earlier = b.txHash;
    const hash = await this.chain.submit(b);
    await this.store.setBatchTx(b.id, hash);
    this.log.info({ batch: b.id, root: b.root, count: b.count, tx: hash }, "receipt batch sent for anchoring");
    const outcome = await this.chain.wait(hash);
    if (outcome === "timeout") {
      this.metrics.inc("receipt_anchor_batches_total", { result: "timeout" });
      return false;
    }
    // Reverted: most likely AlreadyAnchored (an earlier send landed first). The contract decides.
    const at = await this.chain.anchoredAt(b.root);
    if (at > 0n) {
      // Reverted because an earlier send landed: link the transaction that actually anchored it.
      if (outcome === "reverted" && earlier) await this.store.setBatchTx(b.id, earlier);
      return this.confirmed(b, at, outcome === "success" ? "sent" : "found");
    }
    this.metrics.inc("receipt_anchor_batches_total", { result: "reverted" });
    this.log.error({ batch: b.id, root: b.root, tx: hash }, "receipt anchor reverted and the root is not on chain (publisher key? gas?)");
    return false;
  }

  private async confirmed(b: BatchRow, at: bigint, how: "sent" | "found") {
    await this.store.markAnchored(b.id, new Date(Number(at) * 1000));
    this.metrics.inc("receipt_anchor_batches_total", { result: how });
    this.metrics.inc("receipts_anchored_total", {}, b.count);
    return true;
  }
}
