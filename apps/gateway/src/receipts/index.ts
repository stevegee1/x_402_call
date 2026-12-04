import { createPublicClient, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { isMainnet, type Config } from "../config";
import type { Receipts } from "../context";
import { createAgentRegistry } from "../identity/erc8004";
import type { Logger } from "../logger";
import type { Metrics } from "../metrics";
import { RECEIPT_ANCHOR_ABI, ReceiptAnchorer, viemAnchorChain } from "./anchor";
import { ReceiptIssuer } from "./issuer";
import { chainIdOf } from "./receipt";
import { MemoryReceiptStore, PgReceiptStore, type ReceiptStore } from "./store";
import type { Store } from "../store/types";

/**
 * Builds purchase receipts from config (undefined when RECEIPT_SIGNER_KEY is unset). Nothing here
 * blocks boot on the chain: the agent-wallet and publisher checks run in the background and report
 * through the log, metrics and /v1/receipts/{id}.
 */
export function createReceipts(cfg: Config, log: Logger, metrics: Metrics, identityRegistry: Address, payments: Pick<Store, "getPayment">) {
  if (!cfg.RECEIPT_SIGNER_KEY) return undefined;
  const account = privateKeyToAccount(cfg.RECEIPT_SIGNER_KEY as Hex);
  let store: ReceiptStore;
  if (cfg.DATABASE_URL) {
    const pg = new PgReceiptStore(cfg.DATABASE_URL);
    pg.onError = (e) => log.warn({ err: e }, "receipt store connection error");
    store = pg;
  } else store = new MemoryReceiptStore(async (id) => (await payments.getPayment(id))?.status === "settled");
  const issuer = new ReceiptIssuer(
    store,
    account,
    { chainId: chainIdOf(cfg.X402_NETWORK), sellerAgentId: BigInt(cfg.SELLER_AGENT_ID ?? "0"), flushMs: 1_000, flushAt: 500, maxQueued: 100_000 },
    log,
    metrics,
  );
  const chain = isMainnet(cfg) ? base : baseSepolia;
  const contract = cfg.RECEIPT_ANCHOR_ADDRESS ? getAddress(cfg.RECEIPT_ANCHOR_ADDRESS) : undefined;
  const receipts: Receipts = { issuer, anchorContract: contract, agentWallet: { status: "unchecked" } };
  const anchorer =
    contract && cfg.BASE_RPC_URL
      ? new ReceiptAnchorer(
          store,
          viemAnchorChain({ network: cfg.X402_NETWORK, chain, rpcUrl: cfg.BASE_RPC_URL, contract, account }),
          { intervalMs: cfg.RECEIPT_ANCHOR_INTERVAL_MINUTES * 60_000, batchMax: cfg.RECEIPT_BATCH_MAX, batchesPerTick: 10 },
          log,
          metrics,
          () => issuer.flush(),
        )
      : undefined;

  async function checkChain() {
    if (!cfg.BASE_RPC_URL) return;
    const client = createPublicClient({ chain, transport: http(cfg.BASE_RPC_URL, { timeout: 10_000 }) });
    if (cfg.SELLER_AGENT_ID) {
      try {
        const wallet = await createAgentRegistry(client, { identity: identityRegistry, reputation: identityRegistry }).agentWallet(BigInt(cfg.SELLER_AGENT_ID));
        receipts.agentWallet = { status: getAddress(wallet) === account.address ? "match" : "mismatch", wallet };
      } catch (e) {
        receipts.agentWallet = { status: "error" };
        log.warn({ err: e }, "could not read our ERC-8004 agent wallet; receipts are still signed");
      }
      if (receipts.agentWallet.status === "mismatch")
        log.error({ signer: account.address, agentWallet: receipts.agentWallet.wallet, agentId: cfg.SELLER_AGENT_ID }, "receipt signer is not our ERC-8004 agent wallet: buyers can't tie receipts to the agent");
    }
    if (contract) {
      const publisher = await client.readContract({ address: contract, abi: RECEIPT_ANCHOR_ABI, functionName: "publisher" }).catch(() => null);
      if (publisher && getAddress(publisher) !== account.address) log.error({ publisher, signer: account.address }, "ReceiptAnchor publisher is not the receipt signer: every anchor will revert");
    }
  }

  return {
    receipts,
    start() {
      issuer.start();
      anchorer?.start();
      void checkChain();
      log.info({ signer: account.address, anchor: contract ?? null, intervalMinutes: cfg.RECEIPT_ANCHOR_INTERVAL_MINUTES }, "purchase receipts enabled");
    },
    /** Call once the HTTP server has drained: writes every queued receipt, then closes. */
    async stop() {
      anchorer?.stop();
      await issuer.stop();
      await store.close();
    },
  };
}
