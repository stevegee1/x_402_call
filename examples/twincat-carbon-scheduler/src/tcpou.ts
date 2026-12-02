/**
 * Turns twincat/src/*.st (the hand-written source of truth) into the XML files a TwinCAT 3 PLC
 * project imports (.TcPOU, .TcDUT, .TcGVL), and generates PRG_SelfTest from test/vectors.json.
 * Deterministic: the same sources always give byte-identical files (stable GUIDs from the object
 * name), so `pnpm build:twincat --check` and test/tcpou.test.ts can prove the generated files
 * are current.
 *
 * Source format: an optional leading comment, the declaration, then a line `// @implementation`
 * and the body (POUs only). DUTs (TYPE) and GVLs (VAR_GLOBAL) have no body.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REASON_CODE, type Reason } from "./plan";

export type Kind = "POU" | "DUT" | "GVL";
export interface StObject {
  name: string;
  kind: Kind;
  declaration: string;
  implementation: string;
}

export const IMPLEMENTATION_MARKER = "// @implementation";
const PRODUCT_VERSION = "3.1.4024.12";

/** Strips (* *) and // comments and '…' strings, for keyword scanning only. */
export function stripComments(src: string): string {
  return src.replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\/\/[^\n]*/g, " ").replace(/'(?:\$.|[^'$])*'/g, "''");
}

export function parseSt(name: string, text: string): StObject {
  const code = stripComments(text);
  const kind: Kind = /^\s*(?:\{[^}]*\}\s*)*TYPE\b/m.test(code) ? "DUT" : /\bVAR_GLOBAL\b/.test(code) ? "GVL" : "POU";
  const header = /\b(FUNCTION_BLOCK|FUNCTION|PROGRAM|TYPE)\s+(\w+)/.exec(code);
  if (kind !== "GVL" && header?.[2] !== name) throw new Error(`${name}.st declares ${header?.[2] ?? "nothing"}; the file name must match`);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const at = lines.indexOf(IMPLEMENTATION_MARKER);
  if (kind === "POU" && at < 0) throw new Error(`${name}.st: a POU needs a line '${IMPLEMENTATION_MARKER}'`);
  if (kind !== "POU" && at >= 0) throw new Error(`${name}.st: a ${kind} has no implementation`);
  const trim = (ls: string[]) => ls.join("\n").replace(/^\n+|\s+$/g, "");
  const declaration = trim(at < 0 ? lines : lines.slice(0, at));
  const implementation = at < 0 ? "" : trim(lines.slice(at + 1));
  if ((declaration + implementation).includes("]]>")) throw new Error(`${name}.st contains ']]>' which cannot go in CDATA`);
  return { name, kind, declaration, implementation };
}

/** A stable GUID per object name, so regenerating never churns the files. */
export function guid(name: string): string {
  const h = createHash("sha1").update(`wearebase-twincat:${name}`).digest("hex"); // pre-rebrand seed, kept so unchanged objects keep their GUIDs
  return `{${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}}`;
}

export const extensionOf = (k: Kind) => (k === "POU" ? ".TcPOU" : k === "DUT" ? ".TcDUT" : ".TcGVL");

export function toXml(o: StObject): string {
  const head = `<?xml version="1.0" encoding="utf-8"?>\n<TcPlcObject Version="1.1.0.1" ProductVersion="${PRODUCT_VERSION}">\n`;
  const decl = `    <Declaration><![CDATA[${o.declaration}\n]]></Declaration>\n`;
  if (o.kind === "DUT") return `${head}  <DUT Name="${o.name}" Id="${guid(o.name)}">\n${decl}  </DUT>\n</TcPlcObject>\n`;
  if (o.kind === "GVL") return `${head}  <GVL Name="${o.name}" Id="${guid(o.name)}" ParameterList="False">\n${decl}  </GVL>\n</TcPlcObject>\n`;
  return (
    `${head}  <POU Name="${o.name}" Id="${guid(o.name)}" SpecialFunc="None">\n${decl}` +
    `    <Implementation>\n      <ST><![CDATA[${o.implementation}\n]]></ST>\n    </Implementation>\n  </POU>\n</TcPlcObject>\n`
  );
}

// ---- PRG_SelfTest from the shared vectors ----

export interface Vectors {
  filetime: Array<{ name: string; filetime: string; unix: number }>;
  iso: Array<{ name: string; unix: number; iso: string }>;
  isoParseOnly: Array<{ name: string; iso: string; unix: number }>;
  plan: Array<{
    name: string;
    slots: Array<number | null>;
    runSlots: number;
    deadlineSlots: number;
    priceValid: boolean;
    priceGbpMwh: number;
    priceCapGbpMwh: number;
    expect: { start: number; reason: Reason; windowAvg: number; runNowAvg: number; runNowValid: boolean; savingPct: number };
  }>;
}

export type ScheduleAnswer = { forecast: { base: number; dips: Array<{ slot: number; len: number; gco2: number }> } } | { error: string; charged: number } | { hang: true };
export interface ScheduleVectors {
  t0: string;
  minutes: number;
  scenarios: Array<{
    name: string;
    config: { runSlots: number; deadlineSlots: number; priceCapGbpMwh: number; replanSeconds: number; retrySeconds: number };
    abortMinute: number;
    answers: ScheduleAnswer[];
    expect: { onMinute: number; offMinute: number; startReason: number; refreshes: number; chargedCalls: number; lastError: string };
  }>;
}
/** Half-hours in each scripted forecast. */
export const SCRIPTED_HORIZON = 48;

const REASON_NAME: Record<Reason, string> = {
  carbon_window: "CARBON_WINDOW",
  must_run: "MUST_RUN",
  negative_price: "NEGATIVE_PRICE",
  price_cap_defer: "PRICE_CAP_DEFER",
  no_data_failsafe: "NO_DATA_FAILSAFE",
};

/** An LREAL literal that round-trips the double exactly. */
export function lreal(n: number): string {
  const s = String(n);
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  return /[.eE]/.test(s) ? s.replace("e", "E") : `${s}.0`;
}
/** An ST string literal ($ escapes per IEC 61131-3); names are kept short enough for STRING(255). */
export const stString = (s: string) => `'${s.replace(/\$/g, "$$$$").replace(/'/g, "$$'")}'`;

function check(cond: string, name: string): string {
  return [
    `bOk := ${cond};`,
    "IF bOk THEN",
    "    nPassed := nPassed + 1;",
    "ELSE",
    "    nFailed := nFailed + 1;",
    "    IF LEN(sFirstFailure) = 0 THEN",
    `        sFirstFailure := ${stString(name.slice(0, 200))};`,
    "    END_IF",
    "END_IF",
  ].join("\n");
}

function answerSt(a: ScheduleAnswer): string {
  if ("hang" in a) return "        // hang: busy forever";
  if ("error" in a) return `        bFError := TRUE;\n        sFError := ${stString(a.error)};\n        nFCharged := ${a.charged};`;
  const dips = a.forecast.dips
    .map((d) => `            IF nBase + INT_TO_LINT(i) >= ${d.slot} AND nBase + INT_TO_LINT(i) < ${d.slot + d.len} THEN\n                aFeed[i].fGco2 := ${lreal(d.gco2)};\n            END_IF`)
    .join("\n");
  return [
    "        nFStart := F_SlotStart(nNow);",
    `        nFSlots := ${SCRIPTED_HORIZON};`,
    "        nBase := (nFStart - nT0) / GVL_AIRivet.SLOT_SECONDS;",
    `        FOR i := 0 TO ${SCRIPTED_HORIZON - 1} DO`,
    `            aFeed[i].fGco2 := ${lreal(a.forecast.base)};`,
    "            aFeed[i].bValid := TRUE;",
    ...(dips ? [dips] : []),
    "        END_FOR",
    "        bFDone := TRUE;",
    "        nFCharged := 2;",
  ].join("\n");
}

function scenarioSt(sv: ScheduleVectors, k: number): string {
  const sc = sv.scenarios[k - 1]!;
  const c = sc.config;
  const e = sc.expect;
  const reason = Object.entries(REASON_CODE).find(([, code]) => code === e.startReason)![0] as Reason;
  return [
    `${k}: // schedule: ${sc.name}`,
    "    bFDone := FALSE;",
    "    bFError := FALSE;",
    "    bFPrevExec := FALSE;",
    "    sFError := '';",
    "    nFCharged := 0;",
    "    nFSlots := 0;",
    "    nFStart := 0;",
    "    nRefresh := 0;",
    "    nOn := -1;",
    "    nOff := -1;",
    `    FOR nMin := 0 TO ${sv.minutes} DO`,
    "        nNow := nT0 + INT_TO_LINT(nMin) * 60;",
    `        IF NOT aSched[${k}].bFeedExecute THEN`,
    "            bFDone := FALSE;",
    "            bFError := FALSE;",
    "            nFCharged := 0;",
    "        ELSIF NOT bFPrevExec THEN",
    "            nRefresh := nRefresh + 1;",
    `            nAns := MIN(nRefresh, ${sc.answers.length});`,
    "            bFDone := FALSE;",
    "            bFError := FALSE;",
    "            nFCharged := 0;",
    "            CASE nAns OF",
    ...sc.answers.map((a, i) => `            ${i + 1}:\n${answerSt(a).replace(/^/gm, "        ")}`),
    "            END_CASE",
    "        END_IF",
    `        bFPrevExec := aSched[${k}].bFeedExecute;`,
    `        aSched[${k}](aFeedSlots := aFeed, bRequest := nMin > 0, bAbort := nMin = ${sc.abortMinute}, nNowUnix := nNow,`,
    `            nRunSlots := ${c.runSlots}, nDeadlineSlots := ${c.deadlineSlots}, fPriceCapGbpMwh := ${lreal(c.priceCapGbpMwh)},`,
    `            nReplanSeconds := ${c.replanSeconds}, nRetrySeconds := ${c.retrySeconds},`,
    "            bFeedDone := bFDone, bFeedError := bFError, sFeedError := sFError, nFeedSlots := nFSlots,",
    "            nFeedSlotStartUnix := nFStart, bFeedPriceValid := FALSE, fFeedPriceGbpMwh := 0, nFeedChargedCalls := nFCharged);",
    `        IF aSched[${k}].bLoadEnable AND nOn < 0 THEN`,
    "            nOn := nMin;",
    "        END_IF",
    `        IF NOT aSched[${k}].bLoadEnable AND nOn >= 0 AND nOff < 0 THEN`,
    "            nOff := nMin;",
    "        END_IF",
    "    END_FOR",
    check(
      [
        `nOn = ${e.onMinute}`,
        `nOff = ${e.offMinute}`,
        `aSched[${k}].eStartReason = E_PlanReason.${REASON_NAME[reason]}`,
        `nRefresh = ${e.refreshes}`,
        `aSched[${k}].nChargedCalls = ${e.chargedCalls}`,
        `aSched[${k}].sLastError = ${stString(e.lastError)}`,
      ].join("\n       AND "),
      `schedule: ${sc.name}`,
    ).replace(/^/gm, "    "),
  ].join("\n");
}

/** Checks PRG_SelfTest runs: one per pure vector, one per schedule scenario. */
export const selfTestCount = (v: Vectors, sv: ScheduleVectors) => v.filetime.length + v.iso.length * 2 + v.isoParseOnly.length + v.plan.length + sv.scenarios.length;

export function selfTest(v: Vectors, sv: ScheduleVectors): StObject {
  const body: string[] = [];
  for (const c of v.filetime) body.push(check(`F_FiletimeToUnix(${c.filetime}) = ${c.unix}`, c.name));
  for (const c of v.iso) {
    body.push(check(`F_UnixToIso(${c.unix}) = ${stString(c.iso)}`, `format: ${c.name}`));
    body.push(check(`F_IsoToUnix(${stString(c.iso)}) = ${c.unix}`, `parse: ${c.name}`));
  }
  for (const c of v.isoParseOnly) body.push(check(`F_IsoToUnix(${stString(c.iso)}) = ${c.unix}`, `parse: ${c.name}`));
  for (const c of v.plan) {
    body.push(`// plan: ${c.name}`);
    body.push(`FOR i := 0 TO GVL_AIRivet.MAX_SLOTS - 1 DO\n    aSlots[i].fGco2 := 0;\n    aSlots[i].bValid := FALSE;\nEND_FOR`);
    c.slots.forEach((s, i) => {
      if (s !== null) body.push(`aSlots[${i}].fGco2 := ${lreal(s)};\naSlots[${i}].bValid := TRUE;`);
    });
    body.push(
      `fbPlan(aSlots := aSlots, nCount := ${c.slots.length}, nRunSlots := ${c.runSlots}, nDeadlineSlots := ${c.deadlineSlots}, ` +
        `bPriceValid := ${c.priceValid ? "TRUE" : "FALSE"}, fPriceGbpMwh := ${lreal(c.priceGbpMwh)}, fPriceCapGbpMwh := ${lreal(c.priceCapGbpMwh)});`,
    );
    const e = c.expect;
    body.push(
      check(
        [
          `fbPlan.nStart = ${e.start}`,
          `fbPlan.eReason = E_PlanReason.${REASON_NAME[e.reason]}`,
          `ABS(fbPlan.fWindowAvg - ${lreal(e.windowAvg)}) < 1.0E-9`,
          `ABS(fbPlan.fRunNowAvg - ${lreal(e.runNowAvg)}) < 1.0E-9`,
          `fbPlan.bRunNowValid = ${e.runNowValid ? "TRUE" : "FALSE"}`,
          `ABS(fbPlan.fSavingPct - ${lreal(e.savingPct)}) < 1.0E-9`,
          `fbPlan.bRunNow = ${e.start === 0 ? "TRUE" : "FALSE"}`,
        ].join("\n       AND "),
        `plan: ${c.name}`,
      ),
    );
  }
  const n = sv.scenarios.length;
  const total = selfTestCount(v, sv);
  const t0 = Date.parse(sv.t0) / 1000;
  const declaration = [
    "// GENERATED by src/tcpou.ts from test/vectors.json and test/schedule-vectors.json. Do not edit:",
    "// run `pnpm build:twincat`. Runs the same cases as the TypeScript tests, on the PLC: the pure",
    `// checks in the first cycle, then one job timeline per cycle (${n} cycles). In online mode set`,
    "// bRun := TRUE once, then read nPassed, nFailed and sFirstFailure when bDone. It drives its own",
    "// scheduler instances with a scripted feed: no outputs change and nothing goes on the network.",
    "PROGRAM PRG_SelfTest",
    "VAR",
    "    bRun          : BOOL;",
    "    bDone         : BOOL;",
    "    nPassed       : INT;",
    "    nFailed       : INT;",
    `    nExpected     : INT := ${total};`,
    "    sFirstFailure : STRING(255);",
    "    bOk           : BOOL;",
    "    i             : INT;",
    "    aSlots        : ARRAY[0..GVL_AIRivet.MAX_SLOTS - 1] OF ST_CarbonSlot;",
    "    fbPlan        : FB_PlanWindow;",
    "    nCase         : INT;",
    `    aSched        : ARRAY[1..${n}] OF FB_LoadScheduler;`,
    "    aFeed         : ARRAY[0..GVL_AIRivet.MAX_SLOTS - 1] OF ST_CarbonSlot;",
    `    nT0           : LINT := ${t0}; // ${sv.t0}`,
    "    nMin          : INT;",
    "    nNow          : LINT;",
    "    nBase         : LINT;",
    "    bFDone        : BOOL;",
    "    bFError       : BOOL;",
    "    bFPrevExec    : BOOL;",
    "    sFError       : STRING(255);",
    "    nFCharged     : UDINT;",
    "    nFSlots       : INT;",
    "    nFStart       : LINT;",
    "    nRefresh      : INT;",
    "    nAns          : INT;",
    "    nOn           : INT;",
    "    nOff          : INT;",
    "END_VAR",
  ].join("\n");
  const implementation = [
    "IF NOT bRun OR bDone THEN",
    "    RETURN;",
    "END_IF",
    "IF nCase = 0 THEN",
    "    nPassed := 0;",
    "    nFailed := 0;",
    "    sFirstFailure := '';",
    body.join("\n").replace(/^/gm, "    "),
    "END_IF",
    "CASE nCase OF",
    ...Array.from({ length: n }, (_, i) => scenarioSt(sv, i + 1)),
    "END_CASE",
    "nCase := nCase + 1;",
    `IF nCase > ${n} THEN`,
    "    nCase := 0;",
    "    bDone := TRUE;",
    "END_IF",
  ].join("\n");
  return { name: "PRG_SelfTest", kind: "POU", declaration, implementation };
}

/** Every generated file, by file name, from the source directory and the vectors. */
export function buildAll(srcDir: string, vectors: Vectors, schedule: ScheduleVectors): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(srcDir).filter((f) => f.endsWith(".st")).sort()) {
    const o = parseSt(f.slice(0, -3), readFileSync(join(srcDir, f), "utf8"));
    out.set(o.name + extensionOf(o.kind), toXml(o));
  }
  const t = selfTest(vectors, schedule);
  out.set(t.name + extensionOf(t.kind), toXml(t));
  return out;
}

/** Codes the generated PLC enum must carry, for the source test. */
export const REASON_CODES = REASON_CODE;
