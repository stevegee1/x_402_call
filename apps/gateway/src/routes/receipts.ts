import { Hono } from "hono";
import { isMainnet } from "../config";
import type { AppDeps, AppEnv } from "../context";
import { RECEIPT_TYPES, receiptDomain } from "../receipts/receipt";
import { clientIp, WindowLimiter } from "./limits";

/**
 * GET /v1/receipts/{id}: a receipt, its signature, and once anchored the Merkle proof and the Base
 * transaction that commits to it. Free and unauthenticated: the id (128 random bits) is the
 * capability, and it only reaches the buyer, in the X-Receipt-Id header of the response they paid for.
 */
export function receiptRoutes(d: AppDeps) {
  const r = new Hono<AppEnv>();
  const limiter = new WindowLimiter(120, 60_000);

  r.get("/v1/receipts/:id", async (c) => {
    c.header("cache-control", "no-store");
    const rc = d.receipts;
    if (!rc) return c.json({ error: "receipts_disabled", message: "This server does not issue receipts." }, 404);
    if (!limiter.hit(clientIp(c, d.cfg.CLIENT_IP_HEADER))) return c.json({ error: "rate_limited", message: "Too many requests from your network. Wait a minute." }, 429);
    const id = c.req.param("id");
    if (!/^rcpt_[0-9a-f]{32}$/.test(id)) return c.json({ error: "not_found" }, 404);
    const rec = await rc.issuer.get(id);
    if (!rec) return c.json({ error: "not_found" }, 404);

    const chainId = rc.issuer.opts.chainId;
    const explorer = isMainnet(d.cfg) ? "https://basescan.org" : "https://sepolia.basescan.org";
    const b = rec.batch;
    const anchor = !rc.anchorContract
      ? { status: "not_anchored", detail: "This server signs receipts but does not anchor them on chain." }
      : !b
        ? { status: "queued", detail: `Joins the next batch; batches are anchored every ${d.cfg.RECEIPT_ANCHOR_INTERVAL_MINUTES} minutes.`, contract: rc.anchorContract, chain: d.cfg.X402_NETWORK }
        : {
            status: b.status === "anchored" ? "anchored" : "submitted",
            root: b.root,
            proof: rec.proof,
            batch: { id: b.id, count: b.count, from: b.fromTime.toISOString(), to: b.toTime.toISOString() },
            tx_hash: b.txHash,
            anchored_at: b.anchoredAt?.toISOString() ?? null,
            contract: b.contract,
            chain: b.chain,
            explorer: b.txHash ? `${explorer}/tx/${b.txHash}` : null,
            verify: "ReceiptAnchor.verify(root, digest, proof) returns true",
          };
    // A receipt for an async x402 payment says "pending": show where that payment stands now.
    const pay = rec.message.paymentStatus === "pending" ? await d.store.getPayment(rec.message.paymentRef).catch(() => null) : null;
    return c.json({
      id: rec.id,
      ...(rec.message.paymentStatus === "pending" ? { payment: { id: rec.message.paymentRef, status: pay?.status ?? "unknown", tx_hash: pay?.txHash ?? null, anchored_only_if_settled: true } } : {}),
      receipt: rec.message,
      digest: rec.digest,
      signature: rec.signature,
      signer: rec.signer,
      eip712: { domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt" },
      seller: d.sellerIdentity
        ? { agent_registry: d.sellerIdentity.agentRegistry, agent_id: d.sellerIdentity.agentId, signer_is_agent_wallet: rc.agentWallet.status === "match" ? true : rc.agentWallet.status === "mismatch" ? false : null }
        : null,
      anchor,
      docs: `${d.cfg.PUBLIC_BASE_URL}/docs#receipts`,
    });
  });

  return r;
}
