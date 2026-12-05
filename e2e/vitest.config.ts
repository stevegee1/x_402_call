import { defineConfig } from "vitest/config";

// `pnpm e2e`: real processes, real chain, files one at a time. x402.e2e.ts runs in order: its final
// reconciliation covers every payment the earlier scenarios made. receipt-anchor.e2e.ts brings its
// own anvil (automine off), so it never touches the shared stack's chain.
export default defineConfig({
  test: {
    include: ["test/**/*.e2e.ts"],
    globalSetup: ["src/global-setup.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 240_000,
  },
});
