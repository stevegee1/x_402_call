/**
 * Time helpers, written as integer arithmetic on purpose: each function mirrors a TwinCAT
 * function in ../twincat/src line for line (F_FiletimeToUnix, F_DaysFromCivil, F_UnixToIso,
 * F_IsoToUnix), so the shared vectors in test/vectors.json prove both. Do not "simplify" them to
 * Date: the PLC has no Date, and the point is that both sides compute the same thing the same way.
 *
 * Supported range: 1970-01-01 to 9999-12-31 (the PLC's clock never reads earlier).
 */

/** One trading-feed period: 30 minutes. */
export const SLOT_SECONDS = 1800;
/** FILETIME (100 ns ticks since 1601-01-01 UTC, what F_GetSystemTime returns) at the Unix epoch. */
export const FILETIME_UNIX_EPOCH = 116444736000000000n;

const div = (a: number, b: number) => Math.trunc(a / b); // ST integer division truncates

/** UTC Unix seconds from a Windows FILETIME; -1 if before 1970. */
export function filetimeToUnix(filetime: bigint): number {
  if (filetime < FILETIME_UNIX_EPOCH) return -1;
  return Number((filetime - FILETIME_UNIX_EPOCH) / 10_000_000n);
}

/** Start of the 30-minute period containing `unix`. */
export const slotStart = (unix: number) => unix - (unix % SLOT_SECONDS);

/** Days since 1970-01-01 for a proleptic Gregorian date, year >= 1970 (H. Hinnant's days_from_civil). */
export function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = div(yy, 400);
  const yoe = yy - era * 400;
  const doy = div(153 * (m > 2 ? m - 3 : m + 9) + 2, 5) + d - 1;
  const doe = yoe * 365 + div(yoe, 4) - div(yoe, 100) + doy;
  return era * 146097 + doe - 719468;
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");

/** "YYYY-MM-DDTHH:MM:SSZ" for Unix seconds >= 0 (civil_from_days). */
export function unixToIso(unix: number): string {
  const days = div(unix, 86400);
  const secs = unix - days * 86400;
  const z = days + 719468;
  const era = div(z, 146097);
  const doe = z - era * 146097;
  const yoe = div(doe - div(doe, 1460) + div(doe, 36524) - div(doe, 146096), 365);
  const doy = doe - (365 * yoe + div(yoe, 4) - div(yoe, 100));
  const mp = div(5 * doy + 2, 153);
  const d = doy - div(153 * mp + 2, 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}T${pad(div(secs, 3600), 2)}:${pad(div(secs % 3600, 60), 2)}:${pad(secs % 60, 2)}Z`;
}

const DIM = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Unix seconds from the gateway's timestamps: "YYYY-MM-DDTHH:MM:SS[.fff…]Z" (UTC only, as the
 * gateway always sends). Fractions are truncated. -1 for anything else, never a guess.
 */
export function isoToUnix(s: string): number {
  const code = (i: number) => s.charCodeAt(i);
  const num = (i: number, n: number) => {
    let v = 0;
    for (let k = i; k < i + n; k++) {
      const c = code(k);
      if (!(c >= 48 && c <= 57)) return -1;
      v = v * 10 + (c - 48);
    }
    return v;
  };
  if (s.length < 20) return -1;
  if (s[4] !== "-" || s[7] !== "-" || s[10] !== "T" || s[13] !== ":" || s[16] !== ":") return -1;
  if (s[19] === ".") {
    let k = 20;
    while (k < s.length && code(k) >= 48 && code(k) <= 57) k++;
    if (k === 20 || k !== s.length - 1 || s[k] !== "Z") return -1;
  } else if (s[19] !== "Z" || s.length !== 20) return -1;
  const y = num(0, 4), mo = num(5, 2), d = num(8, 2), h = num(11, 2), mi = num(14, 2), se = num(17, 2);
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || h < 0 || h > 23 || mi < 0 || mi > 59 || se < 0 || se > 59) return -1;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  if (d > DIM[mo - 1]! || (mo === 2 && d === 29 && !leap)) return -1;
  return daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se;
}
