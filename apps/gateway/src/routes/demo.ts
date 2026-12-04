import { Hono } from "hono";
import { z } from "zod";
import { REGIONS } from "@mx/twincat-demo/feed";
import { isMainnet } from "../config";
import type { AppDeps, AppEnv } from "../context";
import { DEMO_DEFAULTS, DemoUnavailable, TwincatDemo, type Purchase, type Region } from "../demo/twincat";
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
      return c.json({ ...view, receipts: await receiptsView(d, view.purchase.calls) });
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

/**
 * The receipts behind the plan, with where each one stands on chain: what the page shows after
 * every query. Status comes from the receipt store, so a receipt bought earlier shows its anchor
 * once the hourly batch lands.
 */
export async function receiptsView(d: AppDeps, calls: Purchase[]) {
  const rc = d.receipts;
  if (!rc) return { enabled: false as const };
  const explorer = isMainnet(d.cfg) ? "https://basescan.org" : "https://sepolia.basescan.org";
  const out = [];
  for (const call of calls) {
    if (!call.receipt) continue;
    const rec = await rc.issuer.get(call.receipt.id).catch(() => null);
    const b = rec?.batch ?? null;
    out.push({
      path: call.path,
      id: call.receipt.id,
      responseHash: call.receipt.responseHash,
      status: !rc.anchorContract ? "signed" : !b ? "queued" : b.status === "anchored" ? "anchored" : "submitted",
      anchoredAt: b?.anchoredAt?.toISOString() ?? null,
      txUrl: b?.txHash ? `${explorer}/tx/${b.txHash}` : null,
    });
  }
  return {
    enabled: true as const,
    signer: rc.issuer.signer,
    sellerAgentId: d.sellerIdentity?.agentId ?? null,
    signerIsAgentWallet: rc.agentWallet.status === "match",
    intervalMinutes: d.cfg.RECEIPT_ANCHOR_INTERVAL_MINUTES,
    calls: out,
  };
}

const DEMO_CSS = `
.page-head{padding:56px 0 24px}
.controls{display:grid;gap:0 20px;grid-template-columns:repeat(5,minmax(0,1fr)) auto;align-items:end}
.controls .btn{margin-bottom:18px;height:52px}
.hint-line{margin:-4px 0 0;font-size:14px;color:var(--on-surface-v)}
.verdict{margin:24px 0;padding:24px 28px;border-radius:24px;background:var(--primary-container);color:var(--on-primary-container)}
.verdict .big{margin:0;font:400 32px/1.25 var(--font-display);color:inherit}
.verdict .sub{margin:8px 0 0;font-size:16px;color:inherit}
.verdict.flash{animation:flash 1.2s var(--ease-std)}
@keyframes flash{0%{box-shadow:0 0 0 6px var(--primary)}100%{box-shadow:0 0 0 0 transparent}}
.play-head{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.play-head h3{margin:0}
.play-grid{display:grid;gap:16px;grid-template-columns:minmax(0,1.1fr) repeat(3,minmax(0,1fr));margin:20px 0 8px}
.pstat{background:var(--surface);border:1px solid var(--outline-v);border-radius:16px;padding:16px}
.pstat span{display:block;font-size:13px;color:var(--on-surface-v)}
.pstat b{display:block;font:400 26px/1.25 var(--font-display);font-variant-numeric:tabular-nums;margin:2px 0}
.machine{display:flex;align-items:center;gap:14px;border-radius:16px;padding:12px 16px;background:var(--surface-chh);color:var(--on-surface-v);transition:background .3s var(--ease-std),color .3s var(--ease-std)}
.machine.on{background:var(--tertiary-container);color:var(--on-tertiary-container)}
.machine svg{flex:none}.machine .fan{transform-box:fill-box;transform-origin:center}
.machine.on .fan{animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.machine b{display:block;font:500 18px/1.3 var(--font-display);color:inherit}.machine span{font-size:13px}
.done{margin:12px 0 0;padding:14px 16px;border-radius:12px;background:var(--tertiary-container);color:var(--on-tertiary-container);font-weight:500}
.why{margin:0 0 8px;color:var(--on-surface-v)}
#chart{overflow-x:auto}
.chart{width:100%;height:auto;display:block;margin:8px 0 4px}
.chart .bar{fill:var(--surface-chh)}.chart .bar.run{fill:var(--chart-2)}.chart .bar.late{fill:var(--surface-c)}
.chart .cf{fill:none;stroke:var(--chart-3);stroke-width:2;stroke-dasharray:4 3}
.chart .none{fill:none;stroke:var(--outline-v);stroke-dasharray:3 3}
.chart .tick{fill:var(--on-surface-v);font:12px var(--font)}
.chart .deadline{stroke:var(--error);stroke-width:2;stroke-dasharray:6 4}.chart .dl{fill:var(--error);font:500 12px var(--font)}
.chart .nowline{stroke:var(--primary);stroke-width:2}.chart .nl{fill:var(--primary);font:500 12px var(--font)}
.chart .cursor{stroke:var(--on-surface);stroke-width:2}
.legend{display:flex;flex-wrap:wrap;gap:6px 20px;font-size:13px;color:var(--on-surface-v);margin:0 0 8px}
.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px;background:var(--surface-chh)}.legend i.run{background:var(--chart-2)}
.legend i.cf{background:none;border:2px dashed var(--chart-3)}
details.eng{margin:24px 0}
details.eng>summary{cursor:pointer;font:500 18px/1.3 var(--font-display);list-style-position:outside}
details.eng[open]>summary{margin-bottom:16px}
.facts{display:grid;gap:16px;grid-template-columns:repeat(4,minmax(0,1fr));margin:0 0 24px}
.split{display:grid;gap:24px;grid-template-columns:minmax(0,1fr) minmax(0,1fr);margin:0 0 24px}
.events{list-style:none;margin:0;padding:0}
.events li{display:grid;grid-template-columns:64px 72px 1fr;gap:12px;padding:10px 8px;border-top:1px solid var(--outline-v);font-size:14px;border-radius:8px}
.events li.now{background:var(--secondary-container)}
.events time{font-variant-numeric:tabular-nums;font-weight:500}
.st{font:600 11px/20px var(--mono);letter-spacing:.5px;text-transform:uppercase;border-radius:6px;text-align:center;background:var(--surface-chh)}
.st.run{background:var(--tertiary-container);color:var(--on-tertiary-container)}.st.fetch{background:var(--primary-container);color:var(--on-primary-container)}
.calls td code{white-space:normal;overflow-wrap:anywhere;font-size:13px}
.foot{font-size:14px;color:var(--on-surface-v);margin:12px 0 0}
.receipt .rc-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.receipt .rc-head h3{margin:0}
.rc-list{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:10px}
.rc-list li{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) minmax(0,1fr);gap:12px;align-items:center;padding:12px 14px;border-radius:12px;background:var(--surface);border:1px solid var(--outline-v);font-size:14px}
.rc-list span{display:block;font-size:12px;color:var(--on-surface-v)}
.rc-list code{font-size:13px;overflow-wrap:anywhere}
#status:empty{display:none}
.wait{opacity:.5;transition:opacity .2s}
@media (max-width:1100px){.controls{grid-template-columns:repeat(3,minmax(0,1fr))}.controls .btn{grid-column:1/-1}}
@media (max-width:720px){.rc-list li{grid-template-columns:minmax(0,1fr)}}
@media (max-width:960px){.play-grid,.facts{grid-template-columns:repeat(2,minmax(0,1fr))}.play-grid .machine,.play-grid .pstat:last-child{grid-column:1/-1}.split{grid-template-columns:minmax(0,1fr)}.verdict .big{font-size:26px}}
@media (max-width:520px){.chart{width:760px;max-width:none}.controls,.facts{grid-template-columns:minmax(0,1fr)}.verdict{padding:20px}.verdict .big{font-size:22px}.pstat b{font-size:22px}}
`;

/**
 * The replay's arithmetic, kept apart so tests can run it: CO2 so far for a run of `n` half-hour
 * slots from slot `s0`, started at `startMs`, at time `tMs`. Each slot burns its own forecast
 * intensity over its half hour, so at the end the total is the window average × power × hours,
 * the same figure the plan's saving is computed from.
 */
export const PLAYBACK_CORE = `
const SLOT_MS = 1800000;
// Shown kilograms are rounded, and a saving is the difference of the shown figures, so the page's sums add up.
const kgR = (v) => (Math.abs(v) < 10 ? Math.round(v * 10) / 10 : Math.round(v));
const kg = (v) => { const r = kgR(v); return (Math.abs(r) < 10 ? r.toFixed(1) : r.toLocaleString("en-GB")) + " kg"; };
const kgDiff = (a, b) => kg(kgR(a) - kgR(b));
function kgSoFar(slots, s0, n, startMs, tMs, kw) {
  let g = 0;
  for (let k = 0; k < n; k++) {
    const s = slots[s0 + k];
    if (!s || s.gco2 === null) continue;
    g += s.gco2 * Math.min(1, Math.max(0, (tMs - (startMs + k * SLOT_MS)) / SLOT_MS));
  }
  return (g * kw * 0.5) / 1000;
}
function stateAt(events, tMs) {
  let cur = null;
  for (const e of events) { if (Date.parse(e.at) <= tMs) cur = e; else break; }
  return cur;
}
function playSpan(v) {
  const a = Date.parse(v.now), ev = v.controller.events;
  const last = ev.length ? Date.parse(ev[ev.length - 1].at) : a;
  const edge = Date.parse(v.slotStart) + v.slots.length * SLOT_MS;
  return [a, Math.min(edge, Math.max(Date.parse(v.plan.endAt), last) + SLOT_MS)];
}
`;

export const DEMO_JS = PLAYBACK_CORE + `
const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";
const hhmm = (iso) => iso.slice(11, 16);
const hhmmMs = (ms) => new Date(ms).toISOString().slice(11, 16);
const gbp = (v) => "GBP " + v.toFixed(3);
const dur = (ms) => { const m = Math.round(ms / 60000), h = Math.floor(m / 60); return (h ? h + " h " : "") + (m % 60 ? (m % 60) + " min" : h ? "" : "0 min"); };
const REASON = {
  carbon_window: "Lowest average carbon window that still finishes before the deadline.",
  must_run: "No slack before the deadline, so the controller starts now.",
  negative_price: "The imbalance price is below zero: the site is paid to consume, so it starts now.",
  price_cap_defer: "Power is at or above the price cap now, so the start moves to the best later window.",
  no_data_failsafe: "No complete forecast window: the controller starts now so the job still finishes.",
};
const NOW_WHY = {
  carbon_window: "right now is already the cleanest time.",
  must_run: "there's no slack left before the deadline.",
  negative_price: "the grid is paying sites to use power right now.",
  no_data_failsafe: "there's no full forecast, so the controller plays safe and finishes on time.",
  price_cap_defer: "right now is the best it can do.",
};
const STATE = {
  fetch: ["Buying the forecast", "fetch"],
  wait: ["Waiting for clean power", "wait"],
  run: ["Running", "run"],
  idle: ["Job done", "idle"],
};
const SOURCE = {
  bought: "Bought just now",
  cache: "Reused: bought AGO",
  budget: "Today's demo budget is spent: showing data bought AGO",
  fallback: "The refresh failed (ERR): showing data bought AGO",
};
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
function el(tag, attrs, text) {
  const e = tag.startsWith("svg:") ? document.createElementNS(SVG, tag.slice(4)) : document.createElement(tag);
  for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  return e;
}
const W = 960, H = 260, TOP = 24, BOTTOM = 28;
function chart(v, runSlots) {
  const n = v.slots.length, bw = W / Math.max(n, 1);
  const vals = v.slots.map((s) => s.gco2).filter((x) => x !== null);
  const max = Math.max(1, ...vals);
  const svg = el("svg:svg", { viewBox: "0 0 " + W + " " + H, class: "chart", role: "img", "aria-label": "Carbon intensity forecast per half hour, with the chosen run window" });
  const startIdx = v.plan.start;
  const dlIdx = (Date.parse(v.deadline) - Date.parse(v.slotStart)) / SLOT_MS;
  v.slots.forEach((s, i) => {
    const x = i * bw + 1;
    if (s.gco2 === null) {
      svg.appendChild(el("svg:rect", { x, y: TOP, width: bw - 2, height: H - TOP - BOTTOM, class: "none" }));
      return;
    }
    const h = (s.gco2 / max) * (H - TOP - BOTTOM);
    const run = i >= startIdx && i < startIdx + runSlots;
    const r = el("svg:rect", { x, y: H - BOTTOM - h, width: bw - 2, height: h, rx: 2, class: "bar" + (run ? " run" : i >= dlIdx ? " late" : "") });
    r.appendChild(el("svg:title", {}, hhmm(s.from) + " UTC: " + Math.round(s.gco2) + " gCO2/kWh"));
    svg.appendChild(r);
    if (i % 4 === 0) svg.appendChild(el("svg:text", { x: x, y: H - 8, class: "tick" }, hhmm(s.from)));
  });
  if (startIdx > 0 && v.plan.runNowValid) {
    const cfMax = Math.max(...v.slots.slice(0, runSlots).map((s) => s.gco2 || 0));
    const h = (cfMax / max) * (H - TOP - BOTTOM);
    svg.appendChild(el("svg:rect", { x: 0.5, y: H - BOTTOM - h - 3, width: runSlots * bw - 1, height: h + 3, rx: 3, class: "cf" }));
  }
  const xOf = (ms) => ((ms - Date.parse(v.slotStart)) / SLOT_MS) * bw;
  const nx = xOf(Date.parse(v.now));
  svg.appendChild(el("svg:line", { x1: nx, x2: nx, y1: 4, y2: H - BOTTOM, class: "nowline" }));
  svg.appendChild(el("svg:text", { x: nx + 4, y: 14, class: "nl" }, "now"));
  {
    const dx = Math.min(dlIdx, n) * bw - (dlIdx >= n ? 2 : 0); // a deadline past the last bar sits on the edge
    svg.appendChild(el("svg:line", { x1: dx, x2: dx, y1: 4, y2: H - BOTTOM, class: "deadline" }));
    svg.appendChild(el("svg:text", { x: dx - 4, y: 14, class: "dl", "text-anchor": "end" }, "deadline " + hhmm(v.deadline)));
  }
  const cursor = el("svg:line", { x1: nx, x2: nx, y1: 4, y2: H - BOTTOM, class: "cursor" });
  svg.appendChild(cursor);
  return { svg, cursor, xOf };
}

// The replay: the controller's night, from now to just after the job, in about 12 seconds.
const PLAY_MS = 12000;
let P = null; // { v, runSlots, span, t, cursor, xOf, playing, raf, last }
const kw = () => { const x = Number($("power").value); return Number.isFinite(x) && x > 0 ? x : 0; };
function frame(t) {
  const { v, runSlots, span } = P;
  P.t = t;
  const ms = Date.parse(v.now), startMs = Date.parse(v.plan.startAt), endMs = Date.parse(v.plan.endAt);
  $("clock").textContent = hhmmMs(t);
  const e = stateAt(v.controller.events, t);
  const st = STATE[e ? e.state : "wait"] || STATE.wait;
  $("pstate").textContent = st[0];
  $("pnote").textContent = e ? e.note : "";
  const on = t >= startMs && t < endMs;
  $("machine").classList.toggle("on", on);
  $("machine-state").textContent = on ? "On, running in clean power" : t >= endMs ? "Off, job done" : "Off, waiting";
  const power = kw();
  const mine = kgSoFar(v.slots, v.plan.start, runSlots, startMs, t, power);
  $("kg").textContent = kg(mine);
  const cfShown = v.plan.start > 0 && v.plan.runNowValid;
  $("kg-cf").textContent = cfShown ? "vs " + kg(kgSoFar(v.slots, 0, runSlots, ms, t, power)) + " if started now" : "for this run";
  const x = Math.max(0, P.xOf(t));
  P.cursor.setAttribute("x1", x); P.cursor.setAttribute("x2", x);
  for (const li of $("events").children) li.classList.toggle("now", e !== null && li.dataset.at === e.at);
  const end = t >= span[1];
  $("done").hidden = !end;
  if (end) {
    const total = kgSoFar(v.slots, v.plan.start, runSlots, startMs, span[1], power);
    const cf = kgSoFar(v.slots, 0, runSlots, ms, span[1], power);
    $("done").textContent = cfShown
      ? "Job done at " + hhmm(v.plan.endAt) + " UTC. This run: " + kg(total) + " of CO2. Starting at once: " + kg(cf) + ". "
        + (cf > total ? "Saved " + kgDiff(cf, total) + ", " + v.plan.savingPct.toFixed(1) + "% less, for the same work." : "Waiting costs " + kgDiff(total, cf) + " more CO2 here, to keep under the price cap.")
      : "Job done at " + hhmm(v.plan.endAt) + " UTC: " + kg(total) + " of CO2.";
  }
  $("play").textContent = P.playing ? "Pause" : end ? "Replay" : t > span[0] ? "Resume" : "Play tonight";
}
function tick(now) {
  if (!P || !P.playing) return;
  const step = ((now - P.last) / PLAY_MS) * (P.span[1] - P.span[0]);
  P.last = now;
  const t = Math.min(P.span[1], P.t + step);
  if (t >= P.span[1]) P.playing = false;
  frame(t);
  if (P.playing) P.raf = requestAnimationFrame(tick);
}
function play() {
  if (!P) return;
  if (P.playing) { P.playing = false; cancelAnimationFrame(P.raf); frame(P.t); return; }
  if (P.t >= P.span[1]) P.t = P.span[0];
  if (reduced) { frame(P.span[1]); return; }
  P.playing = true; P.last = performance.now();
  P.raf = requestAnimationFrame(tick);
}
const watcher = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => { for (const en of entries) if (en.isIntersecting && P && !P.auto) { P.auto = true; if (!reduced) play(); } }, { threshold: 0.4 })
  : null;

function render(v, q) {
  const p = v.plan, runSlots = Number(q.get("run_hours")) * 2, power = kw();
  const runH = runSlots / 2;
  const verdict = $("verdict");
  if (p.start > 0) {
    $("v-big").textContent = p.reason === "price_cap_defer"
      ? "Wait. Start at " + hhmm(p.startAt) + " UTC: power is above your price cap now."
      : "Wait. Start at " + hhmm(p.startAt) + " UTC instead of now" + (p.runNowValid && p.savingPct > 0 ? ": " + p.savingPct.toFixed(1) + "% less CO2." : ".");
  } else {
    $("v-big").textContent = "Start now: " + (NOW_WHY[p.reason] || NOW_WHY.carbon_window);
  }
  const slack = Date.parse(v.deadline) - Date.parse(p.endAt);
  const savedKg = p.runNowValid ? ((p.runNowAvg - p.windowAvg) * power * runH) / 1000 : 0;
  const savedTxt = kgDiff((p.runNowAvg * power * runH) / 1000, (p.windowAvg * power * runH) / 1000);
  $("v-sub").textContent = "Runs " + hhmm(p.startAt) + " to " + hhmm(p.endAt) + " UTC, " + (slack > 60000 ? dur(slack) + " before" : "right on") + " the deadline (" + hhmm(v.deadline) + ")."
    + (p.start > 0 && p.runNowValid && power > 0 && savedKg > 0 ? " For a " + power.toLocaleString("en-GB") + " kW load that saves " + savedTxt + " of CO2." : "");
  verdict.classList.remove("flash"); void verdict.offsetWidth; verdict.classList.add("flash");

  $("start").textContent = p.runNow ? "Now" : hhmm(p.startAt) + " UTC";
  $("start-sub").textContent = "runs to " + hhmm(p.endAt) + " UTC";
  $("saving").textContent = p.runNowValid ? p.savingPct.toFixed(1) + "%" : "n/a";
  $("avg").textContent = Math.round(p.windowAvg) + " g";
  $("avg-sub").textContent = p.runNowValid ? "gCO2/kWh vs " + Math.round(p.runNowAvg) + " if started now" : "gCO2/kWh";
  $("price").textContent = v.price.valid ? "GBP " + v.price.gbpMwh.toFixed(2) : "none";
  $("why").textContent = REASON[p.reason] + " Latest start that still meets the deadline: " + hhmm(v.latestStart) + " UTC.";
  $("cf-legend").hidden = !(p.start > 0 && p.runNowValid);
  const c = chart(v, runSlots);
  $("chart").replaceChildren(c.svg);
  const ev = $("events");
  ev.replaceChildren(...v.controller.events.map((e) => {
    const li = el("li");
    li.dataset.at = e.at;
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
  renderReceipts(v.receipts);
  $("result").hidden = false;

  if (P) { P.playing = false; cancelAnimationFrame(P.raf); }
  const span = playSpan(v);
  const wasSeen = P !== null && P.auto;
  P = { v, runSlots, span, t: span[0], cursor: c.cursor, xOf: c.xOf, playing: false, raf: 0, last: 0, auto: false };
  frame(span[0]);
  // First plan: play when the panel scrolls into view. A changed job: play again at once.
  if (wasSeen) { P.auto = true; if (!reduced) play(); }
  else if (watcher) { watcher.unobserve($("replay")); watcher.observe($("replay")); }
}
const RC_STATUS = {
  anchored: ["Anchored on Base", "ok"],
  submitted: ["Anchor sent to Base", "info"],
  queued: ["Signed, joins the next anchor", "info"],
  signed: ["Signed", "info"],
};
const short = (h) => h.slice(0, 10) + "…" + h.slice(-6);
function renderReceipts(r) {
  const card = $("receipt-card");
  card.hidden = !r || !r.enabled || r.calls.length === 0;
  if (card.hidden) return;
  const worst = r.calls.every((x) => x.status === "anchored") ? "anchored" : r.calls.some((x) => x.status === "submitted") ? "submitted" : r.calls[0].status;
  const s = RC_STATUS[worst];
  $("rc-status").textContent = s[0];
  $("rc-status").className = "chip " + s[1];
  $("rc-who").textContent = (r.sellerAgentId && r.signerIsAgentWallet ? "Signed by our ERC-8004 agent #" + r.sellerAgentId + " (its registered wallet, " + short(r.signer) + ")" : "Signed by our receipt key (" + short(r.signer) + ")")
    + (worst === "anchored" ? ", and anchored on Base, so anyone can check it later without asking us." : ". Every " + r.intervalMinutes + " minutes the receipts are anchored on Base, so anyone can check them later without asking us.");
  $("rc-list").replaceChildren(...r.calls.map((x) => {
    const li = el("li");
    const a = el("div"); a.append(el("span", {}, "Receipt for GET " + x.path.split("?")[0]));
    const link = el("a", { href: "/v1/receipts/" + x.id }); link.appendChild(el("code", {}, x.id)); a.appendChild(link);
    const b = el("div"); b.append(el("span", {}, "Fingerprint of the data (SHA-256)"), el("code", {}, short(x.responseHash)));
    const c = el("div"); c.append(el("span", {}, "On chain"));
    if (x.txUrl) { const t = el("a", { href: x.txUrl, rel: "noopener" }, RC_STATUS[x.status][0] + (x.anchoredAt ? " " + hhmm(x.anchoredAt) + " UTC" : "")); c.appendChild(t); }
    else c.appendChild(el("b", {}, RC_STATUS[x.status][0]));
    li.append(a, b, c);
    return li;
  }));
}
let seq = 0;
async function run() {
  const q = new URLSearchParams();
  for (const k of ["region", "run_hours", "deadline_hours", "price_cap"]) q.set(k, $(k).value || "0");
  q.set("kw", String(kw()));
  history.replaceState(null, "", "?" + q.toString());
  q.delete("kw");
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
if (init.get("kw")) $("power").value = init.get("kw");
$("go").addEventListener("click", run);
$("play").addEventListener("click", play);
for (const k of ["region", "run_hours", "deadline_hours"]) $(k).addEventListener("change", run);
$("price_cap").addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
// Power only scales the kilograms: no new data, so redraw in place.
$("power").addEventListener("input", () => {
  if (!P) return;
  const q = new URLSearchParams(location.search); q.set("kw", String(kw())); history.replaceState(null, "", "?" + q.toString());
  const p = P.v.plan, runH = P.runSlots / 2, power = kw();
  const sub = $("v-sub").textContent.replace(/ For a .*$/, "");
  const saved = ((p.runNowAvg - p.windowAvg) * power * runH) / 1000;
  $("v-sub").textContent = sub + (p.start > 0 && p.runNowValid && power > 0 && saved > 0 ? " For a " + power.toLocaleString("en-GB") + " kW load that saves " + kgDiff((p.runNowAvg * power * runH) / 1000, (p.windowAvg * power * runH) / 1000) + " of CO2." : "");
  frame(P.t);
});
run();
`;

const label = (r: string) => r.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()).replace(" Merseyside", " & Merseyside");
const hours = (lo: number, hi: number, sel: number) => {
  const out: string[] = [];
  for (let h = lo; h <= hi; h += 0.5) out.push(`<option value="${h}"${h === sel ? " selected" : ""}>${h} h</option>`);
  return out.join("");
};

const MACHINE = `<svg width="56" height="56" viewBox="0 0 56 56" aria-hidden="true"><rect x="3" y="3" width="50" height="50" rx="12" fill="none" stroke="currentColor" stroke-width="3"/><g class="fan"><circle cx="28" cy="28" r="4" fill="currentColor"/><path d="M28 24c-2-8 6-12 9-8-3 1-6 4-9 8zM32 28c8-2 12 6 8 9-1-3-4-6-8-9zM28 32c2 8-6 12-9 8 3-1 6-4 9-8zM24 28c-8 2-12-6-8-9 1 3 4 6 8 9z" fill="currentColor"/></g></svg>`;

export function renderDemoPage(d: AppDeps, viewer?: Parameters<typeof pageShell>[1]["viewer"]): string {
  const body = `<div class="wrap">
<header class="page-head">
  <span class="overline">Live demo · Beckhoff TwinCAT 3</span>
  <h1>Run the load when the grid is cleanest</h1>
  <p class="lede">A site has a flexible job: run the chiller for 2 hours, any time in the next 12. The grid is dirtier at some hours (more gas) and cleaner at others (more wind). A Beckhoff controller buys the carbon forecast from our API, picks the cleanest hours and switches the chiller itself. This page did that just now, with live data. Press play to watch tonight's run.</p>
</header>
<section class="card" aria-labelledby="job-h">
  <h3 id="job-h">The job</h3>
  <div class="controls">
    <div class="field"><label for="region">Grid region</label><select id="region">${REGIONS.map((r) => `<option value="${r}"${r === "london" ? " selected" : ""}>${label(r)}</option>`).join("")}</select></div>
    <div class="field"><label for="run_hours">Run time</label><select id="run_hours">${hours(0.5, 8, 2)}</select></div>
    <div class="field"><label for="deadline_hours">Finish within</label><select id="deadline_hours">${hours(1, 24, 12)}</select></div>
    <div class="field"><label for="power">Load power (kW)</label><input id="power" type="number" min="1" step="1" value="100" inputmode="decimal"></div>
    <div class="field"><label for="price_cap">Price cap (GBP/MWh, 0 = off)</label><input id="price_cap" type="number" min="0" step="1" value="0" inputmode="decimal"></div>
    <button class="btn filled" id="go" type="button">Update plan</button>
  </div>
  <p class="hint-line">Change any setting and the plan updates at once. A new region buys fresh data from the API.</p>
</section>
<p class="alert error" id="status" role="alert"></p>
<div id="result" hidden>
  <div class="verdict" id="verdict" aria-live="polite"><p class="big" id="v-big"></p><p class="sub" id="v-sub"></p></div>
  <section class="card receipt" id="receipt-card" aria-labelledby="rc-h" hidden>
    <div class="rc-head"><h3 id="rc-h">Receipt for this purchase</h3><span class="chip" id="rc-status"></span></div>
    <p class="why" id="rc-who"></p>
    <ul class="rc-list" id="rc-list"></ul>
    <p class="foot">Each paid call returns a signed receipt (the <code>X-Receipt</code> header): what was bought, a fingerprint of the exact data, who paid and when. It is part of the evidence trail for Scope 2 reporting: which grid data drove each decision, provably unchanged.</p>
  </section>
  <section class="card" id="replay" aria-labelledby="play-h">
    <div class="play-head"><h3 id="play-h">Tonight, replayed</h3><button class="btn tonal" id="play" type="button">Play tonight</button></div>
    <div class="play-grid">
      <div class="machine" id="machine">${MACHINE}<div><b>Chiller</b><span id="machine-state">Off, waiting</span></div></div>
      <div class="pstat"><span>Time (UTC)</span><b id="clock"></b></div>
      <div class="pstat"><span>Controller</span><b id="pstate"></b><span id="pnote"></span></div>
      <div class="pstat"><span>CO2 from this run</span><b id="kg"></b><span id="kg-cf"></span></div>
    </div>
    <div class="legend"><span><i class="run"></i>Chosen hours</span><span id="cf-legend"><i class="cf"></i>If started now</span><span><i></i>Forecast gCO2/kWh, per half hour (NESO)</span></div>
    <div id="chart"></div>
    <p class="why" id="why"></p>
    <p class="done" id="done" hidden></p>
  </section>
  <details class="card eng">
    <summary>For engineers: the numbers, the controller's timeline and what it bought</summary>
    <div class="facts">
      <div class="pstat"><span>Start</span><b id="start"></b><span id="start-sub"></span></div>
      <div class="pstat"><span>Less carbon than starting now</span><b id="saving"></b></div>
      <div class="pstat"><span>Window average</span><b id="avg"></b><span id="avg-sub"></span></div>
      <div class="pstat"><span>Latest system sell price</span><b id="price"></b><span>per MWh, Elexon</span></div>
    </div>
    <div class="split">
      <section aria-labelledby="ctl-h">
        <h3 id="ctl-h">What the controller does</h3>
        <p class="why">The PLC state machine, stepped minute by minute: fetch, wait, run, idle. If the feed is down or credits run out, it still starts at the latest start, so the job always finishes on time.</p>
        <ol class="events" id="events"></ol>
        <p class="foot" id="job-cost"></p>
      </section>
      <section aria-labelledby="buy-h">
        <h3 id="buy-h">What it bought</h3>
        <p><span class="chip" id="source"></span></p>
        <div class="scroll"><table class="calls"><thead><tr><th>Call</th><th class="num">HTTP</th><th class="num">Charged</th><th class="num">Balance after</th></tr></thead><tbody id="calls"></tbody></table></div>
        <p class="foot" id="budget"></p>
        <p class="foot">Paid with a prepaid GBP credits key (<code>Authorization: Bearer mk_…</code>). Refused calls (stale data, no credits) are never charged. Agents can buy the same data per request in USDC with x402.</p>
      </section>
    </div>
    <p class="muted">Same logic as the PLC: the decision and the state machine on this page are the TypeScript twin of the Structured Text library (FB_PlanWindow, FB_LoadScheduler, FB_AIRivetFeed). Both are tested against the same 53 hand-computed cases, and the PLC runs them itself in PRG_SelfTest. Prices are per request: GBP 0.042 for the 24-hour forecast, GBP 0.010 for the latest price.</p>
  </details>
</div>
</div>`;
  return pageShell(d, { title: "TwinCAT carbon-aware scheduling", description: "Live demo: a Beckhoff TwinCAT controller buys the grid carbon forecast per request and runs flexible load in the cleanest window.", active: "demo", body, css: DEMO_CSS, script: DEMO_JS, viewer });
}
