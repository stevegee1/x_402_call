import { randomBytes } from "node:crypto";
import { TrafficSimulator } from "@mx/ais";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { verifyTypedData, type Address, type Hex } from "viem";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import type { AppDeps } from "../src/context";
import type { CheckoutGateway, CheckoutRequest, WebhookResult } from "../src/credits/checkout";
import { CreditsService } from "../src/credits/service";
import { FixedFx } from "../src/ledger/fx";
import { createLogger } from "../src/logger";
import { Metrics } from "../src/metrics";
import { exposureCaps, failurePolicy } from "../src/payments/exposure";
import { FailoverFacilitator } from "../src/payments/facilitator";
import { SanctionsService } from "../src/payments/sanctions";
import { Settler } from "../src/payments/settlement";
import { CustomerAccounts, type CustomerPolicy } from "../src/customers/service";
import { createResourceServer, RequirementsCache } from "../src/payments/x402";
import { Catalog } from "../src/platform/catalog";
import type { Product } from "../src/platform/product";
import { MaritimeProduct } from "../src/products/maritime";
import { SnapshotEngine } from "../src/products/maritime/snapshot/engine";
import { WorldState } from "../src/products/maritime/snapshot/state";
import { MemoryStore } from "../src/store/memory";
import { SessionManager, type SessionOptions } from "../src/sessions/manager";
import { SessionsProduct } from "../src/sessions/product";
import { privateKeyToAccount } from "viem/accounts";
import { ReceiptIssuer } from "../src/receipts/issuer";
import { chainIdOf } from "../src/receipts/receipt";
import { MemoryReceiptStore, type ReceiptStore } from "../src/receipts/store";

export const BASE_URL = "http://gw.test";
export const PAY_TO = "0x1111111111111111111111111111111111111111";
export const ADMIN_TOKEN = "test-admin-token-0123456789abcdef";

/**
 * Facilitator double that performs real EIP-3009 signature verification (so client/server wire
 * compatibility is genuinely exercised) but fakes balances and on-chain settlement.
 */
export class FakeFacilitator implements FacilitatorClient {
  usedNonces = new Set<string>();
  settled: string[] = [];
  down = false;
  settleFails?: string;
  /** Throw from settle (a timeout or dropped connection): the outcome is unknown to the gateway. */
  settleThrows?: string;
  /**
   * Broadcast, then give up waiting for the receipt: the nonce IS spent (the tx mines) but the
   * answer is @x402/evm's `{ success: false, errorReason: "settlement_pending", transaction }`.
   */
  settlePendingAfterBroadcast?: boolean;
  /** Called inside settle before it answers (a slow chain): lets a test act mid-settlement. */
  onSettle?: () => void | Promise<void>;
  /** Fail this many settles with this reason, then behave normally (a flaky facilitator). */
  flaky?: { times: number; reason: string };
  settleCalls = 0;

  constructor(private readonly networks: string[]) {}

  async getSupported(): Promise<SupportedResponse> {
    return { kinds: this.networks.map((network) => ({ x402Version: 2, scheme: "exact", network: network as `${string}:${string}` })), extensions: [], signers: {} };
  }

  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    if (this.down) throw new Error("ECONNREFUSED");
    const p = payload.payload as { signature: Hex; authorization: { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex } };
    const a = p.authorization;
    const ok = await verifyTypedData({
      address: a.from,
      domain: { name: String(req.extra.name), version: String(req.extra.version), chainId: Number(req.network.split(":")[1]), verifyingContract: req.asset as Address },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
      signature: p.signature,
    });
    if (!ok) return { isValid: false, invalidReason: "invalid_exact_evm_payload_signature", payer: a.from };
    if (a.to.toLowerCase() !== req.payTo.toLowerCase() || BigInt(a.value) < BigInt(req.amount)) return { isValid: false, invalidReason: "invalid_exact_evm_payload_value", payer: a.from };
    if (this.usedNonces.has(a.nonce)) return { isValid: false, invalidReason: "invalid_exact_evm_nonce_used", payer: a.from };
    return { isValid: true, payer: a.from };
  }

  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    if (this.down) throw new Error("ECONNREFUSED");
    const a = (payload.payload as { authorization: { from: string; nonce: string } }).authorization;
    this.settleCalls++;
    if (this.settleThrows) throw new Error(this.settleThrows);
    await this.onSettle?.();
    if (this.settleFails) return { success: false, errorReason: this.settleFails, transaction: "", network: req.network };
    if (this.flaky && this.flaky.times > 0) {
      this.flaky.times--;
      return { success: false, errorReason: this.flaky.reason, transaction: "", network: req.network };
    }
    if (this.usedNonces.has(a.nonce)) return { success: false, errorReason: "invalid_exact_evm_nonce_used", transaction: "", network: req.network };
    this.usedNonces.add(a.nonce);
    if (this.settlePendingAfterBroadcast) {
      const tx = `0x${randomBytes(32).toString("hex")}`;
      this.settled.push(tx);
      return { success: false, errorReason: "settlement_pending", transaction: tx, network: req.network, payer: a.from };
    }
    const tx = `0x${randomBytes(32).toString("hex")}`;
    this.settled.push(tx);
    return { success: true, transaction: tx, network: req.network, payer: a.from };
  }
}

export class FakeCheckout implements CheckoutGateway {
  created: CheckoutRequest[] = [];
  next?: WebhookResult;
  async createCheckout(r: CheckoutRequest) {
    this.created.push(r);
    return { id: `cs_test_${this.created.length}`, url: `https://checkout.stripe.test/${this.created.length}` };
  }
  async parseWebhook(_raw: string, sig: string): Promise<WebhookResult> {
    if (sig !== "valid") throw new Error("bad signature");
    return this.next ?? { type: "ignored", eventType: "none" };
  }
}

export interface TestEnv {
  app: ReturnType<typeof createApp>;
  deps: AppDeps;
  store: MemoryStore;
  facilitator: FakeFacilitator;
  checkout: FakeCheckout;
  world: WorldState;
  engine: SnapshotEngine;
  maritime: MaritimeProduct;
  fetch: typeof fetch;
}

export interface TestEnvOptions {
  /** Extra products hosted next to maritime (kernel tests use a fake product). */
  products?: Product[];
  /** Maritime feed health (readiness tests). */
  feedConnected?: () => boolean;
  /** ERC-8004 tier resolver (identity tests). */
  identity?: AppDeps["identity"];
  sellerIdentity?: AppDeps["sellerIdentity"];
  /** x402 sessions: true for defaults, or options to override. Timers are not started (tests flush explicitly). */
  sessions?: boolean | Partial<SessionOptions>;
  /** On-chain EIP-3009 nonce check used to resolve indeterminate settlements (production requires one). */
  checker?: import("../src/payments/onchain").AuthorizationChecker;
  /** Customer sign-in policy (session lifetime, lockout). */
  customerPolicy?: CustomerPolicy;
  /** Purchase receipts signed by RECEIPT_TEST_KEY into a MemoryReceiptStore (no timers: tests flush). */
  receipts?: boolean | { anchorContract?: `0x${string}`; store?: ReceiptStore };
}

/** Anvil's first dev key: a public test key, never funded on a real chain. */
export const RECEIPT_TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

export const SESSION_SECRET = "test-session-secret-0123456789abcdef0123";

export async function createTestEnv(overrides: Partial<Record<keyof Config, string>> = {}, opts: TestEnvOptions = {}): Promise<TestEnv> {
  const cfg = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: BASE_URL,
    PAY_TO,
    ADMIN_TOKEN,
    LOG_LEVEL: "silent",
    FACILITATOR: "url",
    FACILITATOR_URL: "http://facilitator.test",
    ...overrides,
  });
  const log = createLogger("silent");
  const metrics = new Metrics();
  const store = new MemoryStore();
  const world = new WorldState();
  const sim = new TrafficSimulator({ vesselsPerRegion: 30, seed: 3, darkFraction: 0 });
  for (const e of sim.allStatics()) world.apply(e);
  for (let i = 0; i < 60; i++) for (const e of sim.step(1_000)) world.apply(e);
  const engine = new SnapshotEngine(world, cfg.SNAPSHOT_INTERVAL_MS);
  const maritime = new MaritimeProduct({ engine, store, feedConnected: opts.feedConnected ?? (() => true), snapshotIntervalMs: cfg.SNAPSHOT_INTERVAL_MS });
  const sessions = opts.sessions
    ? new SessionManager(
        store,
        { secret: SESSION_SECRET, ttlMs: 3_600_000, leaseAtomic: 250_000n, flushMs: 1_000, graceMs: 120_000, ...(opts.sessions === true ? {} : opts.sessions) },
        log,
        metrics,
      )
    : undefined;
  const catalog = new Catalog([maritime, ...(opts.products ?? []), ...(sessions ? [new SessionsProduct(sessions, store)] : [])]);

  const facilitator = new FakeFacilitator([cfg.X402_NETWORK]);
  const failover = new FailoverFacilitator(facilitator, undefined, undefined, { windowMs: 30_000, minCalls: 3, failureRate: 0.5, slowCallMs: 5_000, openMs: 60_000 });
  const resourceServer = createResourceServer(failover, cfg.X402_NETWORK);
  await resourceServer.initialize();
  const requirements = new RequirementsCache(resourceServer, { payTo: PAY_TO, network: cfg.X402_NETWORK, maxTimeoutSeconds: cfg.MAX_TIMEOUT_SECONDS });
  const settler = new Settler(store, resourceServer, log, metrics, opts.checker, 500, async () => {}); // instant inline retries
  const checkout = new FakeCheckout();
  const sanctions = new SanctionsService({ failClosed: false });
  const credits = new CreditsService(store, checkout, { publicBaseUrl: BASE_URL, keyEnv: "test" });
  const deps: AppDeps = {
    cfg,
    log,
    metrics,
    store,
    catalog,
    credits,
    customers: new CustomerAccounts(store, credits, "test", opts.customerPolicy),
    resourceServer,
    requirements,
    facilitator: failover,
    settler,
    exposureCaps: exposureCaps(cfg),
    failurePolicy: failurePolicy(cfg),
    identity: opts.identity,
    sellerIdentity: opts.sellerIdentity,
    sanctions,
    fx: new FixedFx(0.8),
    sessions,
    receipts: opts.receipts
      ? {
          issuer: new ReceiptIssuer(
            (opts.receipts !== true && opts.receipts.store) || new MemoryReceiptStore(async (id) => (await store.getPayment(id))?.status === "settled"),
            privateKeyToAccount(RECEIPT_TEST_KEY),
            { chainId: chainIdOf(cfg.X402_NETWORK), sellerAgentId: BigInt(opts.sellerIdentity?.agentId ?? "0"), flushMs: 1_000, flushAt: 500, maxQueued: 100_000 },
            log,
            metrics,
          ),
          anchorContract: opts.receipts === true ? undefined : opts.receipts.anchorContract,
          agentWallet: { status: "unchecked" },
        }
      : undefined,
    startedAt: Date.now(),
  };
  const app = createApp(deps);
  const f = ((input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init))) as typeof fetch;
  return { app, deps, store, facilitator, checkout, world, engine, maritime, fetch: f };
}

/** A chain view backed by the fake facilitator's spent nonces: how production resolves unknown outcomes. */
export const chainOf = (f: FakeFacilitator) => ({ isUsed: async (_asset: string, _from: string, nonce: string) => f.usedNonces.has(nonce) });

