import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "server-only": fileURLToPath(new URL("./test/support/server-only.ts", import.meta.url)) } },
  // components are rendered in tests with React's automatic JSX runtime, as Next.js compiles them
  esbuild: { jsx: "automatic" },
});
