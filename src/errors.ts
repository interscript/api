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
 * Neither engine can hold a system's maps within the isolate's memory
 * budget (docs/WASM-ENGINE.md): the wasm engine's closure does not fit,
 * and the host engine's resident IR does not fit on top of the wasm
 * arena already resident. Deterministic for the isolate's state — a
 * retry changes nothing. The common case (the wasm engine refuses a
 * closure) is not an error at all: the request falls back to the host
 * engine.
 */
export class EngineMemoryBudgetError extends Error {
  constructor(
    readonly systemCode: string,
    readonly budgetBytes: number,
    readonly detail: string,
  ) {
    super(
      `Couldn't load ${systemCode}: ${detail} (memory budget ${Math.round(budgetBytes / 1048576)} MiB)`,
    )
    this.name = "EngineMemoryBudgetError"
  }
}
