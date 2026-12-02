/**
 * The engine binary for the vitest runs: the SAME bytes wrangler hands
 * the worker as a `CompiledWasm` module, compiled here from the
 * installed @interscript/engine-wasm (the binary is addressed through
 * the package's exported package.json subpath — it is not in the
 * package's `exports` map; see src/types/engine-wasm.d.ts). Aliased
 * to the `.wasm` specifier in vitest.config.ts, so src/wasm-module.ts
 * runs unchanged under node.
 */
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const require = createRequire(import.meta.url)
const bytes = readFileSync(
  join(dirname(require.resolve("@interscript/engine-wasm/package.json")), "engine_bg.wasm"),
)

export default new WebAssembly.Module(bytes)
