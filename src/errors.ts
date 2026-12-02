export class InputTooLongError extends Error {
  constructor(readonly max: number) {
    super(`Input is too long (max ${max} characters)`)
    this.name = "InputTooLongError"
  }
}

export class MapNotFoundError extends Error {
  constructor(readonly systemCode: string) {
    // Byte-identical to the Ruby engine's message.
    super(`Couldn't locate ${systemCode}`)
    this.name = "MapNotFoundError"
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
  constructor(
    readonly systemCode: string,
    readonly budgetBytes: number,
    readonly linearBytes?: number,
    readonly reason?: string,
  ) {
    const budgetMiB = Math.round(budgetBytes / 1048576)
    super(
      linearBytes === undefined
        ? `Couldn't load ${systemCode} in the wasm engine: ${reason ?? "no footprint record"}`
        : `Couldn't load ${systemCode} in the wasm engine: its maps need ${(
            linearBytes / 1048576
          ).toFixed(1)} MiB of linear memory, beyond this deployment's ${budgetMiB} MiB budget`,
    )
    this.name = "EngineMemoryBudgetError"
  }
}
