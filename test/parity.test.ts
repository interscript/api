/**
 * Parity gate: fixtures recorded from the production Ruby API must
 * replay byte-identically through this implementation. Zero-diff is the
 * release gate (see scripts/record-fixtures.mjs).
 *
 * Two engines replay them. The default (wasm-first) serves most systems
 * on the wasm engine and the rest through the per-request host fallback
 * (docs/WASM-ENGINE.md) — every fixture replays byte-identically, and
 * the two over-budget fixtures are asserted to have taken the fallback.
 * The host engine alone (INTERSCRIPT_ENGINE=host) replays them all too.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { engine as runtimeEngine } from "interscript"
import { app } from "../src/server.js"
import { MEMORY_BUDGET_BYTES, engineKind, engineStatus } from "../src/engine.js"
import { detectableSystemCodes, wasmFootprint } from "../src/maps.js"
import { assetsDouble } from "./support/assets.js"

const RELOAD_HEADROOM = 1.3

interface Fixture {
  kind: string
  result: { data?: Record<string, unknown>; errors?: { message: string }[] }
  [key: string]: unknown
}

const fixtures = JSON.parse(readFileSync("test/fixtures/parity.json", "utf-8")) as Fixture[]

/** Whether the wasm engine admits `systemCode` under the committed budget. */
function admittedByWasm(systemCode: string): boolean {
  const footprint = wasmFootprint(systemCode)
  return (
    footprint !== undefined &&
    footprint.error === undefined &&
    footprint.linearBytes !== undefined &&
    footprint.linearBytes * RELOAD_HEADROOM <= MEMORY_BUDGET_BYTES
  )
}

function fixtureQuery(fixture: Fixture): string {
  if (fixture.kind === "transliterate") {
    return `{ transliterate(systemCode: ${JSON.stringify(fixture.systemCode)}, input: ${JSON.stringify(fixture.input)}) }`
  }
  if (fixture.kind === "detect") {
    return `{ detect(input: ${JSON.stringify(fixture.input)}, output: ${JSON.stringify(fixture.output)}) { mapName distance } }`
  }
  return "{ info }"
}

interface Run {
  body: Record<string, unknown>
  engine: string | undefined
  reason: string | undefined
}

async function run(query: string, env: Record<string, unknown>): Promise<Run> {
  const response = await app.request(
    "https://example.org/graphql",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    },
    env,
  )
  return {
    body: (await response.json()) as Record<string, unknown>,
    engine: response.headers.get("x-interscript-engine") ?? undefined,
    reason: response.headers.get("x-interscript-engine-reason") ?? undefined,
  }
}

describe("production parity — wasm first, host fallback (default)", () => {
  it("replays every recorded fixture byte-identically", async () => {
    expect(engineKind()).toBe("wasm")
    let fallbacks = 0
    for (const fixture of fixtures) {
      // info carries our own version string by design; compare the shape.
      if (fixture.kind === "info") {
        const ours = await run("{ info }", { ASSETS: assetsDouble() })
        expect(Object.keys(ours.body.data ?? {})).toEqual(["info"])
        continue
      }
      const ours = await run(fixtureQuery(fixture), { ASSETS: assetsDouble() })
      expect(ours.body.data ?? ours.body.errors).toEqual(
        fixture.result.data ?? fixture.result.errors,
      )
      if (fixture.kind === "transliterate" && !admittedByWasm(fixture.systemCode as string)) {
        // The over-budget recordings (the two Han systems) came through
        // the host fallback, with the same bytes.
        expect(ours.engine).toBe("host")
        expect(ours.reason).toBe("memory-budget")
        fallbacks++
      }
    }
    expect(fallbacks).toBe(2)
    expect(engineStatus().booted).toBe(true)
  }, 120_000)
})

describe("production parity — host engine alone (INTERSCRIPT_ENGINE=host)", () => {
  it("replays every recorded fixture byte-identically", async () => {
    const env = { ASSETS: assetsDouble(), INTERSCRIPT_ENGINE: "host" }
    for (const fixture of fixtures) {
      if (fixture.kind === "info") {
        const ours = await run("{ info }", env)
        expect(Object.keys(ours.body.data ?? {})).toEqual(["info"])
        continue
      }
      const ours = await run(fixtureQuery(fixture), env)
      // Not vacuous: the package runtime ran the host engine.
      if (fixture.kind === "transliterate") {
        expect(runtimeEngine().kind).toBe("host")
        expect(ours.engine).toBe("host")
        expect(ours.reason).toBe("configuration")
      }
      expect(ours.body.data ?? ours.body.errors).toEqual(
        fixture.result.data ?? fixture.result.errors,
      )
    }
    expect(engineKind()).toBe("host")
  }, 120_000)
})

describe("footprint table", () => {
  it("covers every detectable system (the gate admits nothing it cannot size)", () => {
    expect(detectableSystemCodes().filter((code) => wasmFootprint(code) === undefined)).toEqual([])
  })
})
