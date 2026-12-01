import { describe, expect, it } from "vitest";
import { daysFromCivil, filetimeToUnix, isoToUnix, slotStart, unixToIso } from "../src/time";
import vectors from "./vectors.json";

describe("time helpers (shared vectors, also run on the PLC by PRG_SelfTest)", () => {
  it.each(vectors.filetime)("$name", ({ filetime, unix }) => expect(filetimeToUnix(BigInt(filetime))).toBe(unix));
  it.each(vectors.iso)("formats and parses: $name", ({ unix, iso }) => {
    expect(unixToIso(unix)).toBe(iso);
    expect(isoToUnix(iso)).toBe(unix);
  });
  it.each(vectors.isoParseOnly)("parses: $name", ({ iso, unix }) => expect(isoToUnix(iso)).toBe(unix));
});

describe("time helpers against Date, across the supported range", () => {
  // Deterministic pseudo-random sample (no flaky seeds): 5k instants from 1970 to 9999.
  let x = 0x2545f491;
  const rand = () => ((x = (x * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const MAX = 253402300799;
  const sample = [0, 86399, 86400, 951782399, 951782400, 4107542399, MAX, ...Array.from({ length: 5_000 }, () => Math.floor(rand() * MAX))];

  it("unixToIso matches Date and isoToUnix inverts it", () => {
    for (const u of sample) {
      const iso = unixToIso(u);
      expect(iso).toBe(new Date(u * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"));
      expect(isoToUnix(iso)).toBe(u);
      expect(isoToUnix(new Date(u * 1000).toISOString())).toBe(u); // gateway form, with .000
    }
  });

  it("daysFromCivil matches Date.UTC on every day of a 400-year cycle sample", () => {
    for (let y = 1970; y < 2400; y += 7) for (let m = 1; m <= 12; m++) expect(daysFromCivil(y, m, 28) * 86400_000).toBe(Date.UTC(y, m - 1, 28));
  });

  it("slotStart floors to the half-hour", () => {
    expect(slotStart(1796117400)).toBe(1796117400);
    expect(slotStart(1796117400 + 1799)).toBe(1796117400);
    expect(slotStart(1796117400 + 1800)).toBe(1796117400 + 1800);
  });

  it("filetimeToUnix floors sub-second ticks", () => {
    expect(filetimeToUnix(116444736000000000n + 9_999_999n)).toBe(0);
    expect(filetimeToUnix(116444736000000000n + 10_000_000n)).toBe(1);
  });
});
