/**
 * Engine wiring. ONE strategy object serves both engines through the
 * map-strategies surface: its main channel compiles the JSON-IR assets
 * (maps/<code>.json) for the host engine — the TypeScript interpreter —
 * and its `.source` channel serves the ISC sources (maps/isc/<code>.isc)
 * to the wasm engine, the interscript-rs core behind
 * `@interscript/engine-wasm`. The wasm engine is the default; a
 * deployment selects the host engine with `INTERSCRIPT_ENGINE=host`
 * (every system loads there: the interpreter's cost is CPU per request,
 * not a resident arena).
 *
 * Memory envelope (measured; docs/WASM-ENGINE.md): a wasm linear memory
 * never shrinks, so an isolate's arena grows to the high-water mark of
 * everything it ever parsed — and Workers cap an isolate at 128 MiB, JS
 * heap included. Two rules keep the arena under the budget:
 *
 *   1. admission — a system's closure is loaded only if its MEASURED
 *      footprint (maps/isc/manifest.json; fresh engine per system,
 *      scripts/gen-isc.mjs) fits the budget with headroom for a reload
 *      into a used arena. The rest are refused with
 *      EngineMemoryBudgetError before anything is parsed. A system the
 *      table does not know is refused the same way: the gate admits
 *      nothing it has no number for.
 *   2. eviction — a system already resident costs nothing (the warm
 *      path); when the arena's mark plus a NEW closure would not fit,
 *      the live set is disposed first so the load reuses its pages (the
 *      mark itself stays; only the Rust engine goes).
 *
 * Steady state: the mark never exceeds the heaviest admitted closure's
 * footprint × headroom, however many distinct systems the isolate
 * serves; evicted systems reload on their next request (the load cost
 * is the cold number in the docs).
 */
import {
  configure,
  transliterateAsync,
  wasmEngine,
  type LoadStrategy,
  type SourceProvidingStrategy,
  type SystemCode,
  type WasmEngine,
} from "interscript"
import { EngineMemoryBudgetError } from "./errors.js"
import {
  bundledSystemCodes,
  detectableSystemCodes,
  iscAssetsRelease,
  loadIsc,
  loadMap,
  wasmFootprint,
  type MapAssets,
} from "./maps.js"
import { mapScripts } from "../maps/scripts.js"
import { detectInputScript, sourceMatchesScript } from "./scripts.js"
import { wasmModule } from "./wasm-module.js"

export type EngineKind = "wasm" | "host"

/**
 * The wasm memory budget per isolate. Cloudflare caps an isolate at
 * 128 MiB including the JavaScript heap; the difference is what the
 * heap, the request bodies and the runtime itself get.
 */
export const WASM_MEMORY_BUDGET_BYTES = 96 * 1048576
/**
 * Headroom on a measured footprint: a closure reloaded into an arena
 * with a fragmented history was measured up to +25% over its fresh
 * figure (docs/WASM-ENGINE.md).
 */
const RELOAD_HEADROOM = 1.3

let kind: EngineKind = "wasm"

/** Select the engine for this isolate ("wasm" unless asked otherwise). */
export function setEngineKind(preference: string | undefined): void {
  kind = preference === "host" ? "host" : "wasm"
}

export function engineKind(): EngineKind {
  return kind
}

/** The `/info` engine string. */
export function engineName(): string {
  return kind === "host"
    ? "interscript-ts@native-interpreter"
    : `interscript-ts@wasm/interscript-rs@${iscAssetsRelease().engine}`
}

/** The one strategy: JSON-IR on the main channel (host), ISC source on `.source` (wasm). */
function strategyFor(assets: MapAssets): SourceProvidingStrategy {
  const strategy: LoadStrategy = (code: SystemCode) => loadMap(assets, code)
  return Object.assign(strategy, { source: (code: SystemCode) => loadIsc(assets, code) })
}

// ---------------------------------------------------------------------
// Host engine (INTERSCRIPT_ENGINE=host)
// ---------------------------------------------------------------------

// Both engines are configured through the package's one global runtime
// (`configure`), so the paths record which of them owns it; the other
// re-configures on its next use. (The wasm path executes on its own
// engine instance regardless; the runtime follows so that the package's
// `engine()` never contradicts the selection.)
let runtimeOwner: EngineKind | undefined
let hostAssets: MapAssets | undefined

function ensureHostEngine(assets: MapAssets): void {
  if (runtimeOwner === "host" && hostAssets === assets) return
  configure({ strategies: [strategyFor(assets)] })
  hostAssets = assets
  runtimeOwner = "host"
}

// ---------------------------------------------------------------------
// Wasm engine (default)
// ---------------------------------------------------------------------

interface Session {
  readonly assets: MapAssets
  engine: WasmEngine
}

let live: Session | undefined
let evictions = 0

// The engine lifecycle is serialised: an eviction (dispose) while
// another request is mid-load on the same engine would fail that
// request with "disposed". Every load+run takes the turn; a warm run
// is microseconds and a cold load is CPU-bound anyway, so nothing is
// lost by the order.
let turn: Promise<void> = Promise.resolve()

function freshEngine(assets: MapAssets): WasmEngine {
  return wasmEngine({ strategies: [strategyFor(assets)], module: wasmModule() })
}

/** Bring `systemCode` into the session (evicting first if the arena is full); refuse what cannot fit. */
function admit(session: Session, systemCode: string): WasmEngine {
  // Already resident (loaded as a root or as a dependency): nothing to
  // allocate, nothing to evict — the warm path.
  if (session.engine.loadedMaps().includes(systemCode)) return session.engine
  const footprint = wasmFootprint(systemCode)
  if (!footprint) {
    // Not a bundled system: the engine raises the MapNotFoundError.
    if (!bundledSystemCodes().includes(systemCode as SystemCode)) return session.engine
    // A bundled system without a measurement (assets and table from
    // different maps releases): the gate admits nothing it has no number for.
    throw new EngineMemoryBudgetError(systemCode, WASM_MEMORY_BUDGET_BYTES)
  }
  // A system the engine could not load at measurement time is left to
  // the engine: it fails the same way here, cheaply and by name.
  if ("error" in footprint) return session.engine
  const needed = footprint.linearBytes * RELOAD_HEADROOM
  if (needed > WASM_MEMORY_BUDGET_BYTES) {
    throw new EngineMemoryBudgetError(systemCode, WASM_MEMORY_BUDGET_BYTES, footprint.linearBytes)
  }
  const mark = session.engine.memoryBytes() ?? 0
  if (mark + needed > WASM_MEMORY_BUDGET_BYTES) {
    session.engine.dispose()
    session.engine = freshEngine(session.assets)
    configureWasm(session.engine)
    evictions++
  }
  return session.engine
}

/** Own the package runtime with this wasm engine (the host path re-configures on its next use). */
function configureWasm(engine: WasmEngine): void {
  if (runtimeOwner === "wasm" && live?.engine === engine) return
  configure({ engine })
  runtimeOwner = "wasm"
}

function withWasmEngine<T>(
  assets: MapAssets,
  systemCode: string,
  run: (engine: WasmEngine) => Promise<T>,
): Promise<T> {
  const result = turn.then(async () => {
    if (!live || live.assets !== assets) {
      live = { assets, engine: freshEngine(assets) }
    }
    configureWasm(live.engine)
    return run(admit(live, systemCode))
  })
  turn = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/** Engine state, for tests and the deployment's logs. */
export function wasmStatus(): {
  readonly kind: EngineKind
  readonly booted: boolean
  readonly memoryBytes: number | undefined
  readonly loadedMaps: readonly string[]
  readonly evictions: number
} {
  return {
    kind,
    booted: live?.engine.isBooted() ?? false,
    memoryBytes: live?.engine.memoryBytes(),
    loadedMaps: live?.engine.loadedMaps() ?? [],
    evictions,
  }
}

// ---------------------------------------------------------------------
// API
// ---------------------------------------------------------------------

export async function transliterate(
  assets: MapAssets,
  systemCode: string,
  input: string,
): Promise<string> {
  if (kind === "host") {
    ensureHostEngine(assets)
    return transliterateAsync(systemCode, input)
  }
  return withWasmEngine(assets, systemCode, (engine) =>
    engine.transliterateAsync(systemCode, input, "main"),
  )
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = curr
  }
  return prev[b.length]!
}

// Transliterate the input through every system whose source script
// matches the input, rank by Levenshtein distance to the output.
// Systems that fail (ML-powered maps with no runtime configured,
// over-budget and unloadable maps) are skipped, exactly as the Ruby
// detector rescues per-map errors. The full-corpus walk is gone
// deliberately: it exceeded the Workers CPU budget (1102s in production).
export async function detect(
  assets: MapAssets,
  input: string,
  output: string,
): Promise<{ mapName: string; distance: number }[]> {
  const detected = detectInputScript(input)
  const codes = detected
    ? detectableSystemCodes().filter((code) => sourceMatchesScript(mapScripts[code], detected))
    : []
  const candidates: { mapName: string; distance: number }[] = []
  for (const code of codes) {
    try {
      const transliterated = await transliterate(assets, code, input)
      candidates.push({ mapName: code, distance: levenshtein(transliterated, output) })
    } catch {
      continue
    }
  }
  return candidates.sort((a, b) => a.distance - b.distance)
}

export { bundledSystemCodes }
export type { SystemCode }
