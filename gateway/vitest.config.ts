import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // the live tests share one rate-limited public RPC: files run one at a time, and a call may wait out a 429
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
