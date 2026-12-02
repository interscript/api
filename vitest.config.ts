import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

export default defineConfig({
  // The engine binary reaches the worker as a wrangler CompiledWasm
  // module; under vitest the same specifier resolves to a module compiled
  // from the same bytes (test/support/compiled-wasm.ts), so the engine
  // wiring runs unchanged.
  resolve: {
    alias: [
      {
        find: "@interscript/engine-wasm/engine_bg.wasm",
        replacement: fileURLToPath(new URL("./test/support/compiled-wasm.ts", import.meta.url)),
      },
    ],
  },
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "vendor/**", "coverage/**"],
  },
})
