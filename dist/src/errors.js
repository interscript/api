export class InputTooLongError extends Error {
    max;
    constructor(max) {
        super(`Input is too long (max ${max} characters)`);
        this.max = max;
        this.name = "InputTooLongError";
    }
}
export class MapNotFoundError extends Error {
    systemCode;
    constructor(systemCode) {
        // Byte-identical to the Ruby engine's message.
        super(`Couldn't locate ${systemCode}`);
        this.systemCode = systemCode;
        this.name = "MapNotFoundError";
    }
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
export class EngineMemoryBudgetError extends Error {
    systemCode;
    budgetBytes;
    detail;
    constructor(systemCode, budgetBytes, detail) {
        super(`Couldn't load ${systemCode}: ${detail} (memory budget ${Math.round(budgetBytes / 1048576)} MiB)`);
        this.systemCode = systemCode;
        this.budgetBytes = budgetBytes;
        this.detail = detail;
        this.name = "EngineMemoryBudgetError";
    }
}
