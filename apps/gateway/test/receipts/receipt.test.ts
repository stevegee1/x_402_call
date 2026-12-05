import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { hashTypedData, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  decodeReceiptHeader,
  encodeReceiptHeader,
  receiptDigest,
  receiptDomain,
  RECEIPT_TYPES,
  recoverReceiptSigner,
  sha256Hex,
  signReceipt,
  type ReceiptMessage,
} from "../../src/receipts/receipt";
import { buildMerkle } from "../../src/receipts/store";
import { RECEIPT_TEST_KEY } from "../helpers";

const account = privateKeyToAccount(RECEIPT_TEST_KEY);
const CHAIN = 84532;
const msg = (over: Partial<ReceiptMessage> = {}): ReceiptMessage => ({
  id: "rcpt_00112233445566778899aabbccddeeff",
  sellerAgentId: 42n,
  resource: "/v1/trading/carbon_intensity_regional/history?region=london",
  responseHash: sha256Hex(new TextEncoder().encode('{"ok":true}')),
  rail: "credits",
  payer: "acct_123",
  paymentRef: "req-1",
  amount: 42_000n,
  unit: "GBP_MICROS",
  paymentStatus: "paid",
  issuedAt: 1_800_000_000n,
  ...over,
});

describe("receipt signing", () => {
  it("signs EIP-712 typed data that any wallet library recovers to the signer", async () => {
    const r = await signReceipt(account, msg(), CHAIN);
    expect(r.signer).toBe(account.address);
    expect(await recoverReceiptSigner(r.message, r.signature, CHAIN)).toBe(account.address);
    expect(r.digest).toBe(hashTypedData({ domain: receiptDomain(CHAIN), types: RECEIPT_TYPES, primaryType: "Receipt", message: msg() }));
  });

  it("signs the digest once and still matches signTypedData byte for byte", async () => {
    const r = await signReceipt(account, msg(), CHAIN);
    expect(r.signature).toBe(await account.signTypedData({ domain: receiptDomain(CHAIN), types: RECEIPT_TYPES, primaryType: "Receipt", message: msg() }));
  });

  it("every field is covered: changing any one breaks the signature", async () => {
    const r = await signReceipt(account, msg(), CHAIN);
    const changes: Partial<ReceiptMessage>[] = [
      { id: "rcpt_ffffffffffffffffffffffffffffffff" },
      { sellerAgentId: 43n },
      { resource: "/v1/trading/carbon_intensity_regional/history?region=wales" },
      { responseHash: sha256Hex(new TextEncoder().encode('{"ok":false}')) },
      { rail: "x402" },
      { payer: "acct_124" },
      { paymentRef: "req-2" },
      { amount: 1n },
      { unit: "USDC_ATOMIC" },
      { paymentStatus: "pending" },
      { issuedAt: 1_800_000_001n },
    ];
    expect(changes).toHaveLength(RECEIPT_TYPES.Receipt.length);
    for (const c of changes) expect(await recoverReceiptSigner(msg(c), r.signature, CHAIN), JSON.stringify(c, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toBe(account.address);
  });

  it("is bound to its chain: a Base Sepolia receipt does not verify as a Base mainnet one", async () => {
    const r = await signReceipt(account, msg(), CHAIN);
    expect(receiptDigest(msg(), 8453)).not.toBe(r.digest);
    expect(await recoverReceiptSigner(r.message, r.signature, 8453)).not.toBe(account.address);
  });

  it("the X-Receipt header round-trips everything needed to verify offline", async () => {
    const r = await signReceipt(account, msg(), CHAIN);
    const h = encodeReceiptHeader(r, CHAIN);
    expect(h).toMatch(/^[A-Za-z0-9_-]+$/); // header-safe
    expect(h.length).toBeLessThan(2048);
    const back = decodeReceiptHeader(h);
    expect(back).toEqual({ receipt: msg(), signature: r.signature, signer: account.address, chainId: CHAIN });
    expect(await recoverReceiptSigner(back.receipt, back.signature, back.chainId)).toBe(account.address);
  });

  it("refuses a header version it does not know", () => {
    expect(() => decodeReceiptHeader(Buffer.from(JSON.stringify({ v: 2 })).toString("base64url"))).toThrow("unknown receipt version 2");
  });
});

describe("Merkle batches", () => {
  // The same fixture as contracts/test/ReceiptAnchor.t.sol: if the library or the contract's hashing
  // drifts, one side of this pair fails.
  const SOL = {
    root: "0x7cfa63c44a6aca5fe423a79c6d9ebf032fba0d0856e1a8fb5d8364fe71dee276",
    d1: "0xece8194c29abcf513f1ccf94e92bfd579d4dd7a31dc9659a447f02daf29fe2a4",
    p1: ["0x5d62471f312993ae8c5df86a0b4d3b6f5b43eef68d3b8b1bdd64d3ba48aaf60e"],
  };
  const digests = [1, 2, 3].map((i) => keccak256(toHex(`receipt-${i}`)));
  /** ReceiptAnchor.verify, line for line: double-hashed leaf, sorted pairs. */
  const verifyLikeContract = (root: Hex, digest: Hex, proof: Hex[]) => {
    const enc = (a: Hex, b: Hex) => keccak256(`0x${a.slice(2)}${b.slice(2)}`);
    let h = keccak256(keccak256(`0x${digest.slice(2)}`));
    for (const p of proof) h = BigInt(h) < BigInt(p) ? enc(h, p) : enc(p, h);
    return h === root;
  };

  it("matches the fixture the Solidity test verifies on chain", () => {
    const m = buildMerkle(digests);
    expect(m.root).toBe(SOL.root);
    expect(digests[1]).toBe(SOL.d1);
    expect(m.proofs[1]).toEqual(SOL.p1);
  });


  it.each([1, 2, 3, 7, 64, 257])("every proof in a batch of %i verifies, and only for its own digest", (n) => {
    const ds = Array.from({ length: n }, (_, i) => keccak256(toHex(`r${n}-${i}`)));
    const m = buildMerkle(ds);
    const lib = StandardMerkleTree.of(
      ds.map((d) => [d]),
      ["bytes32"],
    );
    expect(m.root).toBe(lib.root);
    ds.forEach((d, i) => {
      expect(verifyLikeContract(m.root, d, m.proofs[i]!)).toBe(true);
      expect(StandardMerkleTree.verify(m.root, ["bytes32"], [d], m.proofs[i]!)).toBe(true);
      expect(m.proofs[i]).toEqual(lib.getProof(i));
    });
    if (n > 1) expect(verifyLikeContract(m.root, ds[0]!, m.proofs[1]!)).toBe(false);
  });
});
