/**
 * Writes twincat/PLC/*.TcPOU|.TcDUT|.TcGVL from twincat/src/*.st, test/vectors.json and test/schedule-vectors.json.
 *   pnpm build:twincat          regenerate
 *   pnpm build:twincat --check  exit 1 if any generated file is missing, stale or extra
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll, type ScheduleVectors, type Vectors } from "./tcpou";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "twincat", "PLC");
const vectors = JSON.parse(readFileSync(join(root, "test", "vectors.json"), "utf8")) as Vectors;
const schedule = JSON.parse(readFileSync(join(root, "test", "schedule-vectors.json"), "utf8")) as ScheduleVectors;
const files = buildAll(join(root, "twincat", "src"), vectors, schedule);
const existing = existsSync(outDir) ? readdirSync(outDir).filter((f) => /\.Tc(POU|DUT|GVL)$/.test(f)) : [];

if (process.argv.includes("--check")) {
  const problems = [
    ...[...files].filter(([f, c]) => !existsSync(join(outDir, f)) || readFileSync(join(outDir, f), "utf8") !== c).map(([f]) => `stale or missing: ${f}`),
    ...existing.filter((f) => !files.has(f)).map((f) => `extra: ${f}`),
  ];
  if (problems.length) {
    console.error(`${problems.join("\n")}\nrun: pnpm --filter @mx/twincat-demo build:twincat`);
    process.exit(1);
  }
  console.log(`twincat/PLC is current (${files.size} files)`);
} else {
  mkdirSync(outDir, { recursive: true });
  for (const f of existing) if (!files.has(f)) unlinkSync(join(outDir, f));
  for (const [f, c] of files) writeFileSync(join(outDir, f), c);
  console.log(`wrote ${files.size} files to twincat/PLC`);
}
