export declare class InputTooLongError extends Error {
    readonly max: number;
    constructor(max: number);
}
export declare class MapNotFoundError extends Error {
    readonly systemCode: string;
    constructor(systemCode: string);
}
/**
 * The wasm engine cannot hold a system's maps within the isolate's
 * memory budget (docs/WASM-ENGINE.md). Deterministic for a deployment:
 * the system's measured footprint does not fit, whatever else is
 * loaded. `linearBytes` is the measured footprint — undefined when the
 * system has no measurement at all (unloadable, or the assets and the
 * footprint table come from different maps releases).
 */
export declare class EngineMemoryBudgetError extends Error {
    readonly systemCode: string;
    readonly budgetBytes: number;
    readonly linearBytes?: number | undefined;
    readonly reason?: string | undefined;
    constructor(systemCode: string, budgetBytes: number, linearBytes?: number | undefined, reason?: string | undefined);
}
