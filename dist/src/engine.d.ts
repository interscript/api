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
import { type SystemCode } from "interscript";
import { bundledSystemCodes, type MapAssets } from "./maps.js";
export type EngineKind = "wasm" | "host";
/**
 * The wasm memory budget per isolate. Cloudflare caps an isolate at
 * 128 MiB including the JavaScript heap; the difference is what the
 * heap, the request bodies and the runtime itself get.
 */
export declare const WASM_MEMORY_BUDGET_BYTES: number;
/** Select the engine for this isolate ("wasm" unless asked otherwise). */
export declare function setEngineKind(preference: string | undefined): void;
export declare function engineKind(): EngineKind;
/** The `/info` engine string. */
export declare function engineName(): string;
/** Engine state, for tests and the deployment's logs. */
export declare function wasmStatus(): {
    readonly kind: EngineKind;
    readonly booted: boolean;
    readonly memoryBytes: number | undefined;
    readonly loadedMaps: readonly string[];
    readonly evictions: number;
};
export declare function transliterate(assets: MapAssets, systemCode: string, input: string): Promise<string>;
export declare function detect(assets: MapAssets, input: string, output: string): Promise<{
    mapName: string;
    distance: number;
}[]>;
export { bundledSystemCodes };
export type { SystemCode };
