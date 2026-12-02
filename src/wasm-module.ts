/**
 * The engine binary, booted the workerd way.
 *
 * workerd forbids runtime wasm code generation (`WebAssembly.Module`
 * and `WebAssembly.compile` both fail with "Wasm code generation
 * disallowed by embedder"; the runtime instantiates pre-compiled
 * modules only). So the binary arrives through a wrangler
 * `CompiledWasm` rule (wrangler.jsonc) as a static import, and
 * `initSync({ module })` instantiates it: ~1 ms, 1.7 MiB, at first use.
 *
 * The module object is the adapter's `WasmEngineModule` contract: the
 * `Engine` class, the pure dependency reader, the crate version, and
 * the linear-memory high-water mark the memory gate reads.
 */
import engineWasm from "@interscript/engine-wasm/engine_bg.wasm"
import * as glue from "@interscript/engine-wasm"
import type { WasmEngineModule } from "interscript"

let booted: WasmEngineModule | undefined

/** The initialised module (memoised: a second instance would be a second arena). */
export function wasmModule(): WasmEngineModule {
  if (booted) return booted
  const exports = glue.initSync({ module: engineWasm })
  booted = {
    Engine: glue.Engine,
    mapDependencies: (source) => glue.mapDependencies(source),
    version: () => glue.version(),
    memoryBytes: () => exports.memory.buffer.byteLength,
  }
  return booted
}
