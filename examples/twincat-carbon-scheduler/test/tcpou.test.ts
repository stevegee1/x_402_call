import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PRICE_MAX_AGE_SECONDS } from "../src/feed";
import { MAX_SLOTS, REASON_CODE } from "../src/plan";
import { STATE_CODE } from "../src/scheduler";
import { buildAll, guid, lreal, parseSt, type ScheduleVectors, selfTest, selfTestCount, stripComments, stString, type Vectors } from "../src/tcpou";
import { FILETIME_UNIX_EPOCH, SLOT_SECONDS } from "../src/time";
import schedule from "./schedule-vectors.json";
import vectors from "./vectors.json";

const root = join(import.meta.dirname, "..");
const srcDir = join(root, "twincat", "src");
const sources = readdirSync(srcDir).filter((f) => f.endsWith(".st")).map((f) => ({ name: f.slice(0, -3), text: readFileSync(join(srcDir, f), "utf8") }));
const src = (name: string) => sources.find((s) => s.name === name)!.text;

describe("generated TwinCAT files", () => {
  it("twincat/PLC is exactly what the generator produces (run pnpm build:twincat)", () => {
    const want = buildAll(srcDir, vectors as Vectors, schedule as ScheduleVectors);
    const outDir = join(root, "twincat", "PLC");
    expect(readdirSync(outDir).sort()).toEqual([...want.keys()].sort());
    for (const [f, c] of want) expect(readFileSync(join(outDir, f), "utf8"), f).toBe(c);
  });

  it("every object becomes well-formed TcPlcObject XML with a stable GUID", () => {
    for (const [f, c] of buildAll(srcDir, vectors as Vectors, schedule as ScheduleVectors)) {
      expect(c.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<TcPlcObject'), f).toBe(true);
      expect(c.split("<![CDATA[").length, f).toBe(c.split("]]>").length);
      expect(c).toContain(`Id="${guid(f.replace(/\.Tc\w+$/, ""))}"`);
    }
    expect(guid("FB_PlanWindow")).toBe(guid("FB_PlanWindow"));
    expect(guid("FB_PlanWindow")).not.toBe(guid("FB_PlanWindowX"));
  });

  it("the PLC self-test runs every shared vector and every schedule timeline", () => {
    const t = selfTest(vectors as Vectors, schedule as ScheduleVectors);
    const checks = t.implementation.match(/^\s*bOk := /gm)!.length;
    expect(checks).toBe(selfTestCount(vectors as Vectors, schedule as ScheduleVectors));
    expect(checks).toBe(vectors.filetime.length + vectors.iso.length * 2 + vectors.isoParseOnly.length + vectors.plan.length + schedule.scenarios.length);
    expect(t.declaration).toContain(`nExpected     : INT := ${checks};`);
    expect(t.declaration).toContain(`aSched        : ARRAY[1..${schedule.scenarios.length}] OF FB_LoadScheduler;`);
    for (const sc of schedule.scenarios) expect(t.implementation).toContain(`// schedule: ${sc.name}`);
  });

  it("parseSt refuses a misnamed object, a POU without a body and a DUT with one", () => {
    expect(() => parseSt("F_X", "FUNCTION F_Y : INT\n// @implementation\nF_Y := 1;")).toThrow(/file name/);
    expect(() => parseSt("F_X", "FUNCTION F_X : INT\nVAR_INPUT a : INT; END_VAR")).toThrow(/implementation/);
    expect(() => parseSt("ST_X", "TYPE ST_X : STRUCT a : INT; END_STRUCT END_TYPE\n// @implementation\nx;")).toThrow(/no implementation/);
  });

  it("literals round-trip: LREAL keeps every digit, strings escape $ and '", () => {
    expect(lreal(95)).toBe("95.0");
    expect(lreal(51.28205128205128)).toBe("51.28205128205128");
    expect(lreal(-4.545454545454546)).toBe("-4.545454545454546");
    expect(lreal(1e-7)).toBe("1E-7");
    expect(stString("it's $5")).toBe("'it$'s $$5'");
  });
});

describe("Structured Text sources agree with the TypeScript twin", () => {
  it("GVL constants match", () => {
    const g = src("GVL_Wearebase");
    const c = (k: string) => new RegExp(`${k}\\s*:\\s*\\w+\\s*:=\\s*(\\d+)`).exec(g)![1];
    expect(Number(c("MAX_SLOTS"))).toBe(MAX_SLOTS);
    expect(Number(c("SLOT_SECONDS"))).toBe(SLOT_SECONDS);
    expect(BigInt(c("FILETIME_UNIX_EPOCH")!)).toBe(FILETIME_UNIX_EPOCH);
    expect(Number(c("PRICE_MAX_AGE_SECONDS"))).toBe(PRICE_MAX_AGE_SECONDS);
  });

  const enumCodes = (name: string) => Object.fromEntries([...src(name).matchAll(/^\s*(\w+)\s*:=\s*(\d+)/gm)].map((m) => [m[1]!, Number(m[2])]));
  it("E_PlanReason codes match REASON_CODE", () => {
    const e = enumCodes("E_PlanReason");
    for (const [reason, code] of Object.entries(REASON_CODE)) expect(e[reason.toUpperCase()], reason).toBe(code);
  });
  it("E_SchedState codes match STATE_CODE", () => {
    const e = enumCodes("E_SchedState");
    for (const [state, code] of Object.entries(STATE_CODE)) expect(e[state.toUpperCase()], state).toBe(code);
  });

  it("the feed asks for the same paths and sends the same header as the TypeScript client", () => {
    const f = src("FB_WearebaseFeed");
    expect(f).toContain("'/v1/trading/regional_carbon_intensity/'");
    expect(f).toContain("'/history?from='");
    expect(f).toContain("'&to='");
    expect(f).toContain("'/v1/trading/system_prices/latest'");
    expect(f).toContain("CONCAT('Bearer ', sApiKey)");
    expect(f).toContain("sSeries = 'ssp'");
    expect(f).toContain("sQuality = 'ok'");
  });

  it("the PLC's operator messages are the TypeScript client's", async () => {
    const { statusMessage } = await import("../src/feed");
    const f = src("FB_WearebaseFeed");
    for (const s of [400, 401, 402, 404, 503]) expect(f).toContain(`${s}: sError := '${statusMessage(s)}';`);
  });
});

describe("Structured Text sources are structurally sound", () => {
  const PAIRS: Array<[RegExp, RegExp, string]> = [
    [/\bIF\b/g, /\bEND_IF\b/g, "IF"],
    [/\bFOR\b/g, /\bEND_FOR\b/g, "FOR"],
    [/\bWHILE\b/g, /\bEND_WHILE\b/g, "WHILE"],
    [/\bCASE\b/g, /\bEND_CASE\b/g, "CASE"],
    [/\bSTRUCT\b/g, /\bEND_STRUCT\b/g, "STRUCT"],
    [/\bVAR(?:_INPUT|_OUTPUT|_IN_OUT|_GLOBAL)?\b/g, /\bEND_VAR\b/g, "VAR"],
  ];
  it.each(sources.map((s) => [s.name, s.text] as const))("%s: every block is closed", (_name, text) => {
    const code = stripComments(text);
    for (const [open, close, what] of PAIRS) expect((code.match(open) ?? []).length, what).toBe((code.match(close) ?? []).length);
  });

  it("every F_ / FB_ / E_ / ST_ name used is defined here or comes from a Beckhoff library", () => {
    const defined = new Set(sources.map((s) => s.name));
    const beckhoff = new Set(["FB_IotHttpClient", "FB_IotHttpRequest", "FB_IotHttpHeaderFieldMap", "FB_JsonDomParser", "F_GetSystemTime"]);
    for (const s of sources) {
      for (const m of stripComments(s.text).matchAll(/\b((?:FB|F|E|ST)_\w+)/g)) {
        expect(defined.has(m[1]!) || beckhoff.has(m[1]!), `${s.name} uses ${m[1]}`).toBe(true);
      }
    }
  });

  it("only FB_WearebaseFeed and the example program touch Beckhoff libraries", () => {
    const users = sources.filter((s) => /\b(FB_Iot\w+|FB_JsonDomParser|SJsonValue|ETcIotHttpRequestType|F_GetSystemTime)\b/.test(stripComments(s.text))).map((s) => s.name);
    expect(users.sort()).toEqual(["FB_WearebaseFeed", "PRG_LoadScheduler"]);
  });
});
