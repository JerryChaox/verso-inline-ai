import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The obsidian package ships types only; tests that import runtime modules vi.mock it over this stub.
export default defineConfig({
  resolve: {
    alias: { obsidian: fileURLToPath(new URL("./tests/fixtures/obsidian.ts", import.meta.url)) },
  },
});
