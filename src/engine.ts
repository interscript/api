/**
 * Engine wiring. ONE strategy object serves both engines through the
 * map-strategies surface: its main channel compiles the JSON-IR assets
 * (maps/<code>.json) for the host engine — the TypeScript interpreter —
 * and its `.source` channel serves the ISC sources (maps/isc/<code>.isc)
 * to the wasm engine, the interscript-rs core behind
 * `interscript/engine-wasm`.
 *
 * The wasm engine is FIRST; the host engine is the per-request
 * fallback. When the wasm engine cannot take a system — its closure does
 * not fit the memory budget (admission refuses before anything is
 * parsed), or the maps fail to load or run there — that request runs on
 * the host engine instead. Every bundled system is served (481 of 481
 * at the committed budget: 470 on wasm, 11 on the host fallback); the
 * fallback is per system, deterministic, and recorded
 * (`engineReport()`, the `x-interscript-engine*` response headers, one
 * log line per system per isolate). Only when BOTH engines fail does
 * the request fail. `INTERSCRIPT_ENGINE=host` selects the host engine
 * alone.
 *
 * Memory envelope (measured; docs/WASM-ENGINE.md): a wasm linear memory
 * never shrinks, so an isolate's arena grows to the high-water mark of
 * everything it ever parsed; the host engine keeps each loaded map's
 * normalised IR on the JavaScript heap; and Workers cap an isolate at
 * 128 MiB including both. ONE budget covers both resident sets, and
 * every system's footprint on both sides is measured and committed
 * (maps/isc/manifest.json; scripts/gen-isc.mjs):
 *
 *   1. admission — a closure is loaded only if its measured footprint
 *      with headroom fits the budget next to what is already resident.
 *      Nothing unmeasured is admitted.
 *   2. eviction — the cheaper resident set goes first: a system already
 *      resident on the same engine costs nothing (the warm path); the
 *      host set (IR, reloaded in tens of ms) is dropped when it is what
 *      overflows; the wasm live set is disposed when the new closure
 *      cannot fit beside it (the arena's mark itself stays — only the
 *      Rust engine goes — so the new closure reuses its pages).
 *
 * Steady state: the mark never exceeds the heaviest admitted closure's
 * footprint × headroom, plus at most what fits of the host set beside
 * it, however many distinct systems the isolate serves.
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
  clearMapCache,
  detectableSystemCodes,
  hostResidentBytes,
  iscAssetsRelease,
  loadIsc,
  loadMap,
  loadedMapCodes,
  wasmFootprint,
  type MapAssets,
} from "./maps.js"
import { mapScripts } from "../maps/scripts.js"
import { detectInputScript, sourceMatchesScript } from "./scripts.js"
import { wasmModule } from "./wasm-module.js"

export type EngineKind = "wasm" | "host"

/** Why a request ran on the host engine. */
export type FallbackReason = "memory-budget" | "load-error" | "configuration"

/** Per-request record of which engine served it; read for headers and logs. */
export interface EngineTrace {
  engine?: "wasm" | "host"
  reason?: FallbackReason
}

/**
 * The memory budget per isolate for BOTH resident sets together — the
 * wasm arena's high-water mark plus the host engine's resident IR.
 * Cloudflare caps an isolate at 128 MiB including the JavaScript heap;
 * the remaining 20 MiB are what the runtime, the request bodies (input
 * cap 1 MB) and the engine's own working memory get.
 */
export const MEMORY_BUDGET_BYTES = 108 * 1048576
/**
 * Headroom on a measured footprint: a closure reloaded into an arena
 * with a fragmented history was measured up to +25% over its fresh
 * figure, and the host's IR figure is a V8 reading (docs/WASM-ENGINE.md).
 */
const RELOAD_HEADROOM = 1.3

const MIB = 1048576

let kind: EngineKind = "wasm"

/** Select the engine for this isolate: "wasm" (first, with host fallback) or "host". */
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

// Both engines are configured through the package's one global runtime
// (`configure`), so the paths record which of them owns it; the other
// re-configures on its next use. (The wasm path executes on its own
// engine instance regardless; the runtime follows so that the package's
// `engine()` never contradicts the selection.)
let runtimeOwner: EngineKind | undefined
let hostAssets: MapAssets | undefined

function ensureHostEngine(assets: MapAssets): void {
  if (runtimeOwner === "host" && hostAssets === assets) return
  configure({ strategies: [strategyFor(assets)], engine: "host" })
  hostAssets = assets
  runtimeOwner = "host"
}

// ---------------------------------------------------------------------
// The host engine: the fallback, and INTERSCRIPT_ENGINE=host
// ---------------------------------------------------------------------

let hostEvictions = 0

/**
 * Drop the host engine's resident set: a fresh runtime (its loader
 * cache is private, so re-configuring IS the eviction) and the IR
 * cache behind the strategy. A reload costs the IR compile (tens of ms).
 */
function evictHost(assets: MapAssets): void {
  clearMapCache()
  configure({ strategies: [strategyFor(assets)], engine: "host" })
  hostAssets = assets
  runtimeOwner = "host"
  hostEvictions++
}

/** Admit `systemCode`'s IR closure on the host engine, dropping the resident set first if it would not fit. */
function admitHost(assets: MapAssets, systemCode: string): void {
  const footprint = wasmFootprint(systemCode)
  if (!footprint) {
    throw new EngineMemoryBudgetError(systemCode, MEMORY_BUDGET_BYTES, "no footprint record")
  }
  const need = footprint.hostBytes * RELOAD_HEADROOM
  const mark = live?.engine.memoryBytes() ?? 0
  if (mark + hostResidentBytes() + need <= MEMORY_BUDGET_BYTES) return
  evictHost(assets)
  if (mark + need <= MEMORY_BUDGET_BYTES) return
  throw new EngineMemoryBudgetError(
    systemCode,
    MEMORY_BUDGET_BYTES,
    `the wasm engine needs ${((footprint.linearBytes ?? 0) / MIB).toFixed(1)} MiB of linear memory and the host engine ${(
      footprint.hostBytes / MIB
    ).toFixed(1)} MiB on top of the ${(mark / MIB).toFixed(1)} MiB already resident`,
  )
}

async function onHost(assets: MapAssets, systemCode: string, input: string): Promise<string> {
  ensureHostEngine(assets)
  admitHost(assets, systemCode)
  return transliterateAsync(systemCode, input)
}

// ---------------------------------------------------------------------
// The wasm engine (first)
// ---------------------------------------------------------------------

interface Session {
  readonly assets: MapAssets
  engine: WasmEngine
}

let live: Session | undefined
let evictions = 0

// The wasm engine lifecycle is serialised: an eviction (dispose) while
// another request is mid-load on the same engine would fail that
// request with "disposed". Every load+run takes the turn; a warm run
// is microseconds and a cold load is CPU-bound anyway, so nothing is
// lost by the order.
let turn: Promise<void> = Promise.resolve()

function freshEngine(assets: MapAssets): WasmEngine {
  return wasmEngine({ strategies: [strategyFor(assets)], module: wasmModule() })
}

/** Own the package runtime with this wasm engine (the host path re-configures on its next use). */
function configureWasm(engine: WasmEngine): void {
  if (runtimeOwner === "wasm" && live?.engine === engine) return
  configure({ engine })
  runtimeOwner = "wasm"
}

/**
 * Bring `systemCode` into the session (evicting first if the arena is
 * full); refuse what cannot fit. A refusal raises EngineMemoryBudgetError
 * and the request falls back to the host engine.
 */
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
    throw new EngineMemoryBudgetError(systemCode, MEMORY_BUDGET_BYTES, "no footprint record")
  }
  // A system the engine could not load at measurement time is left to
  // the engine: it fails the same way here, cheaply and by name, and
  // the request falls back.
  if (footprint.error !== undefined || footprint.linearBytes === undefined) return session.engine
  const needed = footprint.linearBytes * RELOAD_HEADROOM
  if (needed > MEMORY_BUDGET_BYTES) {
    throw new EngineMemoryBudgetError(
      systemCode,
      MEMORY_BUDGET_BYTES,
      `its maps need ${(footprint.linearBytes / MIB).toFixed(1)} MiB of wasm linear memory`,
    )
  }
  // The host set is the cheaper one to drop when it is what overflows.
  if (needed + hostResidentBytes() > MEMORY_BUDGET_BYTES) evictHost(session.assets)
  const mark = session.engine.memoryBytes() ?? 0
  if (mark + needed > MEMORY_BUDGET_BYTES) {
    session.engine.dispose()
    session.engine = freshEngine(session.assets)
    configureWasm(session.engine)
    evictions++
  }
  return session.engine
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

// ---------------------------------------------------------------------
// The fallback record
// ---------------------------------------------------------------------

/** Systems this isolate has served on the host engine, with the reason (first occurrence). */
const fallbacks = new Map<string, FallbackReason>()

function noteFallback(systemCode: string, reason: FallbackReason, cause: unknown): void {
  if (fallbacks.get(systemCode) === reason) return
  fallbacks.set(systemCode, reason)
  // One line per system per isolate: the operator's signal that a
  // system is not running where it was expected to.
  console.warn(
    JSON.stringify({
      engine: "host",
      reason,
      systemCode,
      wasm: String((cause as Error | undefined)?.message ?? cause).slice(0, 200),
    }),
  )
}

/**
 * The systems the wasm engine does not take under the committed budget:
 * the deterministic host-fallback set (every one the gate refuses, plus
 * every one that does not load in wasm at all).
 */
export function hostFallbackSystems(): readonly string[] {
  return bundledSystemCodes()
    .filter((code) => {
      const footprint = wasmFootprint(code)
      if (!footprint) return true
      return (
        footprint.error !== undefined ||
        footprint.linearBytes === undefined ||
        footprint.linearBytes * RELOAD_HEADROOM > MEMORY_BUDGET_BYTES
      )
    })
    .sort()
}

/** Engine and memory state: `/v1/info`, the tests, the deployment's logs. */
export function engineReport(): {
  readonly kind: EngineKind
  readonly engine: string
  readonly hostFallback: { readonly count: number; readonly systems: readonly string[] }
  /** Systems this isolate has actually served on the host engine, with why. */
  readonly observed: Readonly<Record<string, FallbackReason>>
  readonly memory: {
    readonly budgetBytes: number
    readonly wasmBytes: number | undefined
    readonly hostResidentBytes: number
    readonly evictions: number
    readonly hostEvictions: number
  }
} {
  const systems = hostFallbackSystems()
  return {
    kind,
    engine: engineName(),
    hostFallback: { count: systems.length, systems },
    observed: Object.fromEntries(fallbacks),
    memory: {
      budgetBytes: MEMORY_BUDGET_BYTES,
      wasmBytes: live?.engine.memoryBytes(),
      hostResidentBytes: hostResidentBytes(),
      evictions,
      hostEvictions,
    },
  }
}

/** Engine state, for tests. */
export function engineStatus(): {
  readonly kind: EngineKind
  readonly booted: boolean
  readonly memoryBytes: number | undefined
  readonly loadedMaps: readonly string[]
  readonly evictions: number
  readonly hostEvictions: number
  readonly hostResidentBytes: number
  readonly hostResident: readonly string[]
  readonly fallbacks: ReadonlyMap<string, FallbackReason>
} {
  return {
    kind,
    booted: live?.engine.isBooted() ?? false,
    memoryBytes: live?.engine.memoryBytes(),
    loadedMaps: live?.engine.loadedMaps() ?? [],
    evictions,
    hostEvictions,
    hostResidentBytes: hostResidentBytes(),
    hostResident: loadedMapCodes(),
    fallbacks,
  }
}

/**
 * The response headers that record which engine served a request —
 * `x-interscript-engine: wasm|host`, and for the host engine why
 * (`memory-budget` | `load-error` | `configuration`). Empty when the
 * request never reached an engine.
 */
export function engineHeaders(trace: EngineTrace): Record<string, string> {
  if (!trace.engine) return {}
  return {
    "x-interscript-engine": trace.engine,
    ...(trace.reason ? { "x-interscript-engine-reason": trace.reason } : {}),
  }
}

// ---------------------------------------------------------------------
// API
// ---------------------------------------------------------------------

/**
 * Transliterate `input` through `systemCode`: the wasm engine first, the
 * host engine when the wasm engine cannot take the system (`trace`
 * records which served the request and why). Only when both engines
 * fail does this reject — with the host engine's error, the real one.
 */
export async function transliterate(
  assets: MapAssets,
  systemCode: string,
  input: string,
  trace?: EngineTrace,
): Promise<string> {
  if (kind === "host") {
    const output = await onHost(assets, systemCode, input)
    if (trace) Object.assign(trace, { engine: "host", reason: "configuration" })
    return output
  }
  let wasmError: unknown
  try {
    const output = await withWasmEngine(assets, systemCode, (engine) =>
      engine.transliterateAsync(systemCode, input, "main"),
    )
    if (trace) trace.engine = "wasm"
    return output
  } catch (e) {
    // An unknown system is not a wasm failure: both engines say the same.
    if (!bundledSystemCodes().includes(systemCode as SystemCode)) throw e
    wasmError = e
  }
  const reason: FallbackReason =
    wasmError instanceof EngineMemoryBudgetError ? "memory-budget" : "load-error"
  let output: string
  try {
    output = await onHost(assets, systemCode, input)
  } catch (hostError) {
    console.error(
      JSON.stringify({
        engine: "both-failed",
        systemCode,
        wasm: String((wasmError as Error | undefined)?.message ?? wasmError).slice(0, 200),
        host: String((hostError as Error | undefined)?.message ?? hostError).slice(0, 200),
      }),
    )
    throw hostError
  }
  noteFallback(systemCode, reason, wasmError)
  if (trace) Object.assign(trace, { engine: "host", reason })
  return output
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
// Systems that fail on BOTH engines (ML-powered maps with no runtime
// configured, maps that load nowhere) are skipped, exactly as the Ruby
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
