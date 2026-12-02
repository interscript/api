/**
 * Parity gate: fixtures recorded from the production Ruby API must
 * replay byte-identically through this implementation. Zero-diff is the
 * release gate (see scripts/record-fixtures.mjs).
 *
 * Two engines replay them. The wasm engine (the default) serves every
 * system whose measured footprint fits the memory budget
 * (docs/WASM-ENGINE.md) and refuses the others with a typed error
 * before parsing anything; the host engine (INTERSCRIPT_ENGINE=host)
 * serves every system. So: every fixture replays byte-identically on
 * the host engine, and on the wasm engine wherever the wasm engine
 * admits the system — the two refusal fixtures are asserted as
 * refusals there.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { engine as runtimeEngine } from "interscript"
import { app } from "../src/server.js"
import { WASM_MEMORY_BUDGET_BYTES, engineKind, wasmStatus } from "../src/engine.js"
import { detectableSystemCodes, wasmFootprint } from "../src/maps.js"
import { assetsDouble } from "./support/assets.js"

const RELOAD_HEADROOM = 1.3

interface Fixture {
  kind: string
  result: { data?: Record<string, unknown>; errors?: { message: string }[] }
  [key: string]: unknown
}

const fixtures = JSON.parse(readFileSync("test/fixtures/parity.json", "utf-8")) as Fixture[]

function fixtureQuery(fixture: Fixture): string {
  if (fixture.kind === "transliterate") {
    return `{ transliterate(systemCode: ${JSON.stringify(fixture.systemCode)}, input: ${JSON.stringify(fixture.input)}) }`
  }
  if (fixture.kind === "detect") {
    return `{ detect(input: ${JSON.stringify(fixture.input)}, output: ${JSON.stringify(fixture.output)}) { mapName distance } }`
  }
  return "{ info }"
}

async function run(query: string, env: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await app.request(
    "https://example.org/graphql",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    },
    env,
  )
  return (await response.json()) as Record<string, unknown>
}

/** Whether the wasm engine admits `systemCode` under the committed budget (the gate's rule). */
function admittedByWasm(systemCode: string): boolean {
  const footprint = wasmFootprint(systemCode)
  return (
    footprint !== undefined &&
    !("error" in footprint) &&
    footprint.linearBytes * RELOAD_HEADROOM <= WASM_MEMORY_BUDGET_BYTES
  )
}

describe("production parity — wasm engine (default)", () => {
  it("replays every recorded fixture byte-identically, refusing the over-budget systems", async () => {
    expect(engineKind()).toBe("wasm")
    for (const fixture of fixtures) {
      // info carries our own version string by design; compare the shape.
      if (fixture.kind === "info") {
        const ours = await run("{ info }", { ASSETS: assetsDouble() })
        expect(Object.keys(ours.data ?? {})).toEqual(["info"])
        continue
      }
      const ours = await run(fixtureQuery(fixture), { ASSETS: assetsDouble() })
      if (fixture.kind === "transliterate" && !admittedByWasm(fixture.systemCode as string)) {
        // The documented refusal: nothing parsed, the system named.
        const message = (ours.errors as { message: string }[] | undefined)?.[0]?.message
        expect(message).toContain(
          `Couldn't load ${fixture.systemCode as string} in the wasm engine`,
        )
        expect(message).toContain("beyond this deployment's")
        continue
      }
      expect(ours.data ?? ours.errors).toEqual(fixture.result.data ?? fixture.result.errors)
    }
    expect(wasmStatus().booted).toBe(true)
  }, 120_000)
})

describe("production parity — host engine (INTERSCRIPT_ENGINE=host)", () => {
  it("replays every recorded fixture byte-identically", async () => {
    const env = { ASSETS: assetsDouble(), INTERSCRIPT_ENGINE: "host" }
    for (const fixture of fixtures) {
      if (fixture.kind === "info") {
        const ours = await run("{ info }", env)
        expect(Object.keys(ours.data ?? {})).toEqual(["info"])
        continue
      }
      const ours = await run(fixtureQuery(fixture), env)
      // Not vacuous: the package runtime ran the host engine (the worker's
      // `kind` flag alone would not prove it — both share one `configure`).
      if (fixture.kind === "transliterate") expect(runtimeEngine().kind).toBe("host")
      expect(ours.data ?? ours.errors).toEqual(fixture.result.data ?? fixture.result.errors)
    }
    expect(engineKind()).toBe("host")
  }, 120_000)
})

describe("footprint table", () => {
  it("covers every detectable system (the gate refuses nothing it cannot size)", () => {
    const missing = detectableSystemCodes().filter((code) => wasmFootprint(code) === undefined)
    expect(missing).toEqual([])
  })
})
