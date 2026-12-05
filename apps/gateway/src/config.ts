import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const address = z.string().regex(/^0x[a-fA-F0-9]{40}$/, "must be a 0x EVM address");
const addressList = z
  .string()
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(address));

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().default(8080),
    PUBLIC_BASE_URL: z.string().url().default("http://localhost:8080"),
    LOG_LEVEL: z.string().default("info"),

    // x402
    X402_NETWORK: z.enum(["eip155:8453", "eip155:84532"]).default("eip155:84532"),
    PAY_TO: address,
    FACILITATOR: z.enum(["x402org", "cdp", "url"]).default("x402org"),
    FACILITATOR_URL: z.string().url().optional(),
    /** Bearer token for a self-hosted facilitator (apps/facilitator AUTH_TOKEN), primary or fallback. */
    FACILITATOR_AUTH_TOKEN: z.string().min(24).optional(),
    CDP_API_KEY_ID: z.string().optional(),
    CDP_API_KEY_SECRET: z.string().optional(),
    FALLBACK_FACILITATOR_URL: z.string().url().optional(),
    FALLBACK_FACILITATOR_AUTH_TOKEN: z.string().min(24).optional(),
    FACILITATOR_TIMEOUT_MS: z.coerce.number().int().default(3_000),
    /**
     * Max settlements in flight at the facilitator per replica (0 = no cap). Unset: 2 for the public
     * x402.org testnet facilitator (it fails a share of simultaneous settlements), 16 otherwise.
     */
    SETTLE_MAX_CONCURRENCY: z.coerce.number().int().min(0).max(256).optional(),
    SETTLEMENT_MODE: z.enum(["async", "sync"]).default("async"),
    EXPOSURE_CAP_USD: z.coerce.number().default(25),
    EXPOSURE_CAP_PER_PAYER_USD: z.coerce.number().default(1),
    /** How long a served-early payment that failed for good keeps counting against the caps. */
    EXPOSURE_FAILED_HOLD_HOURS: z.coerce.number().positive().default(24),
    /** How long its payer is settled before being served. At least the hold. */
    ASYNC_DEMOTE_AFTER_FAILURE_DAYS: z.coerce.number().positive().default(30),
    MAX_TIMEOUT_SECONDS: z.coerce.number().int().default(120),
    BASE_RPC_URL: z.string().url().optional(),

    // Data plane
    DATA_SOURCE: z.enum(["nats", "simulator"]).default("simulator"),
    NATS_URL: z.string().default("nats://localhost:4222"),
    SNAPSHOT_INTERVAL_MS: z.coerce.number().int().default(250),

    // Grid carbon product (NESO country forecast). Off unless enabled.
    GRID_ENABLED: bool.default("false"),
    GRID_SOURCE_URL: z.string().url().default("https://api.neso.energy"),
    GRID_POLL_MS: z.coerce.number().int().min(60_000).default(600_000),
    /**
     * Where Grid reads from. "neso": polls NESO itself (no history). "store": the version store
     * that ingest-env fills, followed in memory, which adds point-in-time history (architecture.md §6).
     */
    GRID_SOURCE: z.enum(["neso", "store"]).default("neso"),
    /** How much version history Grid keeps in memory (days); older history reads go to Postgres. */
    GRID_HISTORY_MEMORY_DAYS: z.coerce.number().int().min(1).max(31).default(7),

    /** Trading feed (every NESO and Elexon series in the version store, with point-in-time history). Off unless enabled. */
    TRADING_ENABLED: bool.default("false"),
    /** Site intelligence (reports on our UK data-centre sites from the version store). Off unless enabled. */
    SITES_ENABLED: bool.default("false"),
    /**
     * Live TwinCAT scheduler demo at /demo/twincat (examples/twincat-carbon-scheduler). The page buys
     * the forecast through the real credits rail with this house key, so every refresh is billed and
     * metered like a customer's. Unset (or empty): the demo is off and its routes 404.
     */
    DEMO_CREDITS_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^mk_(live|test)_/, "must be a credits API key (mk_live_… or mk_test_…)").optional()),
    /** Seconds a bought forecast is reused per region before the demo buys again (also never across a half-hour). */
    DEMO_CACHE_SECONDS: z.coerce.number().int().min(60).max(1800).default(600),
    /** Most the demo may spend per UTC day, per replica (GBP). Past it, visitors see the last bought data. */
    DEMO_DAILY_BUDGET_GBP: z.coerce.number().min(0).max(100).default(2),

    // x402 sessions (architecture.md §6.4): prepay once, then read from memory. Off unless enabled.
    SESSIONS_ENABLED: bool.default("false"),
    /** HMAC key for session tokens; identical on every replica. Rotating it invalidates live sessions. */
    SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 chars").optional(),
    SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(60),
    /** Balance one replica leases at a time: bounds what a crash strands until expiry. */
    SESSION_LEASE_USD: z.coerce.number().positive().max(5).default(0.25),
    SESSION_FLUSH_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
    SESSION_CLOSE_GRACE_MS: z.coerce.number().int().min(10_000).default(120_000),

    // Persistence (unset => in-memory store, dev only)
    DATABASE_URL: z.string().optional(),

    // Fiat credits
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),

    // Ops
    /**
     * The one header the edge proxy sets (and overwrites) with the client's IP, used for per-IP
     * rate limits. Railway: x-real-ip. Behind Cloudflare: cf-connecting-ip. Never trust a header
     * your edge doesn't overwrite, or clients choose their own rate-limit bucket.
     */
    CLIENT_IP_HEADER: z.enum(["x-real-ip", "cf-connecting-ip", "x-forwarded-for-first", "x-forwarded-for-last"]).default("x-real-ip"),
    ADMIN_TOKEN: z.string().min(24, "ADMIN_TOKEN must be at least 24 chars").optional(),
    /**
     * Bearer token for /metrics (a Prometheus scraper's credential, so it can be rotated without
     * touching the admin token). Unset: ADMIN_TOKEN guards it. Neither set (development): open.
     */
    METRICS_TOKEN: z.string().min(24, "METRICS_TOKEN must be at least 24 chars").optional(),
    /** Incoming webhook (Slack-style) for operator alerts: a product degraded for PRODUCT_ALERT_AFTER_MS. */
    // An empty value (a variable cleared in the dashboard) means "no webhook", not a boot failure.
    ALERT_WEBHOOK_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
    PRODUCT_ALERT_AFTER_MS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().default(300_000)),
    /** "fixed" values every payment at FX_FALLBACK_USDC_GBP: hermetic tests only, refused in production. */
    FX_PROVIDER: z.enum(["coinbase", "fixed"]).default("coinbase"),
    FX_FALLBACK_USDC_GBP: z.coerce.number().positive().default(0.75),
    SANCTIONS_DENYLIST_PATH: z.string().optional(),
    CHAINALYSIS_API_KEY: z.string().optional(),
    SANCTIONS_FAIL_CLOSED: bool.default("false"),

    // ERC-8004 buyer identity (loosen-only: a tier can raise a payer's exposure cap, never lower it).
    ERC8004_ENABLED: bool.default("false"),
    /** Override the canonical registries for X402_NETWORK (see identity/registries.ts). */
    ERC8004_IDENTITY_REGISTRY: address.optional(),
    ERC8004_REPUTATION_REGISTRY: address.optional(),
    /** Comma-separated reviewer addresses whose feedback counts. Empty: nobody reaches "trusted". */
    ERC8004_TRUSTED_REVIEWERS: addressList.default(""),
    /** Optional tag1 filter for reputation (e.g. "quality"); empty counts every tag. */
    ERC8004_REPUTATION_TAG: z.string().default(""),
    ERC8004_TRUSTED_MIN_FEEDBACK: z.coerce.number().int().positive().default(3),
    /** Minimum mean feedback value, on the reviewers' own scale (e.g. 0-100). */
    ERC8004_TRUSTED_MIN_SCORE: z.coerce.number().default(80),
    ERC8004_LOOKUP_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
    EXPOSURE_CAP_PER_PAYER_IDENTIFIED_USD: z.coerce.number().default(2),
    EXPOSURE_CAP_PER_PAYER_TRUSTED_USD: z.coerce.number().default(5),
    /** Our own ERC-8004 agent id as a seller, advertised in 402 responses and on /. */
    SELLER_AGENT_ID: z.string().regex(/^\d+$/, "must be a decimal agent id").optional(),

    // Purchase receipts (docs/receipts.md). Off unless a signer key is set.
    /**
     * Private key that signs every receipt (EIP-712). A dedicated hot key, never PAY_TO's (refused):
     * register its address as SELLER_AGENT_ID's agent wallet on the ERC-8004 Identity Registry so
     * buyers can tie receipts to our identity. It also sends the anchor transactions, so with
     * RECEIPT_ANCHOR_ADDRESS set it needs a little ETH on Base.
     */
    RECEIPT_SIGNER_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte private key").optional()),
    /** ReceiptAnchor contract (contracts/src/ReceiptAnchor.sol) whose publisher is the signer. Unset: receipts are signed and stored, not anchored. */
    RECEIPT_ANCHOR_ADDRESS: z.preprocess((v) => (v === "" ? undefined : v), address.optional()),
    /**
     * Receipts for every read paid from an x402 session. Off by default: session reads are the
     * memory-speed path, and a signature costs about 1 ms of CPU per read. The session purchase
     * itself always gets a receipt (it is an x402 payment).
     */
    RECEIPT_SESSION_READS: bool.default("false"),
    RECEIPT_ANCHOR_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
    /** Receipts per anchored batch (one transaction each); a backlog drains several batches per tick. */
    RECEIPT_BATCH_MAX: z.coerce.number().int().min(1).max(50_000).default(10_000),
  })
  .superRefine((c, ctx) => {
    // Loosen-only: unknown <= identified <= trusted <= the global cap, which no tier can raise.
    const tiers = [c.EXPOSURE_CAP_PER_PAYER_USD, c.EXPOSURE_CAP_PER_PAYER_IDENTIFIED_USD, c.EXPOSURE_CAP_PER_PAYER_TRUSTED_USD, c.EXPOSURE_CAP_USD];
    if (tiers.some((v, i) => i > 0 && v < tiers[i - 1]!))
      ctx.addIssue({
        code: "custom",
        path: ["EXPOSURE_CAP_PER_PAYER_IDENTIFIED_USD"],
        message: "per-payer caps must satisfy unknown <= identified <= trusted <= EXPOSURE_CAP_USD (tiers only loosen)",
      });
    if (c.ASYNC_DEMOTE_AFTER_FAILURE_DAYS * 24 < c.EXPOSURE_FAILED_HOLD_HOURS)
      ctx.addIssue({ code: "custom", path: ["ASYNC_DEMOTE_AFTER_FAILURE_DAYS"], message: "must be at least EXPOSURE_FAILED_HOLD_HOURS" });
    if (c.RECEIPT_SIGNER_KEY && /^0x[0-9a-fA-F]{64}$/.test(c.RECEIPT_SIGNER_KEY) && privateKeyToAccount(c.RECEIPT_SIGNER_KEY as `0x${string}`).address.toLowerCase() === c.PAY_TO.toLowerCase())
      ctx.addIssue({ code: "custom", path: ["RECEIPT_SIGNER_KEY"], message: "must not be PAY_TO's key: the revenue wallet's key would sit hot on every replica" });
    if (c.RECEIPT_ANCHOR_ADDRESS && !c.RECEIPT_SIGNER_KEY) ctx.addIssue({ code: "custom", path: ["RECEIPT_ANCHOR_ADDRESS"], message: "anchoring needs RECEIPT_SIGNER_KEY (the contract's publisher)" });
    if (c.RECEIPT_ANCHOR_ADDRESS && !c.BASE_RPC_URL) ctx.addIssue({ code: "custom", path: ["BASE_RPC_URL"], message: "required when RECEIPT_ANCHOR_ADDRESS is set" });
    if (c.ERC8004_ENABLED && !c.BASE_RPC_URL) ctx.addIssue({ code: "custom", path: ["BASE_RPC_URL"], message: "required when ERC8004_ENABLED=true" });
    if (c.FACILITATOR === "url" && !c.FACILITATOR_URL) ctx.addIssue({ code: "custom", path: ["FACILITATOR_URL"], message: "required when FACILITATOR=url" });
    if (c.FACILITATOR === "cdp" && !(c.CDP_API_KEY_ID && c.CDP_API_KEY_SECRET))
      ctx.addIssue({ code: "custom", path: ["CDP_API_KEY_ID"], message: "CDP credentials required when FACILITATOR=cdp" });
    if (c.GRID_ENABLED && c.GRID_SOURCE === "store" && !c.DATABASE_URL)
      ctx.addIssue({ code: "custom", path: ["GRID_SOURCE"], message: "store needs DATABASE_URL (the version store is in Postgres)" });
    if (c.TRADING_ENABLED && !c.DATABASE_URL)
      ctx.addIssue({ code: "custom", path: ["TRADING_ENABLED"], message: "the trading feed needs DATABASE_URL (it reads the version store in Postgres)" });
    if (c.SITES_ENABLED && !c.DATABASE_URL)
      ctx.addIssue({ code: "custom", path: ["SITES_ENABLED"], message: "site intelligence needs DATABASE_URL (it reads the version store in Postgres)" });
    if (c.DEMO_CREDITS_KEY && !c.TRADING_ENABLED)
      ctx.addIssue({ code: "custom", path: ["DEMO_CREDITS_KEY"], message: "the TwinCAT demo buys from the trading feed: set TRADING_ENABLED=true" });
    if (c.SESSIONS_ENABLED && !c.SESSION_SECRET) ctx.addIssue({ code: "custom", path: ["SESSION_SECRET"], message: "required when SESSIONS_ENABLED=true" });
    if (c.X402_NETWORK === "eip155:8453" && c.FACILITATOR === "x402org")
      ctx.addIssue({ code: "custom", path: ["FACILITATOR"], message: "x402.org facilitator is testnet-only; use cdp for Base mainnet" });
    if (c.NODE_ENV === "production") {
      // Our own facilitator spends our gas: it must never be reachable without a token.
      if (c.FACILITATOR === "url" && !c.FACILITATOR_AUTH_TOKEN) ctx.addIssue({ code: "custom", path: ["FACILITATOR_AUTH_TOKEN"], message: "required in production when FACILITATOR=url" });
      if (c.FALLBACK_FACILITATOR_URL && !c.FALLBACK_FACILITATOR_AUTH_TOKEN)
        ctx.addIssue({ code: "custom", path: ["FALLBACK_FACILITATOR_AUTH_TOKEN"], message: "required in production with FALLBACK_FACILITATOR_URL" });
      if (c.GRID_ENABLED && !c.GRID_SOURCE_URL.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["GRID_SOURCE_URL"], message: "must be https in production" });
      if (c.FX_PROVIDER === "fixed") ctx.addIssue({ code: "custom", path: ["FX_PROVIDER"], message: "fixed FX is for tests; production values crypto at spot" });
      if (!c.DATABASE_URL) ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "required in production" });
      if (!c.ADMIN_TOKEN) ctx.addIssue({ code: "custom", path: ["ADMIN_TOKEN"], message: "required in production" });
      // Without it a settle that timed out but mined can be written off as "failed, not charged" (I14).
      if (!c.BASE_RPC_URL) ctx.addIssue({ code: "custom", path: ["BASE_RPC_URL"], message: "required in production: indeterminate settlements are resolved on chain" });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  return r.data;
}

export const isMainnet = (c: Pick<Config, "X402_NETWORK">) => c.X402_NETWORK === "eip155:8453";

/** Settlements allowed in flight at the facilitator (0 = no cap); see SETTLE_MAX_CONCURRENCY. */
export const settleConcurrency = (c: Pick<Config, "SETTLE_MAX_CONCURRENCY" | "FACILITATOR">) => c.SETTLE_MAX_CONCURRENCY ?? (c.FACILITATOR === "x402org" ? 2 : 16);
