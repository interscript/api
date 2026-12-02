export declare class InputTooLongError extends Error {
    readonly max: number;
    constructor(max: number);
}
export declare class MapNotFoundError extends Error {
    readonly systemCode: string;
    constructor(systemCode: string);
}
/**
 * Neither engine can hold a system's maps within the isolate's memory
 * budget (docs/WASM-ENGINE.md): the wasm engine's closure does not fit,
 * and the host engine's resident IR does not fit on top of the wasm
 * arena already resident. Deterministic for the isolate's state — a
 * retry changes nothing. The common case (the wasm engine refuses a
 * closure) is not an error at all: the request falls back to the host
 * engine.
 */
export declare class EngineMemoryBudgetError extends Error {
    readonly systemCode: string;
    readonly budgetBytes: number;
    readonly detail: string;
    constructor(systemCode: string, budgetBytes: number, detail: string);
}
