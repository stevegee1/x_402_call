import { createHash } from "node:crypto";
import { zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { TierResolver } from "../../src/identity/tiers";
import { BUYERS, wantsHtml } from "../../src/routes/site";
import { COMPANY_LINE, esc } from "../../src/routes/site-theme";
import { BASE_URL, createTestEnv } from "../helpers";
import { AcmeProduct } from "./fake-product";

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const page = async (overrides = {}, products = [new AcmeProduct()]) => {
  const env = await createTestEnv(overrides, { products });
  const res = await env.fetch(`${BASE_URL}/`, { headers: { accept: BROWSER } });
  return { env, res, html: await res.text() };
};
const sha = (s: string) => `sha256-${createHash("sha256").update(s).digest("base64")}`;

describe("company disclosure (UK trading disclosures)", () => {
  it("names the company, where it is registered and its registered office", () => {
    expect(COMPANY_LINE).toBe("AIRivets Limited. Registered in England and Wales. Registered office: 20 Wenlock Road, London N1 7GU.");
  });

  it.each(["/", "/docs", "/signup"])("%s carries it in the footer", async (path) => {
    const env = await createTestEnv({}, { products: [new AcmeProduct()] });
    const res = await env.fetch(`${BASE_URL}${path}`, { headers: { accept: BROWSER } });
    expect(res.status).toBe(200);
    const footer = (await res.text()).match(/<footer>[\s\S]*<\/footer>/)?.[0] ?? "";
    expect(footer).toContain(`<div class="legal">${esc(COMPANY_LINE)}</div>`);
  });
});

describe("public site", () => {
  it.each([
    [BROWSER, true],
    ["text/html", true],
    ["text/html, application/json", true],
    ["application/json, text/html", false],
    ["application/json", false],
    ["*/*", false],
    [undefined, false],
  ])("Accept %s -> html: %s", (accept, want) => {
    expect(wantsHtml(accept)).toBe(want);
  });

  it("browsers get the page; agents and curl keep the same JSON at /", async () => {
    const { env, res, html } = await page();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toMatch(/<a class="brand" href="\/">[\s\S]*?<span>AIRivets<\/span><\/a>/);
    expect(html).toContain("<title>AIRivets:");
    expect(html).not.toContain("x402 data gateway");
    const clients: Record<string, string>[] = [{}, { accept: "*/*" }, { accept: "application/json" }];
    for (const headers of clients) {
      const api = await env.fetch(`${BASE_URL}/`, { headers });
      expect(api.headers.get("content-type")).toContain("application/json");
      expect(api.headers.get("vary")).toBe("Accept");
      expect((await api.json()).service).toBe("x402 data gateway");
    }
  });

  it("phones get the same nav links in a menu that works without script, on every page", async () => {
    const { env, html } = await page({ DEMO_CREDITS_KEY: "mk_test_notarealkey", TRADING_ENABLED: "true", DATABASE_URL: "postgres://unused/test" });
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1];
    expect(css).toContain("@media (max-width:1024px){.appbar nav.nav-desk{display:none}.appbar .acts{margin-left:auto}.nav-mob{display:block}}");
    expect(css, "one row or the menu, never two rows").toContain(".appbar nav.nav-desk{flex-wrap:nowrap;white-space:nowrap}");
    expect(css, "the 10-link home bar needs ~1140px, more than the 1132px content column").toContain(".appbar.wide .wrap{max-width:1320px}");
    expect(css).toContain(".nav-mob{display:none}");
    expect(css, "the home nav switches before it would overflow").toContain("@media (max-width:1280px){.appbar.wide nav.nav-desk{display:none}");
    expect(html).toContain('<header class="appbar wide">');
    const hrefs = (s: string) => [...s.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    for (const path of ["/", "/catalog", "/docs", "/wallet", "/demo/twincat"]) {
      const doc = path === "/" ? html : await (await env.fetch(`${BASE_URL}${path}`, { headers: { accept: BROWSER } })).text();
      const desk = /<nav aria-label="Main" class="nav-desk">(.*?)<\/nav>/s.exec(doc)?.[1];
      const mob = /<details class="nav-mob"><summary aria-label="Menu">.*?<\/summary><nav aria-label="Menu">(.*?)<\/nav><\/details>/s.exec(doc)?.[1];
      expect(desk, path).toBeTruthy();
      expect(mob, path).toBeTruthy();
      expect(hrefs(mob!).slice(0, hrefs(desk!).length), path).toEqual(hrefs(desk!));
      expect(hrefs(mob!), path).toContain("/demo/twincat");
    }
  });

  it("the home page closes the phone menu after a same-page jump, and its script still parses", async () => {
    const { html } = await page();
    const js = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(js).toContain('document.querySelector(".nav-mob")');
    expect(() => new Function(js)).not.toThrow();
  });

  it("shows every resource at its catalog price, in both currencies", async () => {
    const { env, html } = await page();
    for (const p of env.deps.catalog.products) {
      for (const r of p.resources) {
        expect(html).toContain(`GET /v1/${p.id}${r.path}`);
        expect(html).toContain(`$${r.pricing.priceUsd}`);
        expect(html).toContain(`£${(r.pricing.creditsGbpMicros / 1e6).toFixed(3)}`);
      }
    }
  });

  it("tells buyers the price includes the network fee and their wallet needs no ETH", async () => {
    const { html } = await page();
    expect(html).toContain("USDC prices include VAT and the on-chain network fee, so your wallet never needs ETH.");
    expect(html).toContain("<h3>No gas, no extra fees</h3>");
    expect(html).toMatch(/payments are gasless signatures, and the network fee is already in the price/);
  });

  it("says when data is simulated or delayed, and never calls it live", async () => {
    const acme = new AcmeProduct();
    const { env, html } = await page({}, [acme]);
    // Maritime test data is simulated.
    const maritime = html.slice(html.indexOf(">Maritime<"), html.indexOf(">Acme Telemetry<"));
    expect(maritime).toContain("Simulated data");
    expect(maritime).not.toContain("Live data");
    acme.fresh = false;
    const stale = await (await env.fetch(`${BASE_URL}/`, { headers: { accept: BROWSER } })).text();
    expect(stale.slice(stale.indexOf(">Acme Telemetry<"))).toContain("Data delayed");
  });

  it("says who buys each segment it sells, and names no company", async () => {
    const { html } = await page();
    const cards = html.split("<article").slice(1);
    const maritime = cards.find((c) => c.includes("<h3>Maritime intelligence</h3>"))!;
    for (const l of BUYERS.maritime) expect(maritime).toContain(`<li>${esc(l)}</li>`);
    // Acme is not a segment we wrote buyers for, and the explainer cards are not segments.
    expect(cards.filter((c) => c.includes("Who buys it"))).toHaveLength(1);
    // Buyer types, not endorsements: no line may name a company (only "Beckhoff", the platform, and UK places).
    const allowed = new Set(["A", "An", "AI", "Beckhoff", "Slough"]);
    for (const l of Object.values(BUYERS).flat()) for (const w of l.match(/\b[A-Z][\w'-]*/g) ?? []) expect(allowed, `${w} in "${l}"`).toContain(w.replace(/'s$/, ""));
  });

  it("names only the kinds of data this server sells, in the hero and the meta description", async () => {
    const { env, html } = await page();
    expect(env.deps.catalog.products.map((p) => p.id)).not.toContain("grid");
    expect(html).not.toMatch(/energy-grid/i);
    expect(html).not.toContain("trading systems");
    expect(html).toContain('<meta name="description" content="Maritime and acme telemetry intelligence for AI agents, sold per request.');
    expect(html).toContain('<p class="lede">Maritime and acme telemetry data, cleaned and ready for models.');
  });

  it("/docs and openapi.json name only the kinds of data this server sells", async () => {
    const { env } = await page();
    const docs = await (await env.fetch(`${BASE_URL}/docs`, { headers: { accept: BROWSER } })).text();
    expect(docs).toContain('<p class="lede">Maritime and acme telemetry intelligence over plain HTTPS GET.');
    const spec = await (await env.fetch(`${BASE_URL}/openapi.json?format=json`)).json();
    expect(spec.info.description).toMatch(/^Maritime and acme telemetry intelligence, sold per request\./);
    expect(JSON.stringify(spec.info)).not.toMatch(/energy-grid/);
  });

  it("a ready data product with no scopes shows the same chip on both pages", async () => {
    const acme = new AcmeProduct();
    acme.status = () => ({ ready: true, scopes: [] });
    const { env, html } = await page({}, [acme]);
    expect(html.slice(html.indexOf(">Acme Telemetry<"))).toContain("Status unavailable");
    const catalog = await (await env.fetch(`${BASE_URL}/catalog`, { headers: { accept: BROWSER } })).text();
    expect(catalog.slice(catalog.indexOf(">Acme Telemetry<"))).toContain("Status unavailable");
  });

  it("claims no history, push or sessions when this server doesn't sell them", async () => {
    const { html } = await page();
    for (const claim of ["Point-in-time", "In memory", "history?", "live push stream", "Backtest without look-ahead"]) expect(html).not.toContain(claim);
    expect(html).toContain("<b>No sign-up</b>");
  });

  it("labels partial coverage the same way on the home page and the catalog", async () => {
    const acme = new AcmeProduct();
    acme.status = () => ({ ready: true, scopes: [{ scope: "north", fresh: true, mode: "live", sourceTs: null }, { scope: "south", fresh: false, mode: "live", sourceTs: null }] });
    const { env, html } = await page({}, [acme]);
    const card = html.slice(html.indexOf(">Acme Telemetry<"));
    expect(card).toContain("Live in 1 of 2");
    expect(card.slice(0, card.indexOf("</article>"))).not.toContain("Data delayed");
    const catalog = await (await env.fetch(`${BASE_URL}/catalog`, { headers: { accept: BROWSER } })).text();
    expect(catalog.slice(catalog.indexOf(">Acme Telemetry<"))).toContain("Live in 1 of 2");
  });

  it("the test environment is labelled and not indexed; mainnet is neither", async () => {
    const { res, html } = await page();
    expect(html).toContain("Test environment");
    expect(html).toContain("Base Sepolia");
    expect(html).toContain('name="robots" content="noindex"');
    expect(res.headers.get("x-robots-tag")).toBe("noindex");

    const main = await page({ X402_NETWORK: "eip155:8453" });
    expect(main.html).not.toContain("Test environment");
    expect(main.html).not.toContain("noindex");
    expect(main.res.headers.get("x-robots-tag")).toBeNull();
  });

  it("CSP allows exactly the inline style and script on the page, and nothing else", async () => {
    const { res, html } = await page();
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain(`style-src '${sha(/<style>([\s\S]*?)<\/style>/.exec(html)![1]!)}'`);
    expect(csp).toContain(`script-src '${sha(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!)}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("vary")).toBe("Accept, Cookie"); // the header differs when signed in
  });

  it("loads nothing from third parties", async () => {
    const { html } = await page();
    expect(html.match(/<(?:script|link|img)[^>]+(?:src|href)="https?:[^"]*"/g)).toBeNull();
    expect(html).not.toMatch(/fonts\.googleapis|gtag|analytics/);
  });

  it("escapes catalog text", async () => {
    const evil = Object.assign(new AcmeProduct(), { displayName: '<img src=x onerror="alert(1)">', description: "</p><script>alert(2)</script>" });
    const { html } = await page({}, [evil]);
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>alert(2)");
    expect(html).toContain("&lt;img src=x");
  });

  it("every Try button targets a resource that returns a real 402 without charging", async () => {
    const { env, html } = await page();
    const paths = [...html.matchAll(/data-try="([^"]+)"/g)].map((m) => m[1]!);
    expect(paths).toHaveLength(2);
    for (const p of paths) {
      const res = await env.fetch(`${BASE_URL}${p}`, { headers: { accept: "application/json" } });
      expect(res.status).toBe(402);
      const body = await res.json();
      expect(Number(body.accepts[0].amount)).toBeGreaterThan(0);
    }
    expect(await env.store.listPayments({ limit: 10 })).toEqual([]);
  });

  describe("ERC-8004 section", () => {
    const REG = "0x8004A818BFB912233c491871b3d84c89A494BD9e" as const;
    const identity = (reviewers: `0x${string}`[]) =>
      new TierResolver(
        { agentWallet: async () => zeroAddress, reputation: async () => ({ count: 0, score: 0 }) },
        {
          network: "eip155:84532",
          identityRegistry: REG,
          reviewers,
          tag: "",
          minFeedback: 3,
          minScore: 80,
          timeoutMs: 50,
          totalCapAtomic: 25_000_000n,
          perPayerCapAtomic: { unknown: 1_000_000n, identified: 2_000_000n, trusted: 5_000_000n },
        },
      );
    const render = async (opts: Parameters<typeof createTestEnv>[1]) => {
      const env = await createTestEnv({}, opts);
      return (await env.fetch(`${BASE_URL}/`, { headers: { accept: BROWSER } })).text();
    };

    it("is left out when identity is off", async () => {
      const html = await render({});
      expect(html).not.toContain("ERC-8004");
      expect(html).not.toContain('href="#identity"');
    });

    it("shows the live caps and the header, and doesn't offer Trusted without reviewers", async () => {
      const html = await render({ identity: identity([]) });
      expect(html).toContain("Agent identity (ERC-8004)");
      expect(html).toContain('href="#identity"');
      expect(html).toContain(`X-Agent-Id: eip155:84532:${REG}:`);
      expect(html).toContain(">$1<");
      expect(html).toContain(">$2<");
      expect(html).toContain("Not available yet");
      expect(html).not.toContain(">$5<");
    });

    it("offers Trusted with its real thresholds once reviewers are set", async () => {
      const html = await render({ identity: identity(["0x00000000000000000000000000000000000000f1"]) });
      expect(html).toContain(">$5<");
      expect(html).toContain("at least 3 reviews averaging 80 or more");
      expect(html).not.toContain("Not available yet");
    });

    it("shows our seller identity when configured", async () => {
      const html = await render({ identity: identity([]), sellerIdentity: { agentRegistry: `eip155:84532:${REG}`, agentId: "7" } });
      expect(html).toContain(`eip155:84532:${REG}:7`);
    });
  });

  it("doesn't expose the operator console or any secret", async () => {
    const { env, html } = await page();
    expect(html).not.toContain("/console");
    expect(html).not.toContain(env.deps.cfg.ADMIN_TOKEN!);
  });
});
