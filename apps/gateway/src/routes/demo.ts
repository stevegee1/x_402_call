import { Hono } from "hono";
import { z } from "zod";
import { REGIONS } from "@mx/twincat-demo/feed";
import { isMainnet } from "../config";
import type { AppDeps, AppEnv } from "../context";
import { DEMO_DEFAULTS, DemoUnavailable, TwincatDemo, type Region } from "../demo/twincat";
import { viewerOf } from "../customers/web-session";
import { DOCS_HEADERS, pageCsp, pageShell } from "./docs-pages";
import { clientIp, WindowLimiter } from "./limits";

/**
 * /demo/twincat: the live TwinCAT carbon-aware scheduler demo (see demo/twincat.ts), and
 * /demo/twincat/plan, the JSON the page draws. Registered only when DEMO_CREDITS_KEY is set; without
 * it both paths 404. `gatewayFetch` is this gateway's own request handler: the demo buys through it.
 */

const half = (lo: number, hi: number) =>
  z.coerce
    .number()
    .refine((v) => Number.isFinite(v) && v >= lo && v <= hi && Number.isInteger(v * 2), `a number of hours from ${lo} to ${hi}, in steps of 0.5`);

export const PlanQuery = z
  .object({
    region: z.enum(REGIONS).default("london"),
    run_hours: half(0.5, 8).default(2),
    deadline_hours: half(1, 24).default(12),
    price_cap: z.coerce.number().min(0).max(10_000).default(0),
  })
  .refine((q) => q.run_hours <= q.deadline_hours, { message: "the job must fit before its deadline", path: ["run_hours"] });

export function demoRoutes(d: AppDeps, gatewayFetch: (req: Request) => Response | Promise<Response>) {
  const r = new Hono<AppEnv>();
  const key = d.cfg.DEMO_CREDITS_KEY;
  if (!key) return r;

  const demo = new TwincatDemo(gatewayFetch, { apiKey: key, cacheSeconds: d.cfg.DEMO_CACHE_SECONDS, dailyBudgetGbp: d.cfg.DEMO_DAILY_BUDGET_GBP, ...DEMO_DEFAULTS }, Date.now, (region, calls) => {
    const charged = calls.reduce((a, c) => a + c.chargedGbp, 0);
    d.metrics.inc("demo_twincat_purchases_total", { region, outcome: calls.every((c) => c.status === 200) ? "ok" : "refused" });
    d.log.info({ region, chargedGbp: charged, calls: calls.map((c) => ({ path: c.path, status: c.status, requestId: c.requestId })), spentTodayGbp: demo.spentToday() }, "twincat demo bought a refresh");
  });
  // Planning is cheap and cached data is free, but the endpoint is public: one bucket per client IP.
  const limiter = new WindowLimiter(60, 60_000);

  r.get("/demo/twincat", async (c) =>
    c.body(renderDemoPage(d, await viewerOf(c, d)), 200, { ...DOCS_HEADERS, "content-security-policy": pageCsp({ css: DEMO_CSS, script: DEMO_JS }), ...(isMainnet(d.cfg) ? {} : { "x-robots-tag": "noindex" }) }),
  );

  r.get("/demo/twincat/plan", async (c) => {
    c.header("cache-control", "no-store");
    if (!limiter.hit(clientIp(c, d.cfg.CLIENT_IP_HEADER))) return c.json({ error: "rate_limited", message: "Too many requests from your network. Wait a minute." }, 429);
    const q = PlanQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request", message: q.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
    try {
      const view = await demo.view({ region: q.data.region as Region, runSlots: q.data.run_hours * 2, deadlineSlots: q.data.deadline_hours * 2, priceCapGbpMwh: q.data.price_cap });
      return c.json(view);
    } catch (e) {
      if (e instanceof DemoUnavailable) {
        d.metrics.inc("demo_twincat_unavailable_total", { code: e.code });
        return c.json({ error: e.code, message: e.message }, 503);
      }
      throw e;
    }
  });

  return r;
}

const DEMO_CSS = `
.page-head{padding:56px 0 24px}
.controls{display:grid;gap:0 20px;grid-template-columns:repeat(4,minmax(0,1fr)) auto;align-items:end}
.controls .btn{margin-bottom:18px;height:52px}
.decision{display:grid;gap:16px;grid-template-columns:repeat(4,minmax(0,1fr));margin:24px 0}
.stat{background:var(--surface);border:1px solid var(--outline-v);border-radius:16px;padding:18px}
.stat b{display:block;font:400 28px/1.2 var(--font-display);font-variant-numeric:tabular-nums}.stat span{font-size:14px;color:var(--on-surface-v)}
.stat.hero{background:var(--primary-container);border-color:transparent;color:var(--on-primary-container)}.stat.hero span{color:var(--on-primary-container)}
.why{margin:0 0 8px;color:var(--on-surface-v)}
.chart{width:100%;height:auto;display:block;margin:8px 0 4px}
.chart .bar{fill:var(--surface-chh)}.chart .bar.run{fill:var(--chart-2)}.chart .bar.late{fill:var(--surface-c)}
.chart .none{fill:none;stroke:var(--outline-v);stroke-dasharray:3 3}
.chart .tick{fill:var(--on-surface-v);font:12px var(--font)}
.chart .val{fill:var(--on-surface);font:600 12px var(--font)}
.chart .deadline{stroke:var(--error);stroke-width:2;stroke-dasharray:6 4}.chart .dl{fill:var(--error);font:500 12px var(--font)}
.chart .nowline{stroke:var(--primary);stroke-width:2}.chart .nl{fill:var(--primary);font:500 12px var(--font)}
.legend{display:flex;flex-wrap:wrap;gap:6px 20px;font-size:13px;color:var(--on-surface-v);margin:0 0 8px}
.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px;background:var(--surface-chh)}.legend i.run{background:var(--chart-2)}
.split{display:grid;gap:24px;grid-template-columns:minmax(0,1fr) minmax(0,1fr);margin:24px 0}
.events{list-style:none;margin:0;padding:0}
.events li{display:grid;grid-template-columns:64px 72px 1fr;gap:12px;padding:10px 0;border-top:1px solid var(--outline-v);font-size:14px}
.events time{font-variant-numeric:tabular-nums;font-weight:500}
.st{font:600 11px/20px var(--mono);letter-spacing:.5px;text-transform:uppercase;border-radius:6px;text-align:center;background:var(--surface-chh)}
.st.run{background:var(--tertiary-container);color:var(--on-tertiary-container)}.st.fetch{background:var(--primary-container);color:var(--on-primary-container)}
.calls td code{white-space:normal;overflow-wrap:anywhere;font-size:13px}
.foot{font-size:14px;color:var(--on-surface-v);margin:12px 0 0}
#status:empty{display:none}
.wait{opacity:.5;transition:opacity .2s}
@media (max-width:960px){.controls{grid-template-columns:repeat(2,minmax(0,1fr))}.controls .btn{grid-column:1/-1}.decision{grid-template-columns:repeat(2,minmax(0,1fr))}.split{grid-template-columns:minmax(0,1fr)}}
@media (max-width:520px){.controls,.decision{grid-template-columns:minmax(0,1fr)}}
`;

export const DEMO_JS = `
const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";
const hhmm = (iso) => iso.slice(11, 16);
const gbp = (v) => "GBP " + v.toFixed(3);
const REASON = {
  carbon_window: "Lowest average carbon window that still finishes before the deadline.",
  must_run: "No slack before the deadline, so the controller starts now.",
  negative_price: "The imbalance price is below zero: the site is paid to consume, so it starts now.",
  price_cap_defer: "Power is at or above the price cap now, so the start moves to the best later window.",
  no_data_failsafe: "No complete forecast window: the controller starts now so the job still finishes.",
};
const SOURCE = {
  bought: "Bought just now",
  cache: "Reused: bought AGO",
  budget: "Today's demo budget is spent: showing data bought AGO",
  fallback: "The refresh failed (ERR): showing data bought AGO",
};
function el(tag, attrs, text) {
  const e = tag.startsWith("svg:") ? document.createElementNS(SVG, tag.slice(4)) : document.createElement(tag);
  for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  return e;
}
function chart(v, runSlots) {
  const W = 960, H = 260, top = 24, bottom = 28, n = v.slots.length, bw = W / Math.max(n, 1);
  const vals = v.slots.map((s) => s.gco2).filter((x) => x !== null);
  const max = Math.max(1, ...vals);
  const svg = el("svg:svg", { viewBox: "0 0 " + W + " " + H, class: "chart", role: "img", "aria-label": "Carbon intensity forecast per half hour, with the chosen run window" });
  const startIdx = Math.round((Date.parse(v.plan.startAt) - Date.parse(v.slotStart)) / 1800000);
  const dlIdx = (Date.parse(v.deadline) - Date.parse(v.slotStart)) / 1800000;
  v.slots.forEach((s, i) => {
    const x = i * bw + 1;
    if (s.gco2 === null) {
      svg.appendChild(el("svg:rect", { x, y: top, width: bw - 2, height: H - top - bottom, class: "none" }));
      return;
    }
    const h = (s.gco2 / max) * (H - top - bottom);
    const run = v.plan.start === 0 ? i < runSlots : i >= startIdx && i < startIdx + runSlots;
    const r = el("svg:rect", { x, y: H - bottom - h, width: bw - 2, height: h, rx: 2, class: "bar" + (run ? " run" : i >= dlIdx ? " late" : "") });
    r.appendChild(el("svg:title", {}, hhmm(s.from) + " UTC: " + Math.round(s.gco2) + " gCO2/kWh"));
    svg.appendChild(r);
    if (i % 4 === 0) svg.appendChild(el("svg:text", { x: x, y: H - 8, class: "tick" }, hhmm(s.from)));
  });
  const nx = ((Date.parse(v.now) - Date.parse(v.slotStart)) / 1800000) * bw;
  svg.appendChild(el("svg:line", { x1: nx, x2: nx, y1: 4, y2: H - bottom, class: "nowline" }));
  svg.appendChild(el("svg:text", { x: nx + 4, y: 14, class: "nl" }, "now"));
  {
    const dx = Math.min(dlIdx, n) * bw - (dlIdx >= n ? 2 : 0); // a deadline past the last bar sits on the edge
    svg.appendChild(el("svg:line", { x1: dx, x2: dx, y1: 4, y2: H - bottom, class: "deadline" }));
    svg.appendChild(el("svg:text", { x: dx - 4, y: 14, class: "dl", "text-anchor": "end" }, "deadline " + hhmm(v.deadline)));
  }
  return svg;
}
function render(v, q) {
  const p = v.plan, runSlots = Number(q.get("run_hours")) * 2;
  $("start").textContent = p.runNow ? "Now" : hhmm(p.startAt) + " UTC";
  $("start-sub").textContent = "runs to " + hhmm(p.endAt) + " UTC";
  $("saving").textContent = p.runNowValid ? p.savingPct.toFixed(1) + "%" : "n/a";
  $("avg").textContent = Math.round(p.windowAvg) + " g";
  $("avg-sub").textContent = p.runNowValid ? "gCO2/kWh vs " + Math.round(p.runNowAvg) + " if started now" : "gCO2/kWh";
  $("price").textContent = v.price.valid ? "GBP " + v.price.gbpMwh.toFixed(2) : "none";
  $("why").textContent = REASON[p.reason] + " Latest start that still meets the deadline: " + hhmm(v.latestStart) + " UTC.";
  $("chart").replaceChildren(chart(v, runSlots));
  const ev = $("events");
  ev.replaceChildren(...v.controller.events.map((e) => {
    const li = el("li");
    li.append(el("time", { datetime: e.at }, hhmm(e.at)), el("span", { class: "st " + e.state }, e.state), el("span", {}, e.note));
    return li;
  }));
  $("job-cost").textContent = "On a real controller this job makes " + v.controller.refreshes + " refresh" + (v.controller.refreshes === 1 ? "" : "es") + " (one every 2 h while it waits, each can move the start as the forecast is revised): " + gbp(v.controller.costGbp) + ".";
  const m = Math.floor(v.purchase.ageSeconds / 60);
  const ago = m < 1 ? "under a minute ago" : m === 1 ? "1 minute ago" : m + " minutes ago";
  const src = $("source");
  src.textContent = SOURCE[v.purchase.source].replace("AGO", ago).replace("ERR", v.purchase.error || "");
  src.className = "chip " + (v.purchase.source === "bought" ? "ok" : v.purchase.source === "cache" ? "info" : "warn");
  $("calls").replaceChildren(...v.purchase.calls.map((c) => {
    const tr = el("tr");
    const path = el("td"); path.appendChild(el("code", {}, "GET " + c.path));
    tr.append(path, el("td", { class: "num" }, String(c.status)), el("td", { class: "num" }, gbp(c.chargedGbp)), el("td", { class: "num" }, c.balanceGbp === null ? "-" : "GBP " + c.balanceGbp.toFixed(2)));
    tr.title = "request id " + (c.requestId || "-");
    return tr;
  }));
  $("budget").textContent = "Demo spend today on this server: " + gbp(v.budget.spentTodayGbp) + " of " + gbp(v.budget.dailyGbp) + ". Forecast bought at " + hhmm(v.purchase.boughtAt) + " UTC; reused for 10 minutes per region, so changing the job replans for free.";
  $("result").hidden = false;
}
let seq = 0;
async function run() {
  const q = new URLSearchParams();
  for (const k of ["region", "run_hours", "deadline_hours", "price_cap"]) q.set(k, $(k).value || "0");
  history.replaceState(null, "", "?" + q.toString());
  const mine = ++seq;
  $("result").classList.add("wait");
  $("go").disabled = true;
  try {
    const res = await fetch("/demo/twincat/plan?" + q.toString(), { headers: { accept: "application/json" } });
    const body = await res.json();
    if (mine !== seq) return;
    if (!res.ok) {
      $("status").textContent = body.message || "Something went wrong (HTTP " + res.status + ").";
      $("result").hidden = true;
      return;
    }
    $("status").textContent = "";
    render(body, q);
  } catch (e) {
    if (mine === seq) $("status").textContent = "Could not reach the gateway. Check your connection and try again.";
  } finally {
    if (mine === seq) { $("result").classList.remove("wait"); $("go").disabled = false; }
  }
}
const init = new URLSearchParams(location.search);
for (const k of ["region", "run_hours", "deadline_hours", "price_cap"]) if (init.get(k)) $(k).value = init.get(k);
$("go").addEventListener("click", run);
for (const k of ["region", "run_hours", "deadline_hours"]) $(k).addEventListener("change", run);
$("price_cap").addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
run();
`;

const label = (r: string) => r.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()).replace(" Merseyside", " & Merseyside");
const hours = (lo: number, hi: number, sel: number) => {
  const out: string[] = [];
  for (let h = lo; h <= hi; h += 0.5) out.push(`<option value="${h}"${h === sel ? " selected" : ""}>${h} h</option>`);
  return out.join("");
};

export function renderDemoPage(d: AppDeps, viewer?: Parameters<typeof pageShell>[1]["viewer"]): string {
  const body = `<div class="wrap">
<header class="page-head">
  <span class="overline">Live demo · Beckhoff TwinCAT 3</span>
  <h1>Run the load when the grid is cleanest</h1>
  <p class="lede">A TwinCAT controller gets a flexible job, like "run the chiller for 2 hours, finish within 12". It buys the regional carbon forecast and the latest imbalance price from this gateway, picks the cleanest window, and switches the load itself. This page runs the controller's own logic on data bought just now, through the same credits rail a site would use.</p>
</header>
<section class="card" aria-labelledby="job-h">
  <h3 id="job-h">The job</h3>
  <div class="controls">
    <div class="field"><label for="region">Grid region</label><select id="region">${REGIONS.map((r) => `<option value="${r}"${r === "london" ? " selected" : ""}>${label(r)}</option>`).join("")}</select></div>
    <div class="field"><label for="run_hours">Run time</label><select id="run_hours">${hours(0.5, 8, 2)}</select></div>
    <div class="field"><label for="deadline_hours">Finish within</label><select id="deadline_hours">${hours(1, 24, 12)}</select></div>
    <div class="field"><label for="price_cap">Price cap (GBP/MWh, 0 = off)</label><input id="price_cap" type="number" min="0" step="1" value="0" inputmode="decimal"></div>
    <button class="btn filled" id="go" type="button">Plan this job</button>
  </div>
</section>
<p class="alert error" id="status" role="alert"></p>
<div id="result" hidden aria-live="polite">
  <div class="decision">
    <div class="stat hero"><span>Start</span><b id="start"></b><span id="start-sub"></span></div>
    <div class="stat"><span>Less carbon than starting now</span><b id="saving"></b></div>
    <div class="stat"><span>Window average</span><b id="avg"></b><span id="avg-sub"></span></div>
    <div class="stat"><span>Latest system sell price</span><b id="price"></b><span>per MWh, Elexon</span></div>
  </div>
  <section class="card" aria-labelledby="fc-h">
    <h3 id="fc-h">Carbon forecast, next 24 hours</h3>
    <p class="why" id="why"></p>
    <div class="legend"><span><i class="run"></i>Chosen run window</span><span><i></i>Forecast gCO2/kWh, per half hour (NESO)</span></div>
    <div id="chart"></div>
  </section>
  <div class="split">
    <section class="card" aria-labelledby="ctl-h">
      <h3 id="ctl-h">What the controller does</h3>
      <p class="why">The PLC state machine, stepped minute by minute: fetch, wait, run, idle. If the feed is down or credits run out, it still starts at the latest start, so the job always finishes on time.</p>
      <ol class="events" id="events"></ol>
      <p class="foot" id="job-cost"></p>
    </section>
    <section class="card" aria-labelledby="buy-h">
      <h3 id="buy-h">What it bought</h3>
      <p><span class="chip" id="source"></span></p>
      <div class="scroll"><table class="calls"><thead><tr><th>Call</th><th class="num">HTTP</th><th class="num">Charged</th><th class="num">Balance after</th></tr></thead><tbody id="calls"></tbody></table></div>
      <p class="foot" id="budget"></p>
      <p class="foot">Paid with a prepaid GBP credits key (<code>Authorization: Bearer mk_…</code>). Refused calls (stale data, no credits) are never charged. Agents can buy the same data per request in USDC with x402.</p>
    </section>
  </div>
  <section class="card filled" aria-labelledby="how-h">
    <h3 id="how-h">Same logic as the PLC</h3>
    <p class="muted">The decision and the state machine on this page are the TypeScript twin of the Structured Text library (FB_PlanWindow, FB_LoadScheduler, FB_WearebaseFeed). Both are tested against the same 53 hand-computed cases, and the PLC runs them itself in PRG_SelfTest. Prices are per request: GBP 0.042 for the 24-hour forecast, GBP 0.010 for the latest price.</p>
  </section>
</div>
</div>`;
  return pageShell(d, { title: "TwinCAT carbon-aware scheduling", description: "Live demo: a Beckhoff TwinCAT controller buys the grid carbon forecast per request and runs flexible load in the cleanest window.", active: "demo", body, css: DEMO_CSS, script: DEMO_JS, viewer });
}
