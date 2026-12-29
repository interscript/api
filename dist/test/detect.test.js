import { afterEach, describe, expect, it } from "vitest";
import { detect, engineStatus, setEngineKind } from "../src/engine.js";
import { FAMILIES, SCRIPT_RANGES, detectInputScript } from "../src/scripts.js";
import { mapScripts } from "../maps/scripts.js";
import { assetsDouble } from "./support/assets.js";
const assets = assetsDouble();
afterEach(() => setEngineKind(undefined));
describe("detectInputScript", () => {
    it("detects the majority script of the input", () => {
        expect(detectInputScript("ქართული")).toBe("Geor");
        expect(detectInputScript("한국")).toBe("Hang");
        expect(detectInputScript("Привет")).toBe("Cyrl");
        expect(detectInputScript(" தமிழ் ")).toBe("Taml");
    });
    it("detects the scripts the v3.3.2 corpus adds", () => {
        expect(detectInputScript("ខ្មែរ")).toBe("Khmr");
        expect(detectInputScript("ລາວ")).toBe("Laoo");
        expect(detectInputScript("မြန်မာ")).toBe("Mymr");
        expect(detectInputScript("བོད་")).toBe("Tibt");
        expect(detectInputScript("ܣܘܪܝܝܐ")).toBe("Syrc");
        expect(detectInputScript("ꦗꦮ")).toBe("Java");
        expect(detectInputScript("ᏣᎳᎩ")).toBe("Cher");
        expect(detectInputScript("ᐃᓄᒃ")).toBe("Cans");
        expect(detectInputScript("ᬩᬮᬶ")).toBe("Bali");
        expect(detectInputScript("ⵜⴰⵎⴰⵣⵉⵖⵜ")).toBe("Tfng");
        expect(detectInputScript("ⲧⲙⲛⲧⲣⲙⲛⲕⲏⲙⲉ")).toBe("Copt");
        expect(detectInputScript("𐐷")).toBe("Dsrt");
        expect(detectInputScript("ꕙꔤ")).toBe("Vaii");
        expect(detectInputScript("ⴀⴁⴂ")).toBe("Geok");
    });
    it("prefers the non-Latin script in mixed input", () => {
        expect(detectInputScript("한국a")).toBe("Hang");
        expect(detectInputScript("київ word")).toBe("Cyrl");
    });
    it("falls back to Latin for pure ASCII", () => {
        expect(detectInputScript("hello world")).toBe("Latn");
    });
    it("returns null when no script characters are present", () => {
        expect(detectInputScript("123 !?")).toBeNull();
        expect(detectInputScript("")).toBeNull();
    });
});
describe("corpus script coverage", () => {
    it("every declared source script is reachable from a detected script", () => {
        const declared = new Set(Object.values(mapScripts).filter((s) => !!s));
        const reachable = new Set(Object.values(FAMILIES).flat());
        expect([...declared].filter((s) => !reachable.has(s))).toEqual([]);
    });
    it("every family's detected script carries a range", () => {
        const ranged = new Set(SCRIPT_RANGES.map(([name]) => name));
        expect(Object.keys(FAMILIES).filter((d) => !ranged.has(d))).toEqual([]);
    });
});
describe("detect prefilter", () => {
    it("only loads maps whose source script matches the input", async () => {
        assets.fetched.length = 0;
        const results = await detect(assets, "ქართული", "kʻartʻuli");
        // 9 Georgian-source systems, not the full corpus walk. The wasm
        // engine reads one ISC source per system (no dependencies here).
        expect(assets.fetched.length).toBeLessThanOrEqual(12);
        expect(assets.fetched.every((path) => path.startsWith("/isc/"))).toBe(true);
        expect(results[0]).toMatchObject({ mapName: "alalc-kat-Geor-Latn-1997", distance: 0 });
    });
    // Every Hangul-source system is admitted but each is a 50-72 MiB
    // closure (docs/WASM-ENGINE.md): a Korean detect walks 11 cold loads.
    it("matches Korean-family sources for Hangul input", { timeout: 180_000 }, async () => {
        const results = await detect(assets, "한국", "Hanguk");
        expect(results[0].distance).toBe(0);
        expect(results.map((r) => r.mapName)).toContain("var-kor-Hang-Latn-mr-1939");
    });
    // The four Han-source systems are over budget on the wasm engine; the
    // detect walk takes the host fallback for them (their IR is fetched,
    // never the ISC source) and they rank exactly as before.
    it("ranks the over-budget Han-source systems through the host fallback", { timeout: 180_000 }, async () => {
        assets.fetched.length = 0;
        const results = await detect(assets, "阜康", "Fukang");
        expect(results[0]).toMatchObject({ mapName: "acadsin-zho-Hani-Latn-2002" });
        for (const fallback of [
            "acadsin-zho-Hani-Latn-2002",
            "hk-yue-Hani-Latn-1888",
            "lshk-yue-Hani-Latn-jyutping-1993",
            "var-zho-Hani-Latn-wd-1979",
        ]) {
            expect(engineStatus().fallbacks.get(fallback)).toBe("memory-budget");
            // Refused on the wasm side before anything was fetched or parsed.
            expect(assets.fetched).not.toContain(`/isc/${fallback}.isc`);
            expect(assets.fetched).toContain(`/${fallback}.json`);
        }
        // The Japanese systems accept Han input and are served on wasm.
        expect(results.map((r) => r.mapName)).toContain("mext-jpn-Hrkt-Latn-1954");
    });
    it("ranks Han-source systems for Han input on the host engine alone", { timeout: 180_000 }, async () => {
        setEngineKind("host");
        const results = await detect(assets, "阜康", "Fukang");
        expect(results[0]).toMatchObject({ mapName: "acadsin-zho-Hani-Latn-2002" });
    });
    it("returns an empty ranking for script-less input", async () => {
        assets.fetched.length = 0;
        const results = await detect(assets, "123 !?", "x");
        expect(results).toEqual([]);
        expect(assets.fetched).toEqual([]);
    });
});
