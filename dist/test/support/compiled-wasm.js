/**
 * The engine binary for the vitest runs: the SAME bytes wrangler hands
 * the worker as a `CompiledWasm` module, compiled here from the
 * installed `interscript` package (the `interscript/engine-wasm`
 * subpath; the binary is exported as
 * `interscript/engine-wasm/engine_bg.wasm`). Aliased
 * to the `.wasm` specifier in vitest.config.ts, so src/wasm-module.ts
 * runs unchanged under node.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const bytes = readFileSync(require.resolve("interscript/engine-wasm/engine_bg.wasm"));
export default new WebAssembly.Module(bytes);
