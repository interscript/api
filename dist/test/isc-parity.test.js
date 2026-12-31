/**
 * Corpus-wide parity between the two engines over the maps' own embedded
 * tests (the ISC `test` blocks): for every system the wasm engine
 * admits, its output must be byte-equal to the host engine's. The
 * recorded fixtures (parity.test.ts) pin the public API; this pins the
 * engine swap across the whole served corpus (27,781 rows over 470
 * systems at maps v3.3.2 — docs/WASM-ENGINE.md).
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { parseIsc, engine as runtimeEngine } from "interscript";
import { MEMORY_BUDGET_BYTES, setEngineKind, transliterate } from "../src/engine.js";
import { detectableSystemCodes, wasmFootprint } from "../src/maps.js";
import { assetsDouble } from "./support/assets.js";
const assets = assetsDouble();
const BUDGET = MEMORY_BUDGET_BYTES;
const HEADROOM = 1.3;
const rows = [];
for (const code of detectableSystemCodes()) {
    const footprint = wasmFootprint(code);
    // Only what the wasm engine admits is comparable on both engines.
    if (!footprint || footprint.error || footprint.linearBytes === undefined)
        continue;
    if (footprint.linearBytes * HEADROOM > BUDGET)
        continue;
    for (const test of parseIsc(readFileSync(`maps/isc/${code}.isc`, "utf8")).tests ?? []) {
        rows.push({ code, input: test.input });
    }
}
afterAll(() => setEngineKind(undefined));
describe("wasm vs host over the embedded tests", () => {
    it(`is byte-equal on ${rows.length} rows across ${new Set(rows.map((r) => r.code)).size} systems`, { timeout: 1_200_000 }, async () => {
        expect(rows.length).toBeGreaterThan(8000);
        const deltas = [];
        for (const { code, input } of rows) {
            setEngineKind("host");
            const host = await transliterate(assets, code, input);
            // Not vacuous: the package runtime really ran the host engine
            // (both engines share one global `configure`; the worker's own
            // `kind` flag alone would not prove it).
            expect(runtimeEngine().kind).toBe("host");
            setEngineKind(undefined);
            const wasm = await transliterate(assets, code, input);
            expect(runtimeEngine().kind).toBe("wasm");
            if (host !== wasm) {
                deltas.push(`${code} ${JSON.stringify(input)}: host ${JSON.stringify(host)} wasm ${JSON.stringify(wasm)}`);
            }
        }
        expect(deltas).toEqual([]);
    });
});
