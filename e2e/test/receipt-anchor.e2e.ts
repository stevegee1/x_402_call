/**
 * The receipt anchorer against a real node: a send stuck in the mempool is waited for, then replaced
 * on its own nonce with higher fees, and the replacement is what the batch links. Its own anvil with
 * automine off (the shared stack's chain must keep mining for the payment scenarios).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, type Abi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../apps/gateway/src/logger";
import { Metrics } from "../../apps/gateway/src/metrics";
import { RECEIPT_ANCHOR_ABI, ReceiptAnchorer, viemAnchorChain, type AnchorChain } from "../../apps/gateway/src/receipts/anchor";
import { ReceiptIssuer } from "../../apps/gateway/src/receipts/issuer";
import { MemoryReceiptStore } from "../../apps/gateway/src/receipts/store";
import { clients, startAnvil, type Anvil } from "../src/chain";
import { ROOT } from "../src/proc";

const artifact = JSON.parse(readFileSync(join(ROOT, "contracts/out/ReceiptAnchor.sol/ReceiptAnchor.json"), "utf8")) as { abi: Abi; bytecode: { object: Hex } };

describe("receipt anchoring on a real node: stuck sends", () => {
  let anvil: Anvil;
  let c: ReturnType<typeof clients>;
  let chain: AnchorChain;
  let contract: Address;
  const signer = privateKeyToAccount(generatePrivateKey());

  beforeAll(async () => {
    anvil = await startAnvil();
    c = clients(anvil.rpcUrl);
    await c.test.setBalance({ address: signer.address, value: 10n ** 18n });
    const hash = await c.deployer.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [signer.address] });
    contract = (await c.public.waitForTransactionReceipt({ hash })).contractAddress!;
    chain = viemAnchorChain({ network: "eip155:84532", chain: baseSepolia, rpcUrl: anvil.rpcUrl, contract, account: signer, waitTimeoutMs: 1_500 });
    await c.test.setAutomine(false); // from here, nothing mines until the test says so
  });
  afterAll(async () => {
    await anvil?.service.stop();
  });

  it("waits for a pending send, replaces it on the same nonce with higher fees, links the replacement, and the proof verifies on chain", async () => {
    const store = new MemoryReceiptStore();
    const metrics = new Metrics();
    const log = createLogger((process.env.E2E_LOG as never) ?? "silent");
    const issuer = new ReceiptIssuer(store, signer, { chainId: 84532, sellerAgentId: 0n, flushMs: 60_000, flushAt: 1_000, maxQueued: 1_000 }, log, metrics);
    const charge = { rail: "credits", payer: "acct_1", paymentRef: "req", amount: 1n, unit: "GBP_MICROS", paymentStatus: "paid" } as const;
    const issued = [];
    for (let i = 0; i < 3; i++) issued.push(await issuer.issue(`/v1/x?i=${i}`, new TextEncoder().encode(`{"i":${i}}`).buffer as ArrayBuffer, charge));
    const anchorer = new ReceiptAnchorer(store, chain, { intervalMs: 3_600_000, batchMax: 100, batchesPerTick: 1, replaceAfterTicks: 2 }, log, metrics, () => issuer.flush());

    await anchorer.tick(); // sent; never mined
    const tx1 = store.batches[0]!.txHash!;
    expect(await chain.txState(tx1)).toBe("pending");

    await anchorer.tick(); // waited, not sent again behind it
    expect(store.batches[0]!.txHash).toBe(tx1);
    expect(await c.public.getTransactionCount({ address: signer.address, blockTag: "pending" })).toBe(1);

    await anchorer.tick(); // still stuck: replaced
    const tx2 = store.batches[0]!.txHash!;
    expect(tx2).not.toBe(tx1);
    const [t1, t2] = [await c.public.getTransaction({ hash: tx1 }).catch(() => null), await c.public.getTransaction({ hash: tx2 })];
    expect(t1, "the node dropped the replaced send").toBeNull();
    expect(t2.nonce).toBe(0);
    expect(t2.maxFeePerGas! > 0n).toBe(true);
    expect(metrics.get("receipt_anchor_batches_total", { result: "replaced" })).toBe(1);

    await c.test.mine({ blocks: 1 });
    expect(await chain.txState(tx2)).toBe("succeeded");
    expect(await chain.txState(tx1)).toBe("unknown");

    await anchorer.tick(); // found on chain
    const b = store.batches[0]!;
    expect(b).toMatchObject({ status: "anchored", txHash: tx2 });
    const pub = createPublicClient({ chain: baseSepolia, transport: http(anvil.rpcUrl) });
    for (const r of issued) {
      const rec = (await store.get(r.message.id))!;
      expect(await pub.readContract({ address: contract, abi: RECEIPT_ANCHOR_ABI, functionName: "verify", args: [b.root, r.digest, rec.proof!] })).toBe(true);
    }
  });
});
