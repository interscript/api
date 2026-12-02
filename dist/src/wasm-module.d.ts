import type { WasmEngineModule } from "interscript";
/** The initialised module (memoised: a second instance would be a second arena). */
export declare function wasmModule(): WasmEngineModule;
