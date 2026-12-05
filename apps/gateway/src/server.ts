import { serve } from "@hono/node-server";
import { CARBON_INTENSITY, EnvCache, EnvFollower, EnvHistory, PgEnvStore, SITES, STORE_READ_DEADLINE_MS, StoreReadTimeout } from "@mx/env";
import { createApp } from "./app";
import { isMainnet, loadConfig, settleConcurrency } from "./config";
import type { AppDeps } from "./context";
import { StripeCheckout } from "./credits/checkout";
import { CustomerAccounts } from "./customers/service";
import { CreditsService } from "./credits/service";
import { CoinbaseFx, FixedFx } from "./ledger/fx";
import { createLogger } from "./logger";
import { ProductWatch } from "./platform/product-watch";
import { Metrics } from "./metrics";
import { createPublicClient, getAddress, http } from "viem";
import { base, baseSepolia } from "viem/chains";
import { createAgentRegistry } from "./identity/erc8004";
import { agentRegistryId, ERC8004_REGISTRIES } from "./identity/registries";
import { TierResolver } from "./identity/tiers";
import { exposureCaps, failurePolicy, usdToAtomic } from "./payments/exposure";
import { FailoverFacilitator } from "./payments/facilitator";
import { createFacilitatorClients } from "./payments/facilitator-clients";
import { createAuthorizationChecker } from "./payments/onchain";
import { SanctionsService } from "./payments/sanctions";
import { Settler } from "./payments/settlement";
import { createResourceServer, RequirementsCache } from "./payments/x402";
import { Catalog } from "./platform/catalog";
import type { Product } from "./platform/product";
import { natsFeed, simulatorFeed } from "./products/maritime/feed";
import { GridFeed } from "./products/grid/feed";
import { GATEWAY_ENV_POOL, GridHistory } from "./products/grid/history";
import { GridUpdates } from "./products/grid/updates";
import { StoreGridSource } from "./products/grid/store-source";
import { GridProduct } from "./products/grid";
import { NesoGridSource } from "./products/grid/source";
import { MaritimeProduct } from "./products/maritime";
import { TradingProduct, type TradingSource } from "./products/trading";
import { TRADING_DATASETS } from "./products/trading/datasets";
import { TradingUpdates } from "./products/trading/updates";
import { SitesProduct } from "./products/sites";
import { SITE_INPUTS, type InputKey, type SiteInputSource } from "./products/sites/inputs";
import { SnapshotEngine } from "./products/maritime/snapshot/engine";
import { WorldState } from "./products/maritime/snapshot/state";
import { migrate } from "./store/migrate";
import { MemoryStore } from "./store/memory";
import { SessionManager } from "./sessions/manager";
import { SessionsProduct } from "./sessions/product";
import { usdToUsdcAtomic } from "@mx/shared";
import { PgStore } from "./store/pg";
import { createReceipts } from "./receipts";
import { createShutdown } from "./shutdown";
import type { Store } from "./store/types";

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const metrics = new Metrics();

if (isMainnet(cfg) && cfg.DATA_SOURCE === "simulator") log.warn("mainnet with simulator data: all paid endpoints will refuse to charge");

// Persistence
let store: Store;
if (cfg.DATABASE_URL) {
  await migrate(cfg.DATABASE_URL, (m) => log.info(m));
  store = new PgStore(cfg.DATABASE_URL);
} else {
  log.warn("DATABASE_URL not set: using in-memory store (development only, not durable)");
  store = new MemoryStore();
}

// Products. Each owns its data plane; the catalog validates them all before we serve anything.
const world = new WorldState();
const feed = cfg.DATA_SOURCE === "nats" ? natsFeed(cfg.NATS_URL, world, log, metrics) : simulatorFeed(world);
const engine = new SnapshotEngine(world, cfg.SNAPSHOT_INTERVAL_MS);
const maritime = new MaritimeProduct({ engine, store, feedConnected: feed.connected, snapshotIntervalMs: cfg.SNAPSHOT_INTERVAL_MS });
await maritime.load();
engine.start();
const products: Product[] = [maritime];
let gridFeed: GridFeed | undefined;
let envStore: PgEnvStore | undefined;
let envFollower: EnvFollower | undefined;
const gridOnStore = cfg.GRID_ENABLED && cfg.GRID_SOURCE === "store";
// Push needs sessions (streams are paid per event from one).
const gridUpdates = gridOnStore && cfg.SESSIONS_ENABLED ? new GridUpdates() : undefined;
const tradingUpdates = cfg.TRADING_ENABLED && cfg.SESSIONS_ENABLED ? new TradingUpdates() : undefined;
if (gridOnStore || cfg.TRADING_ENABLED || cfg.SITES_ENABLED) {
  // Versions written by ingest-env, followed in memory: a new version reaches readers the moment it
  // commits (LISTEN/NOTIFY, one connection for every dataset), and reads of the recent window never
  // touch Postgres. Reads only. Paid reads have their own 1.2 s deadline (STORE_READ_DEADLINE_MS)
  // inside the async settle window; these pool timeouts free the connection behind an abandoned
  // query. 8 connections, so a few abandoned queries can't starve paid reads.
  envStore = new PgEnvStore(cfg.DATABASE_URL!, GATEWAY_ENV_POOL.max, GATEWAY_ENV_POOL.timeouts);
  if (!(await envStore.schemaReady())) throw new Error("env tables missing after migrations");
  // One cache per dataset, shared by every product that reads it: the union of the series they
  // need, kept for the longest window any of them asks for.
  const needs = new Map<string, { regions: Set<string>; windowMs: number }>();
  const need = (dataset: string, regions: readonly string[], windowMs: number) => {
    const n = needs.get(dataset) ?? { regions: new Set<string>(), windowMs: 0 };
    for (const r of regions) n.regions.add(r);
    n.windowMs = Math.max(n.windowMs, windowMs);
    needs.set(dataset, n);
  };
  if (gridOnStore) need(CARBON_INTENSITY.id, CARBON_INTENSITY.regions, cfg.GRID_HISTORY_MEMORY_DAYS * 86_400_000);
  if (cfg.TRADING_ENABLED) for (const d of TRADING_DATASETS) need(d.spec.id, d.spec.regions, d.memoryMs);
  if (cfg.SITES_ENABLED) for (const i of SITE_INPUTS) need(i.spec.id, i.series, i.memoryMs);
  const caches = new Map<string, EnvCache>();
  for (const [dataset, n] of needs) caches.set(dataset, new EnvCache(envStore, { dataset, regions: [...n.regions], windowMs: n.windowMs }));
  envFollower = new EnvFollower(envStore, [...caches.values()], log);
  await envFollower.start();
  const follower = envFollower;
  const versionStore = envStore;
  if (gridOnStore) {
    const carbon = caches.get(CARBON_INTENSITY.id)!;
    gridFeed = new GridFeed(new StoreGridSource(carbon, { lastRefreshAt: () => carbon.lastRefreshAt, ingestLastSuccessAt: () => follower.ingestLastSuccess(CARBON_INTENSITY.id) }), log, cfg.GRID_POLL_MS);
    const feedRef = gridFeed;
    // After every follower step for carbon intensity: a new version reaches the live endpoints at
    // once, and so does ingest recovering (which changes freshness without changing values).
    // Subscribers hear about a version only after the feed has taken it in.
    let streamedPosition = carbon.position;
    envFollower.onUpdate((dataset) => {
      if (dataset !== CARBON_INTENSITY.id) return;
      void feedRef.poll().then(() => {
        if (gridUpdates && carbon.position !== streamedPosition) {
          streamedPosition = carbon.position;
          gridUpdates.publish();
        }
      });
    });
    await gridFeed.poll();
    gridFeed.start();
    products.push(new GridProduct(gridFeed, Date.now, new GridHistory(carbon, envStore), gridUpdates));
    log.info({ versions: carbon.size, windowDays: cfg.GRID_HISTORY_MEMORY_DAYS }, "grid reading from the version store");
  }

  if (cfg.TRADING_ENABLED) {
    const sources = new Map<string, TradingSource>();
    for (const d of TRADING_DATASETS) {
      const cache = caches.get(d.spec.id)!;
      sources.set(d.key, { cache, history: new EnvHistory(cache, versionStore), ingestLastSuccessAt: () => follower.ingestLastSuccess(d.spec.id) });
    }
    if (tradingUpdates) {
      // A stream event goes out only when the dataset's cache moved, after it has taken the version in.
      const positions = new Map(TRADING_DATASETS.map((d) => [d.spec.id, caches.get(d.spec.id)!.position]));
      const keyOf = new Map(TRADING_DATASETS.map((d) => [d.spec.id, d.key]));
      envFollower.onUpdate((dataset) => {
        const key = keyOf.get(dataset);
        const cache = caches.get(dataset);
        if (!key || !cache || cache.position === positions.get(dataset)) return;
        positions.set(dataset, cache.position);
        tradingUpdates.publish(key);
      });
    }
    products.push(new TradingProduct(sources, Date.now, tradingUpdates));
    log.info({ datasets: TRADING_DATASETS.map((d) => ({ key: d.key, versions: caches.get(d.spec.id)!.size })) }, "trading feed reading from the version store");
  }

  if (cfg.SITES_ENABLED) {
    const sources = new Map<InputKey, SiteInputSource>();
    for (const i of SITE_INPUTS) {
      const cache = caches.get(i.spec.id)!;
      sources.set(i.key, {
        cache,
        history: new EnvHistory(cache, versionStore),
        ingestLastSuccessAt: () => follower.ingestLastSuccess(i.spec.id),
        // Point-in-time reports only, within the paid-read budget: a slow store fails the read (503, never charged).
        ingestSuccessAsOf: async (at) => {
          let timer: NodeJS.Timeout | undefined;
          try {
            return await Promise.race([
              versionStore.lastSuccess(i.spec.id, at).then((r) => r?.fetchedAt ?? null),
              new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new StoreReadTimeout("ingest status read")), STORE_READ_DEADLINE_MS))),
            ]);
          } finally {
            clearTimeout(timer);
          }
        },
      });
    }
    products.push(new SitesProduct(sources, Date.now));
    log.info({ sites: SITES.length, inputs: SITE_INPUTS.map((i) => i.key) }, "site intelligence reading from the version store");
  }
} else if (cfg.GRID_ENABLED) {
  gridFeed = new GridFeed(new NesoGridSource(cfg.GRID_SOURCE_URL), log, cfg.GRID_POLL_MS);
  await gridFeed.poll(); // serve with data from the first request, or report stale (never charge)
  gridFeed.start();
  products.push(new GridProduct(gridFeed));
}
// x402 sessions: a platform product (buy) plus a billing rail (spend from memory).
let sessions: SessionManager | undefined;
if (cfg.SESSIONS_ENABLED) {
  sessions = new SessionManager(
    store,
    {
      secret: cfg.SESSION_SECRET!,
      ttlMs: cfg.SESSION_TTL_MINUTES * 60_000,
      leaseAtomic: usdToUsdcAtomic(cfg.SESSION_LEASE_USD.toFixed(6)),
      flushMs: cfg.SESSION_FLUSH_MS,
      graceMs: cfg.SESSION_CLOSE_GRACE_MS,
    },
    log,
    metrics,
  );
  sessions.start();
  products.push(new SessionsProduct(sessions, store));
}
const catalog = new Catalog(products);

// Payments
const { primary, fallback } = createFacilitatorClients(cfg);
const facilitator = new FailoverFacilitator(primary, fallback, (name, state) => {
  metrics.set("breaker_open", state === "open" ? 1 : 0, { breaker: name });
  log.warn({ breaker: name, state }, "circuit breaker state change");
});
facilitator.limitSettles(settleConcurrency(cfg), (queued) => metrics.inc("x402_settle_queued_total", { queued: queued > 4 ? "5+" : String(queued) }));
const resourceServer = createResourceServer(facilitator, cfg.X402_NETWORK);
await resourceServer.initialize();
const requirements = new RequirementsCache(resourceServer, { payTo: cfg.PAY_TO, network: cfg.X402_NETWORK, maxTimeoutSeconds: cfg.MAX_TIMEOUT_SECONDS });
await requirements.warm(catalog.resources);

const checker = cfg.BASE_RPC_URL ? createAuthorizationChecker(cfg.X402_NETWORK, cfg.BASE_RPC_URL) : undefined;
if (!checker) log.warn("BASE_RPC_URL not set: indeterminate settlements cannot be reconciled on-chain");
const settler = new Settler(store, resourceServer, log, metrics, checker);
settler.start();

// ERC-8004 buyer identity (loosen-only tiers) and our own seller identity.
const registries = {
  identity: getAddress(cfg.ERC8004_IDENTITY_REGISTRY ?? ERC8004_REGISTRIES[cfg.X402_NETWORK]!.identity),
  reputation: getAddress(cfg.ERC8004_REPUTATION_REGISTRY ?? ERC8004_REGISTRIES[cfg.X402_NETWORK]!.reputation),
};
let identity: TierResolver | undefined;
if (cfg.ERC8004_ENABLED) {
  const client = createPublicClient({ chain: isMainnet(cfg) ? base : baseSepolia, transport: http(cfg.BASE_RPC_URL, { timeout: cfg.ERC8004_LOOKUP_TIMEOUT_MS }) });
  const caps = exposureCaps(cfg);
  identity = new TierResolver(
    createAgentRegistry(client, registries),
    {
      network: cfg.X402_NETWORK,
      identityRegistry: registries.identity,
      reviewers: cfg.ERC8004_TRUSTED_REVIEWERS.map((a) => getAddress(a)),
      tag: cfg.ERC8004_REPUTATION_TAG,
      minFeedback: cfg.ERC8004_TRUSTED_MIN_FEEDBACK,
      minScore: cfg.ERC8004_TRUSTED_MIN_SCORE,
      timeoutMs: cfg.ERC8004_LOOKUP_TIMEOUT_MS,
      totalCapAtomic: caps.totalAtomic,
      perPayerCapAtomic: {
        unknown: caps.perPayerAtomic,
        identified: usdToAtomic(cfg.EXPOSURE_CAP_PER_PAYER_IDENTIFIED_USD),
        trusted: usdToAtomic(cfg.EXPOSURE_CAP_PER_PAYER_TRUSTED_USD),
      },
    },
    (reason) => metrics.inc("erc8004_lookups_total", { reason }),
  );
  log.info({ registries, reviewers: cfg.ERC8004_TRUSTED_REVIEWERS.length }, "ERC-8004 buyer tiers enabled");
}
const sellerIdentity = cfg.SELLER_AGENT_ID ? { agentRegistry: agentRegistryId(cfg.X402_NETWORK, registries.identity), agentId: cfg.SELLER_AGENT_ID } : undefined;

// Purchase receipts: signed per paid response, anchored hourly on Base (docs/receipts.md).
const receipts = createReceipts(cfg, log, metrics, registries.identity, store);
receipts?.start();

const sanctions = new SanctionsService({
  denylistPath: cfg.SANCTIONS_DENYLIST_PATH,
  chainalysisApiKey: cfg.CHAINALYSIS_API_KEY,
  failClosed: cfg.SANCTIONS_FAIL_CLOSED,
  onError: (e) => {
    metrics.inc("sanctions_screening_errors_total");
    log.warn({ err: e }, "sanctions screening unavailable");
  },
});

// Fiat credits
const checkout = cfg.STRIPE_SECRET_KEY && cfg.STRIPE_WEBHOOK_SECRET ? new StripeCheckout(cfg.STRIPE_SECRET_KEY, cfg.STRIPE_WEBHOOK_SECRET) : undefined;
if (!checkout) log.warn("Stripe not configured: card top-ups disabled (manual/bank top-ups still available)");
const credits = new CreditsService(store, checkout, { publicBaseUrl: cfg.PUBLIC_BASE_URL, keyEnv: isMainnet(cfg) ? "live" : "test" });
const customers = new CustomerAccounts(store, credits, isMainnet(cfg) ? "live" : "test");

const deps: AppDeps = {
  cfg,
  log,
  metrics,
  store,
  catalog,
  credits,
  customers,
  resourceServer,
  requirements,
  facilitator,
  settler,
  exposureCaps: exposureCaps(cfg),
  failurePolicy: failurePolicy(cfg),
  identity,
  sellerIdentity,
  sanctions,
  fx: cfg.FX_PROVIDER === "fixed" ? new FixedFx(cfg.FX_FALLBACK_USDC_GBP) : new CoinbaseFx(cfg.FX_FALLBACK_USDC_GBP),
  sessions,
  receipts: receipts?.receipts,
  startedAt: Date.now(),
};

// /readyz never fails on a product, so this is how a product outage or a bad deploy gets noticed.
const productWatch = new ProductWatch({
  products: catalog.products,
  alertAfterMs: cfg.PRODUCT_ALERT_AFTER_MS,
  webhookUrl: cfg.ALERT_WEBHOOK_URL,
  // Railway sets these; each replica watches on its own, so alerts say which one.
  instance: [process.env.RAILWAY_ENVIRONMENT_NAME, process.env.RAILWAY_REPLICA_ID?.slice(0, 8)].filter(Boolean).join("/") || undefined,
  log,
  metrics,
});
productWatch.start();

const server = serve({ fetch: createApp(deps).fetch, port: cfg.PORT }, (info) =>
  log.info({ port: info.port, network: cfg.X402_NETWORK, products: catalog.products.map((p) => p.id), dataSource: cfg.DATA_SOURCE, settlement: cfg.SETTLEMENT_MODE }, "gateway listening"),
);

// Inside the 30 s Railway gives us before SIGKILL (drainingSeconds, .railway/railway.ts): up to 15 s
// for requests in flight, then teardown, and a hard exit at 25 s if a step hangs (src/shutdown.ts).
const shutdown = createShutdown({
  close: (done) => server.close(() => done()),
  drainMs: 15_000,
  deadlineMs: 25_000,
  log,
  exit: (code) => process.exit(code),
  steps: [
    { name: "product watch", run: () => productWatch.stop() },
    { name: "engine", run: () => engine.stop() },
    { name: "grid feed", run: () => gridFeed?.stop() },
    { name: "env follower", run: () => envFollower?.stop() },
    { name: "settler", run: () => settler.stop() },
    { name: "sessions", run: () => sessions?.stop() }, // report spend and hand leases back before the store closes
    // Give in-flight settlements a moment; anything unfinished is re-claimed after its lease expires.
    { name: "settlement grace", run: () => new Promise((r) => setTimeout(r, 1_000)) },
    { name: "feed", run: () => feed.close() },
    { name: "receipts", run: () => receipts?.stop() }, // write queued receipts before the database goes
    { name: "store", run: () => store.close() },
    { name: "env store", run: () => envStore?.close() },
  ],
});
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
