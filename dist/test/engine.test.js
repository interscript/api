/**
 * Engine configuration: the wasm engine is the default, the host engine
 * stays selectable behind INTERSCRIPT_ENGINE, and the memory gate
 * admits / evicts / refuses as documented (docs/WASM-ENGINE.md).
 */
import { afterEach, describe, expect, it } from "vitest";
import { MapNotFoundError, engine as runtimeEngine } from "interscript";
import { app } from "../src/server.js";
import { WASM_MEMORY_BUDGET_BYTES, engineKind, engineName, setEngineKind, transliterate, wasmStatus, } from "../src/engine.js";
import { EngineMemoryBudgetError } from "../src/errors.js";
import { bundledSystemCodes, detectableSystemCodes, wasmFootprint } from "../src/maps.js";
import { assetsDouble } from "./support/assets.js";
const RELOAD_HEADROOM = 1.3;
const assets = assetsDouble();
/** Systems by measured footprint, smallest first, with a linear footprint. */
function measured() {
    return bundledSystemCodes()
        .map((code) => ({ code, footprint: wasmFootprint(code) }))
        .filter((row) => row.footprint !== undefined && !("error" in row.footprint))
        .map((row) => ({ code: row.code, linearBytes: row.footprint.linearBytes }))
        .sort((a, b) => a.linearBytes - b.linearBytes);
}
function admitted(rows = measured()) {
    return rows.filter((row) => row.linearBytes * RELOAD_HEADROOM <= WASM_MEMORY_BUDGET_BYTES);
}
afterEach(() => setEngineKind(undefined));
describe("engine selection", () => {
    it("defaults to the wasm engine and loads a closure lazily", async () => {
        expect(engineKind()).toBe("wasm");
        expect(engineName()).toMatch(/^interscript-ts@wasm\/interscript-rs@\d+\.\d+\.\d+$/);
        const georgian = measured().find((row) => row.code === "alalc-kat-Geor-Latn-1997");
        const output = await transliterate(assets, georgian.code, "ქართული");
        expect(output).toBe("kʻartʻuli");
        const status = wasmStatus();
        expect(status.booted).toBe(true);
        expect(status.loadedMaps).toContain(georgian.code);
        // The arena holds what the committed measurement said it would
        // (±10%: the measured figure is a fresh engine's exact high-water
        // mark; this engine may carry an earlier test's mark).
        expect(status.memoryBytes).toBeGreaterThanOrEqual(georgian.linearBytes * 0.9);
    });
    it("serves the same bytes on the host engine", async () => {
        const georgian = "alalc-kat-Geor-Latn-1997";
        const onWasm = await transliterate(assets, georgian, "ქართული მწიგნური ენა");
        expect(runtimeEngine().kind).toBe("wasm");
        setEngineKind("host");
        expect(engineKind()).toBe("host");
        expect(engineName()).toBe("interscript-ts@native-interpreter");
        expect(await transliterate(assets, georgian, "ქართული მწიგნური ენა")).toBe(onWasm);
        // The package runtime followed the selection (both share one configure).
        expect(runtimeEngine().kind).toBe("host");
        setEngineKind(undefined);
        expect(await transliterate(assets, georgian, "ქართული მწიგნური ენა")).toBe(onWasm);
        expect(runtimeEngine().kind).toBe("wasm");
    });
    it("INTERSCRIPT_ENGINE selects the engine per deployment through the server", async () => {
        const info = async (env) => {
            const res = await app.request("https://example.org/v1/info", undefined, env);
            return (await res.json()).engine;
        };
        expect(await info({ ASSETS: assets, INTERSCRIPT_ENGINE: "host" })).toBe("interscript-ts@native-interpreter");
        expect(await info({ ASSETS: assets })).toMatch(/^interscript-ts@wasm\//);
        expect(await info({ ASSETS: assets, INTERSCRIPT_ENGINE: "bogus" })).toMatch(/^interscript-ts@wasm\//);
    });
    it("unknown systems still raise the engine's MapNotFoundError", async () => {
        // The API layer renders it as the Ruby-compatible "Couldn't locate".
        await expect(transliterate(assets, "nope-xxx-Xxx-Xxx-0000", "x")).rejects.toBeInstanceOf(MapNotFoundError);
    });
});
describe("memory gate", () => {
    it("refuses an over-budget system before anything is fetched or parsed", async () => {
        const small = admitted()[0];
        await transliterate(assets, small.code, "a");
        const before = wasmStatus();
        assets.fetched.length = 0;
        // The smallest refused system, by the committed table.
        const refused = measured().find((row) => row.linearBytes * RELOAD_HEADROOM > WASM_MEMORY_BUDGET_BYTES);
        const error = await transliterate(assets, refused.code, "a").catch((e) => e);
        expect(error).toBeInstanceOf(EngineMemoryBudgetError);
        expect(error.message).toContain(`Couldn't load ${refused.code} in the wasm engine`);
        expect(assets.fetched).toEqual([]);
        expect(wasmStatus().memoryBytes).toBe(before.memoryBytes);
        expect(wasmStatus().loadedMaps).toEqual(before.loadedMaps);
    });
    it("REST answers the refusal as engine_memory_budget", async () => {
        const refused = measured().find((row) => row.linearBytes * RELOAD_HEADROOM > WASM_MEMORY_BUDGET_BYTES);
        const res = await app.request("https://example.org/v1/transliterate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ system: refused.code, input: "a" }),
        }, { ASSETS: assets });
        expect(res.status).toBe(500);
        const body = (await res.json());
        expect(body.error.code).toBe("engine_memory_budget");
        expect(body.error.message).toContain(refused.code);
    });
    it("serves a resident system without eviction (the warm path)", async () => {
        const heavy = admitted().reverse()[0];
        await transliterate(assets, heavy.code, "한국");
        const before = wasmStatus();
        expect(before.loadedMaps).toContain(heavy.code);
        // A heavy resident closure fills the budget on its own; asking for
        // it again must not evict and reload it.
        expect(before.memoryBytes + heavy.linearBytes * RELOAD_HEADROOM).toBeGreaterThan(WASM_MEMORY_BUDGET_BYTES);
        for (let i = 0; i < 5; i++) {
            expect(await transliterate(assets, heavy.code, "한국")).toBe(await transliterate(assets, heavy.code, "한국"));
        }
        expect(wasmStatus().evictions).toBe(before.evictions);
        expect(wasmStatus().loadedMaps).toContain(heavy.code);
    }, 180_000);
    it("evicts the live set once the arena is full and keeps the mark under the budget", async () => {
        // The heaviest admitted closures (the 72 MiB jamo family): the
        // second one cannot join the first within the budget.
        const heavy = admitted().reverse().slice(0, 3);
        expect(heavy[0].linearBytes * 2).toBeGreaterThan(WASM_MEMORY_BUDGET_BYTES);
        for (const row of heavy) {
            expect(typeof (await transliterate(assets, row.code, "한국"))).toBe("string");
        }
        const status = wasmStatus();
        expect(status.evictions).toBeGreaterThanOrEqual(2);
        expect(status.memoryBytes).toBeLessThanOrEqual(WASM_MEMORY_BUDGET_BYTES);
        expect(status.memoryBytes).toBeGreaterThanOrEqual(heavy[0].linearBytes * 0.9);
        // The mark is the first closure's; only the last closure is resident.
        const last = wasmFootprint(heavy.at(-1).code);
        expect(status.loadedMaps.length).toBeLessThanOrEqual(last && !("error" in last) ? last.maps : 0);
        expect(status.loadedMaps).toContain(heavy.at(-1).code);
    }, 180_000);
    it("serialises the lifecycle: concurrent requests never meet a disposed engine", async () => {
        // Heavy closures force evictions while the light ones are in flight.
        const mix = [...admitted().reverse().slice(0, 3), ...admitted().slice(0, 5)];
        const outputs = await Promise.all(mix.map((row) => transliterate(assets, row.code, "ab 한국 ქართული")));
        for (const output of outputs)
            expect(typeof output).toBe("string");
        expect(wasmStatus().evictions).toBeGreaterThan(0);
        expect(wasmStatus().memoryBytes).toBeLessThanOrEqual(WASM_MEMORY_BUDGET_BYTES);
    }, 180_000);
    it("covers every detectable system with a measurement", () => {
        expect(detectableSystemCodes().filter((code) => wasmFootprint(code) === undefined)).toEqual([]);
    });
});
