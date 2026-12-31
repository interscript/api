/**
 * Engine selection and the memory gate: the wasm engine first, the host
 * engine as a per-request fallback (deterministic, recorded),
 * INTERSCRIPT_ENGINE=host for the host engine alone, and both resident
 * sets under one budget (docs/WASM-ENGINE.md).
 */
import { afterEach, describe, expect, it } from "vitest";
import { MapNotFoundError, engine as runtimeEngine } from "interscript";
import { app } from "../src/server.js";
import { MEMORY_BUDGET_BYTES, engineKind, engineName, engineStatus, hostFallbackSystems, setEngineKind, transliterate, } from "../src/engine.js";
import { bundledSystemCodes, detectableSystemCodes, wasmFootprint } from "../src/maps.js";
import { assetsDouble } from "./support/assets.js";
const HEADROOM = 1.3;
const MIB = 1048576;
const assets = assetsDouble();
/** Bundled systems with a wasm measurement, by wasm footprint, smallest first. */
function measured() {
    const rows = [];
    for (const code of bundledSystemCodes()) {
        const footprint = wasmFootprint(code);
        if (footprint?.linearBytes === undefined)
            continue;
        rows.push({ code, linearBytes: footprint.linearBytes, hostBytes: footprint.hostBytes });
    }
    return rows.sort((a, b) => a.linearBytes - b.linearBytes);
}
/** Systems the wasm engine admits under the committed budget. */
function admitted() {
    return measured().filter((row) => row.linearBytes * HEADROOM <= MEMORY_BUDGET_BYTES);
}
async function run(systemCode, input, env = { ASSETS: assets }) {
    const res = await app.request("https://example.org/v1/transliterate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ system: systemCode, input }),
    }, env);
    return {
        status: res.status,
        body: (await res.json()),
        engine: res.headers.get("x-interscript-engine") ?? undefined,
        reason: res.headers.get("x-interscript-engine-reason") ?? undefined,
    };
}
afterEach(() => setEngineKind(undefined));
describe("engine selection", () => {
    it("serves on the wasm engine first, lazily", async () => {
        expect(engineKind()).toBe("wasm");
        expect(engineName()).toMatch(/^interscript-ts@wasm\/interscript-rs@\d+\.\d+\.\d+$/);
        const georgian = "alalc-kat-Geor-Latn-1997";
        const trace = {};
        expect(await transliterate(assets, georgian, "ქართული", trace)).toBe("kʻartʻuli");
        expect(trace).toEqual({ engine: "wasm" });
        expect(runtimeEngine().kind).toBe("wasm");
        const status = engineStatus();
        expect(status.booted).toBe(true);
        expect(status.loadedMaps).toContain(georgian);
        // The arena holds what the committed measurement said it would.
        expect(status.memoryBytes).toBeGreaterThanOrEqual((wasmFootprint(georgian)?.linearBytes ?? 0) * 0.9);
        expect(status.memoryBytes).toBeLessThanOrEqual(MEMORY_BUDGET_BYTES);
    });
    it("INTERSCRIPT_ENGINE=host selects the host engine alone; wasm is wasm-first", async () => {
        const georgian = "alalc-kat-Geor-Latn-1997";
        const onWasm = await transliterate(assets, georgian, "ქართული მწიგნური ენა");
        const res = await run(georgian, "ქართული მწიგნური ენა", {
            ASSETS: assets,
            INTERSCRIPT_ENGINE: "host",
        });
        expect(res.engine).toBe("host");
        expect(res.reason).toBe("configuration");
        expect(res.body["output"]).toBe(onWasm);
        expect(runtimeEngine().kind).toBe("host");
        const info = async (env) => {
            const r = await app.request("https://example.org/v1/info", undefined, env);
            return (await r.json()).engine;
        };
        expect(await info({ ASSETS: assets, INTERSCRIPT_ENGINE: "host" })).toBe("interscript-ts@native-interpreter");
        expect(await info({ ASSETS: assets, INTERSCRIPT_ENGINE: "wasm" })).toMatch(/^interscript-ts@wasm\//);
        expect(await info({ ASSETS: assets, INTERSCRIPT_ENGINE: "bogus" })).toMatch(/^interscript-ts@wasm\//);
        expect(await info({ ASSETS: assets })).toMatch(/^interscript-ts@wasm\//);
    });
    it("unknown systems raise the engine's MapNotFoundError without a fallback", async () => {
        // The API layer renders it as the Ruby-compatible "Couldn't locate".
        await expect(transliterate(assets, "nope-xxx-Xxx-Xxx-0000", "x")).rejects.toBeInstanceOf(MapNotFoundError);
        expect(engineStatus().fallbacks.size).toBe(0);
    });
});
describe("host fallback", () => {
    it("an over-budget system runs on the host engine with the recorded bytes", async () => {
        const fixture = { code: "acadsin-zho-Hani-Latn-2002", input: "阜康", output: "Fukang" };
        // Recorded from the production Ruby API (test/fixtures/parity.json).
        expect((wasmFootprint(fixture.code)?.linearBytes ?? 0) * HEADROOM).toBeGreaterThan(MEMORY_BUDGET_BYTES);
        // Warm the wasm engine so the refusal's "nothing parsed" is observable.
        const small = admitted()[0];
        await transliterate(assets, small.code, "a");
        const before = engineStatus();
        const trace = {};
        expect(await transliterate(assets, fixture.code, fixture.input, trace)).toBe(fixture.output);
        expect(trace).toEqual({ engine: "host", reason: "memory-budget" });
        expect(engineStatus().memoryBytes).toBe(before.memoryBytes);
        expect(engineStatus().loadedMaps).toEqual(before.loadedMaps);
        expect(engineStatus().fallbacks.get(fixture.code)).toBe("memory-budget");
        // The IR was fetched for the host engine; the ISC source never was.
        expect(assets.fetched).toContain(`/${fixture.code}.json`);
        expect(assets.fetched).not.toContain(`/isc/${fixture.code}.isc`);
    });
    it("a wasm load error runs on the host engine with the host engine's bytes", async () => {
        // odni-prs-Arab-Latn-2004 (the 2.5.2 stray character) is fixed in
        // 3.3.2 and loads on the wasm engine; exercise the load-error
        // fallback with a corrupt ISC asset instead.
        const fixed = "odni-prs-Arab-Latn-2004";
        expect(wasmFootprint(fixed)?.error).toBeUndefined();
        const trace = {};
        await transliterate(assets, fixed, "عبد الله", trace);
        expect(trace).toEqual({ engine: "wasm" });
        const code = "un-tam-Taml-Latn-1972";
        const broken = assetsDouble();
        const realFetch = broken.fetch;
        broken.fetch = async (url) => {
            const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
            if (href.includes(`/isc/${code}.isc`))
                return new Response("this is not a map {", { status: 200 });
            return realFetch(url);
        };
        const trace2 = {};
        const output = await transliterate(broken, code, "தமிழ்", trace2);
        expect(trace2).toEqual({ engine: "host", reason: "load-error" });
        expect(engineStatus().fallbacks.get(code)).toBe("load-error");
        setEngineKind("host");
        expect(await transliterate(broken, code, "தமிழ்")).toBe(output);
    });
    it("REST and GraphQL answer 200 with the engine headers", async () => {
        const refused = await run("acadsin-zho-Hani-Latn-2002", "阜康");
        expect(refused.status).toBe(200);
        expect(refused.body["output"]).toBe("Fukang");
        expect(refused.engine).toBe("host");
        expect(refused.reason).toBe("memory-budget");
        const served = await run("alalc-kat-Geor-Latn-1997", "ქართული");
        expect(served.engine).toBe("wasm");
        expect(served.reason).toBeUndefined();
        const gql = await app.request("https://example.org/graphql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                query: '{ transliterate(systemCode: "acadsin-zho-Hani-Latn-2002", input: "阜康") }',
            }),
        }, { ASSETS: assets });
        expect(gql.headers.get("x-interscript-engine")).toBe("host");
        expect(gql.headers.get("x-interscript-engine-reason")).toBe("memory-budget");
        expect((await gql.json()).data.transliterate).toBe("Fukang");
    });
    it("lists the deterministic fallback set in /v1/info", async () => {
        const systems = hostFallbackSystems();
        expect(systems).toHaveLength(11);
        expect(systems).toContain("acadsin-zho-Hani-Latn-2002");
        expect(systems).toContain("alalc-cjm-Cham-Latn-2015");
        expect(systems).toContain("var-ara-Arab-Arab-rababa");
        expect(systems).not.toContain("odni-prs-Arab-Latn-2004");
        const res = await app.request("https://example.org/v1/info", undefined, { ASSETS: assets });
        const body = (await res.json());
        expect(body.engine).toMatch(/^interscript-ts@wasm\//);
        expect(body.host_fallback.count).toBe(11);
        expect(body.host_fallback.systems).toEqual([...systems]);
        // What this isolate has actually served on the host engine.
        expect(body.host_fallback_observed["acadsin-zho-Hani-Latn-2002"]).toBe("memory-budget");
        expect(body.memory.budgetBytes).toBe(MEMORY_BUDGET_BYTES);
        expect(body.memory.wasmBytes + body.memory.hostResidentBytes).toBeLessThanOrEqual(body.memory.budgetBytes);
    });
    it("fails with the host engine's error only when both engines fail", async () => {
        // A bundled system nothing has loaded yet in this isolate: a
        // resident closure would be served without any asset at all.
        const code = "bgnpcgn-deu-Latn-Latn-2000";
        expect(engineStatus().loadedMaps).not.toContain(code);
        // A deployment missing both assets of the system.
        const broken = assetsDouble();
        const realFetch = broken.fetch;
        broken.fetch = async (url) => {
            const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
            return href.includes(code) ? new Response(null, { status: 404 }) : realFetch(url);
        };
        await expect(transliterate(broken, code, "x")).rejects.toBeInstanceOf(MapNotFoundError);
        expect(engineStatus().fallbacks.has(code)).toBe(false);
        const res = await run(code, "x", { ASSETS: broken });
        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            error: { code: "map_not_found", message: `Couldn't locate ${code}` },
        });
    });
});
describe("memory gate", () => {
    it("counts the host engine's resident IR in the same budget, evicting the cheaper set", async () => {
        // The Korean romanization closure: 16.9 MiB of IR on the host engine.
        const korean = "bgn-kor-Kore-Latn-1943";
        await transliterate(assets, korean, "한국");
        expect(engineStatus().hostResident).toContain("var-kor-Kore-Hang-2013");
        expect(engineStatus().hostResidentBytes).toBeGreaterThan(15 * MIB);
        // A 72 MiB wasm closure does not fit beside it: the host set goes
        // (it reloads in tens of ms), the wasm closure loads.
        const heavy = admitted().reverse()[0];
        expect(heavy.linearBytes * HEADROOM + engineStatus().hostResidentBytes).toBeGreaterThan(MEMORY_BUDGET_BYTES);
        await transliterate(assets, heavy.code, "한국");
        expect(engineStatus().hostEvictions).toBe(1);
        expect(engineStatus().hostResidentBytes).toBe(0);
        expect(engineStatus().memoryBytes).toBeGreaterThanOrEqual(heavy.linearBytes * 0.9);
        // Back on the host engine beside the 72 MiB mark: the Han closures
        // fit one by one until the resident IR would push the sum over the
        // budget — then the set is dropped and only the new closure stays.
        const han = [
            "acadsin-zho-Hani-Latn-2002",
            "hk-yue-Hani-Latn-1888",
            "lshk-yue-Hani-Latn-jyutping-1993",
            "var-zho-Hani-Latn-wd-1979",
            "sac-zho-Hans-Latn-1979",
        ];
        for (const code of han)
            await transliterate(assets, code, "阜康");
        const status = engineStatus();
        expect(status.hostEvictions).toBeGreaterThanOrEqual(2);
        expect(status.memoryBytes + status.hostResidentBytes).toBeLessThanOrEqual(MEMORY_BUDGET_BYTES);
        expect(status.hostResident).toContain(han.at(-1));
        expect(status.hostResident).not.toContain(han[0]);
    }, 180_000);
    it("serves a resident system without eviction (the warm path)", async () => {
        const heavy = admitted().reverse()[0];
        await transliterate(assets, heavy.code, "한국");
        const before = engineStatus();
        expect(before.loadedMaps).toContain(heavy.code);
        expect(before.memoryBytes + heavy.linearBytes * HEADROOM).toBeGreaterThan(MEMORY_BUDGET_BYTES);
        for (let i = 0; i < 5; i++) {
            expect(await transliterate(assets, heavy.code, "한국")).toBe(await transliterate(assets, heavy.code, "한국"));
        }
        expect(engineStatus().evictions).toBe(before.evictions);
        expect(engineStatus().loadedMaps).toContain(heavy.code);
    }, 180_000);
    it("evicts the live wasm set once the arena is full and keeps the mark under the budget", async () => {
        const heavy = admitted().reverse().slice(0, 3);
        expect(heavy[0].linearBytes * 2).toBeGreaterThan(MEMORY_BUDGET_BYTES);
        for (const row of heavy) {
            expect(typeof (await transliterate(assets, row.code, "한국"))).toBe("string");
        }
        const status = engineStatus();
        expect(status.evictions).toBeGreaterThanOrEqual(2);
        expect(status.memoryBytes).toBeLessThanOrEqual(MEMORY_BUDGET_BYTES);
        expect(status.memoryBytes).toBeGreaterThanOrEqual(heavy[0].linearBytes * 0.9);
        const last = wasmFootprint(heavy.at(-1).code);
        expect(status.loadedMaps.length).toBeLessThanOrEqual(last?.maps ?? 0);
        expect(status.loadedMaps).toContain(heavy.at(-1).code);
    }, 180_000);
    it("serialises the wasm lifecycle: concurrent requests never meet a disposed engine", async () => {
        const mix = [...admitted().reverse().slice(0, 3), ...admitted().slice(0, 5)];
        const outputs = await Promise.all(mix.map((row) => transliterate(assets, row.code, "ab 한국 ქართული")));
        for (const output of outputs)
            expect(typeof output).toBe("string");
        expect(engineStatus().evictions).toBeGreaterThan(0);
        expect(engineStatus().memoryBytes).toBeLessThanOrEqual(MEMORY_BUDGET_BYTES);
    }, 180_000);
    it("covers every bundled system with a measurement on both engines", () => {
        const missing = bundledSystemCodes().filter((code) => {
            const footprint = wasmFootprint(code);
            return footprint === undefined || (footprint.linearBytes === undefined && !footprint.error);
        });
        expect(missing).toEqual([]);
        expect(detectableSystemCodes().length).toBe(480);
    });
});
