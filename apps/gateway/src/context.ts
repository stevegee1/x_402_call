import type { x402ResourceServer } from "@x402/core/server";
import type { Config } from "./config";
import type { CreditsService } from "./credits/service";
import type { CustomerAccounts } from "./customers/service";
import type { FxService } from "./ledger/fx";
import type { Logger } from "./logger";
import type { Metrics } from "./metrics";
import type { TierResolver } from "./identity/tiers";
import type { ExposureCaps, FailurePolicy } from "./store/types";
import type { FailoverFacilitator } from "./payments/facilitator";
import type { SanctionsScreen } from "./payments/sanctions";
import type { Settler } from "./payments/settlement";
import type { SessionManager } from "./sessions/manager";
import type { RequirementsCache } from "./payments/x402";
import type { Catalog } from "./platform/catalog";
import type { Resolution } from "./platform/product";
import type { CreditAccount, Store } from "./store/types";
import type { Charge, ReceiptIssuer } from "./receipts/issuer";

export interface AppDeps {
  cfg: Config;
  log: Logger;
  metrics: Metrics;
  store: Store;
  /** The products this gateway hosts (maritime, …). */
  catalog: Catalog;
  credits: CreditsService;
  /** Browser sign-up/sign-in for credit accounts; undefined disables the account pages. */
  customers?: CustomerAccounts;
  resourceServer: x402ResourceServer;
  requirements: RequirementsCache;
  facilitator: FailoverFacilitator;
  settler: Settler;
  /** Global caps on served-but-unsettled value; enforced by Store.admitPayment. */
  exposureCaps: ExposureCaps;
  /** What a served-early payment that fails for good costs its payer; see payments/exposure.ts. */
  failurePolicy: FailurePolicy;
  /** ERC-8004 buyer tiers; undefined when ERC8004_ENABLED=false (every payer is "unknown"). */
  identity?: TierResolver;
  /** Our ERC-8004 seller identity, advertised to buyers. */
  sellerIdentity?: { agentRegistry: string; agentId: string };
  sanctions: SanctionsScreen;
  fx: FxService;
  /** x402 sessions; undefined when SESSIONS_ENABLED=false. */
  sessions?: SessionManager;
  /** Purchase receipts; undefined when RECEIPT_SIGNER_KEY is not set. */
  receipts?: Receipts;
  startedAt: number;
}

export interface Receipts {
  issuer: ReceiptIssuer;
  /** ReceiptAnchor on X402_NETWORK; undefined when receipts are not anchored. */
  anchorContract?: `0x${string}`;
  /**
   * Whether the signer is SELLER_AGENT_ID's wallet on the ERC-8004 Identity Registry: checked once at
   * boot (and never blocks it). "unchecked" when there is no agent id or no RPC.
   */
  agentWallet: { status: "match" | "mismatch" | "unchecked" | "error"; wallet?: string };
}

export type AppEnv = {
  Variables: {
    requestId: string;
    /** Set by billing after the product resolved the request: scope + product-owned state. */
    resolution: Resolution<unknown>;
    account: CreditAccount;
    /** Set by billing for x402 payments, before the handler runs. */
    payment: { id: string; payer: string };
    /** Set by billing once a credits or session charge stands (the handler succeeded). */
    charge: Charge;
  };
};
