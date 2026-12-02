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
 * The wasm engine cannot hold a system's maps within the isolate's
 * memory budget (docs/WASM-ENGINE.md). Deterministic for a deployment:
 * the system's measured footprint does not fit, whatever else is
 * loaded. `linearBytes` is the measured footprint — undefined when the
 * system has no measurement at all (unloadable, or the assets and the
 * footprint table come from different maps releases).
 */
export class EngineMemoryBudgetError extends Error {
    systemCode;
    budgetBytes;
    linearBytes;
    reason;
    constructor(systemCode, budgetBytes, linearBytes, reason) {
        const budgetMiB = Math.round(budgetBytes / 1048576);
        super(linearBytes === undefined
            ? `Couldn't load ${systemCode} in the wasm engine: ${reason ?? "no footprint record"}`
            : `Couldn't load ${systemCode} in the wasm engine: its maps need ${(linearBytes / 1048576).toFixed(1)} MiB of linear memory, beyond this deployment's ${budgetMiB} MiB budget`);
        this.systemCode = systemCode;
        this.budgetBytes = budgetBytes;
        this.linearBytes = linearBytes;
        this.reason = reason;
        this.name = "EngineMemoryBudgetError";
    }
}
