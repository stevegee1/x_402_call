import { createHash } from "node:crypto";
import { hashTypedData, recoverTypedDataAddress, type Address, type Hex, type LocalAccount } from "viem";

/**
 * Purchase receipts (docs/receipts.md).
 *
 * Every paid response the gateway delivers carries a receipt: what was bought (path and query), a
 * SHA-256 of the exact bytes served, who paid on which rail, how much, and when. It is EIP-712 typed
 * data signed by the seller's receipt key, which is the payment wallet of our ERC-8004 agent
 * (SELLER_AGENT_ID), so anyone can check the signer against the Identity Registry's getAgentWallet.
 *
 * ERC-8004 does not define a receipt: it defines the agent identity that signs this one. The
 * receipt's EIP-712 digest is also the leaf that the hourly anchor commits to on Base
 * (contracts/src/ReceiptAnchor.sol), so a receipt can later be proved unchanged since anchor time.
 */

export const RECEIPT_DOMAIN_NAME = "AIRivets Receipt";
export const RECEIPT_DOMAIN_VERSION = "1";

export const RECEIPT_TYPES = {
  Receipt: [
    { name: "id", type: "string" },
    { name: "sellerAgentId", type: "uint256" },
    { name: "resource", type: "string" },
    { name: "responseHash", type: "bytes32" },
    { name: "rail", type: "string" },
    { name: "payer", type: "string" },
    { name: "paymentRef", type: "string" },
    { name: "amount", type: "uint256" },
    { name: "unit", type: "string" },
    { name: "paymentStatus", type: "string" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

export type Rail = "credits" | "x402" | "session";
/** GBP_MICROS: credits, millionths of a pound. USDC_ATOMIC: x402 and sessions, 6-decimal USDC units. */
export type Unit = "GBP_MICROS" | "USDC_ATOMIC";
/**
 * paid: the money had moved when the data went out (credits debit, session spend, settled x402).
 * pending: an async x402 payment, served before it settled. Such a receipt is anchored only once its
 * payment settles, and /v1/receipts shows the payment's live status; one whose payment fails is
 * never anchored.
 */
export type PaymentStatus = "paid" | "pending";

export interface ReceiptMessage {
  /** rcpt_ + 32 hex: unguessable, so the id alone is the capability to fetch the receipt. */
  id: string;
  /** Our ERC-8004 agent id; 0 when SELLER_AGENT_ID is not set. */
  sellerAgentId: bigint;
  /** Path and query that was served. */
  resource: string;
  /** SHA-256 of the response body bytes, as delivered. */
  responseHash: Hex;
  rail: Rail;
  /** Credits: the account id. x402: the payer wallet (lowercase). Session: the session id (= the x402 payment that bought it). */
  payer: string;
  /** Credits: the request id in the usage journal. x402: the payment id. Session: the session id. */
  paymentRef: string;
  amount: bigint;
  unit: Unit;
  paymentStatus: PaymentStatus;
  /** Unix seconds. */
  issuedAt: bigint;
}

export interface SignedReceipt {
  message: ReceiptMessage;
  digest: Hex;
  signature: Hex;
  signer: Address;
}

export const chainIdOf = (network: string) => Number(network.split(":")[1]);

export const receiptDomain = (chainId: number) => ({ name: RECEIPT_DOMAIN_NAME, version: RECEIPT_DOMAIN_VERSION, chainId }) as const;

export const sha256Hex = (bytes: ArrayBuffer | Uint8Array): Hex => `0x${createHash("sha256").update(new Uint8Array(bytes)).digest("hex")}`;

export function receiptDigest(m: ReceiptMessage, chainId: number): Hex {
  return hashTypedData({ domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt", message: m });
}

/**
 * Signs the EIP-712 digest directly: the same signature signTypedData produces (it hashes, then
 * signs the hash), without hashing the typed data twice (about 0.5 ms saved per paid call).
 */
export async function signReceipt(account: LocalAccount, m: ReceiptMessage, chainId: number): Promise<SignedReceipt> {
  if (!account.sign) throw new Error("the receipt signer must be a local key account (it signs the EIP-712 digest directly)");
  const digest = receiptDigest(m, chainId);
  const signature = await account.sign({ hash: digest });
  return { message: m, digest, signature, signer: account.address };
}

/** The address that signed this receipt (compare it with the agent's wallet on the Identity Registry). */
export function recoverReceiptSigner(m: ReceiptMessage, signature: Hex, chainId: number): Promise<Address> {
  return recoverTypedDataAddress({ domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt", message: m, signature });
}

/** The message as JSON (integers as decimal strings), as served in headers and by /v1/receipts. */
export interface ReceiptJson {
  id: string;
  sellerAgentId: string;
  resource: string;
  responseHash: Hex;
  rail: Rail;
  payer: string;
  paymentRef: string;
  amount: string;
  unit: Unit;
  paymentStatus: PaymentStatus;
  issuedAt: string;
}

export const toJson = (m: ReceiptMessage): ReceiptJson => ({ ...m, sellerAgentId: m.sellerAgentId.toString(), amount: m.amount.toString(), issuedAt: m.issuedAt.toString() });
export const fromJson = (j: ReceiptJson): ReceiptMessage => ({ ...j, sellerAgentId: BigInt(j.sellerAgentId), amount: BigInt(j.amount), issuedAt: BigInt(j.issuedAt) });

/**
 * X-Receipt: base64url of {"v":1,"receipt":{…},"signature":"0x…","signer":"0x…","chainId":…}.
 * Everything needed to verify the signature offline, with no call back to us.
 */
export function encodeReceiptHeader(r: SignedReceipt, chainId: number): string {
  return Buffer.from(JSON.stringify({ v: 1, receipt: toJson(r.message), signature: r.signature, signer: r.signer, chainId })).toString("base64url");
}

export function decodeReceiptHeader(h: string): { receipt: ReceiptMessage; signature: Hex; signer: Address; chainId: number } {
  const o = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { v: number; receipt: ReceiptJson; signature: Hex; signer: Address; chainId: number };
  if (o.v !== 1) throw new Error(`unknown receipt version ${o.v}`);
  return { receipt: fromJson(o.receipt), signature: o.signature, signer: o.signer, chainId: o.chainId };
}
