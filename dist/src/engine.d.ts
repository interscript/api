/**
 * Engine wiring. ONE strategy object serves both engines through the
 * map-strategies surface: its main channel compiles the JSON-IR assets
 * (maps/<code>.json) for the host engine — the TypeScript interpreter —
 * and its `.source` channel serves the ISC sources (maps/isc/<code>.isc)
 * to the wasm engine, the interscript-rs core behind
 * `@interscript/engine-wasm`.
 *
 * The wasm engine is FIRST; the host engine is the per-request
 * fallback. When the wasm engine cannot take a system — its closure does
 * not fit the memory budget (admission refuses before anything is
 * parsed), or the maps fail to load or run there — that request runs on
 * the host engine instead. Every bundled system is served (289 of 289
 * at the committed budget: 278 on wasm, 11 on the host fallback); the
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
import { type SystemCode } from "interscript";
import { bundledSystemCodes, type MapAssets } from "./maps.js";
export type EngineKind = "wasm" | "host";
/** Why a request ran on the host engine. */
export type FallbackReason = "memory-budget" | "load-error" | "configuration";
/** Per-request record of which engine served it; read for headers and logs. */
export interface EngineTrace {
    engine?: "wasm" | "host";
    reason?: FallbackReason;
}
/**
 * The memory budget per isolate for BOTH resident sets together — the
 * wasm arena's high-water mark plus the host engine's resident IR.
 * Cloudflare caps an isolate at 128 MiB including the JavaScript heap;
 * the remaining 20 MiB are what the runtime, the request bodies (input
 * cap 1 MB) and the engine's own working memory get.
 */
export declare const MEMORY_BUDGET_BYTES: number;
/** Select the engine for this isolate: "wasm" (first, with host fallback) or "host". */
export declare function setEngineKind(preference: string | undefined): void;
export declare function engineKind(): EngineKind;
/** The `/info` engine string. */
export declare function engineName(): string;
/**
 * The systems the wasm engine does not take under the committed budget:
 * the deterministic host-fallback set (every one the gate refuses, plus
 * every one that does not load in wasm at all).
 */
export declare function hostFallbackSystems(): readonly string[];
/** Engine and memory state: `/v1/info`, the tests, the deployment's logs. */
export declare function engineReport(): {
    readonly kind: EngineKind;
    readonly engine: string;
    readonly hostFallback: {
        readonly count: number;
        readonly systems: readonly string[];
    };
    /** Systems this isolate has actually served on the host engine, with why. */
    readonly observed: Readonly<Record<string, FallbackReason>>;
    readonly memory: {
        readonly budgetBytes: number;
        readonly wasmBytes: number | undefined;
        readonly hostResidentBytes: number;
        readonly evictions: number;
        readonly hostEvictions: number;
    };
};
/** Engine state, for tests. */
export declare function engineStatus(): {
    readonly kind: EngineKind;
    readonly booted: boolean;
    readonly memoryBytes: number | undefined;
    readonly loadedMaps: readonly string[];
    readonly evictions: number;
    readonly hostEvictions: number;
    readonly hostResidentBytes: number;
    readonly hostResident: readonly string[];
    readonly fallbacks: ReadonlyMap<string, FallbackReason>;
};
/**
 * The response headers that record which engine served a request —
 * `x-interscript-engine: wasm|host`, and for the host engine why
 * (`memory-budget` | `load-error` | `configuration`). Empty when the
 * request never reached an engine.
 */
export declare function engineHeaders(trace: EngineTrace): Record<string, string>;
/**
 * Transliterate `input` through `systemCode`: the wasm engine first, the
 * host engine when the wasm engine cannot take the system (`trace`
 * records which served the request and why). Only when both engines
 * fail does this reject — with the host engine's error, the real one.
 */
export declare function transliterate(assets: MapAssets, systemCode: string, input: string, trace?: EngineTrace): Promise<string>;
export declare function detect(assets: MapAssets, input: string, output: string): Promise<{
    mapName: string;
    distance: number;
}[]>;
export { bundledSystemCodes };
export type { SystemCode };
