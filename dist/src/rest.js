/**
 * REST v1 — the OpenAPI-first interface to Interscript.
 *
 *   GET  /openapi.json        the OpenAPI 3.1 document
 *   GET  /                    service index (JSON)
 *   GET  /v1/info             version + capability summary
 *   GET  /v1/maps             every bundled transliteration system code
 *   GET  /v1/maps/:code       one system's compiled map (JSON IR)
 *   POST /v1/transliterate    {system, input} -> {output}
 *   POST /v1/detect           {input, output} -> systems whose source
 *                             script matches the input, ranked
 *   GET  /v1/models           the neural model index (IMF v1)
 *   GET  /v1/models/:id       one model's full entry
 *   POST /v1/infer            {model, input} -> {output} (Modal proxy)
 *
 * GraphQL remains at POST /graphql (and any other path, for
 * compatibility with the Ruby API's {proxy+} behavior).
 */
import { Hono } from "hono";
import { API_VERSION, detectResolver, setAssets, transliterateResolver } from "./resolvers.js";
import { EngineMemoryBudgetError, InputTooLongError, MapNotFoundError } from "./errors.js";
import { INFER_TIMEOUT_MS, LIMITS } from "./limits.js";
import { bundledSystemCodes, engineHeaders, engineReport } from "./engine.js";
import { getModel, listModels, MODELS_INDEX_VERSION } from "./models.js";
import { isEdgeIneligible, MlError, runModel } from "./ml.js";
import { OPENAPI } from "./openapi.js";
import { docsPage } from "./docs.js";
function errorResponse(status, code, message) {
    return Response.json({ error: { code, message } }, { status });
}
// Bindings come from the generated Env (worker-configuration.d.ts +
// src/env.d.ts declaration merge).
export const rest = new Hono();
const wantsHtml = (accept) => (accept ?? "").toLowerCase().includes("text/html");
rest.get("/docs", (c) => c.html(docsPage("/openapi.json")));
rest.get("/", (c) => wantsHtml(c.req.header("accept"))
    ? c.html(docsPage("/openapi.json"))
    : c.json({
        name: "Interscript API",
        version: "v1",
        openapi: "/openapi.json",
        endpoints: [
            "GET /v1/info",
            "GET /v1/maps",
            "GET /v1/maps/{code}",
            "POST /v1/transliterate",
            "POST /v1/detect",
            "GET /v1/models",
            "GET /v1/models/{id}",
            "POST /v1/infer",
            "POST /graphql",
        ],
    }));
rest.get("/openapi.json", (c) => c.json(OPENAPI));
rest.get("/v1/info", (c) => {
    const report = engineReport();
    return c.json({
        api_version: "1.0.0",
        engine_version: API_VERSION,
        engine: report.engine,
        // Which systems run on the host engine rather than the wasm engine
        // under the committed memory budget, and which this isolate has
        // actually served there (docs/WASM-ENGINE.md).
        host_fallback: report.hostFallback,
        host_fallback_observed: report.observed,
        memory: report.memory,
        maps: bundledSystemCodes().length,
        models: listModels().length,
        models_index_version: MODELS_INDEX_VERSION,
        limits: LIMITS,
    });
});
rest.get("/v1/maps", (c) => c.json({ count: bundledSystemCodes().length, maps: bundledSystemCodes() }));
rest.get("/v1/maps/:code", async (c) => {
    const assets = c.env?.ASSETS;
    if (!assets)
        return errorResponse(503, "assets_missing", "ASSETS binding not configured");
    const code = c.req.param("code");
    if (!bundledSystemCodes().includes(code)) {
        return errorResponse(404, "map_not_found", `Couldn't locate ${code}`);
    }
    // The assets directory IS the maps directory (no /maps/ prefix) and
    // requires absolute URLs.
    const response = await assets.fetch(`https://assets.internal/${code}.json`);
    if (!response.ok) {
        return errorResponse(404, "map_not_found", `Couldn't locate ${code}`);
    }
    return new Response(response.body, {
        headers: { "content-type": "application/json; charset=utf-8" },
    });
});
rest.post("/v1/transliterate", async (c) => {
    const assets = c.env?.ASSETS;
    if (!assets)
        return errorResponse(503, "assets_missing", "ASSETS binding not configured");
    setAssets(assets);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
        return errorResponse(400, "bad_request", "body must be JSON {system, input}");
    }
    const { system, input } = body;
    if (typeof system !== "string" || typeof input !== "string") {
        return errorResponse(400, "bad_request", "system and input must be strings");
    }
    const trace = {};
    try {
        const output = await transliterateResolver(system, input, trace);
        // x-interscript-engine: wasm | host (+ the reason for host).
        return c.json({ system, input, output }, 200, engineHeaders(trace));
    }
    catch (e) {
        if (e instanceof InputTooLongError) {
            return errorResponse(413, "input_too_long", e.message);
        }
        if (e instanceof MapNotFoundError) {
            return errorResponse(404, "map_not_found", e.message);
        }
        if (e instanceof EngineMemoryBudgetError) {
            // Neither engine can hold the system in this isolate
            // (docs/WASM-ENGINE.md): deterministic, a retry changes nothing.
            return errorResponse(500, "engine_memory_budget", e.message);
        }
        return errorResponse(500, "engine_error", String(e));
    }
});
rest.post("/v1/detect", async (c) => {
    const assets = c.env?.ASSETS;
    if (!assets)
        return errorResponse(503, "assets_missing", "ASSETS binding not configured");
    setAssets(assets);
    const body = await c.req.json().catch(() => null);
    const { input, output } = (body ?? {});
    if (typeof input !== "string" || typeof output !== "string") {
        return errorResponse(400, "bad_request", "input and output must be strings");
    }
    const results = await detectResolver(input, output);
    return c.json({ count: results.length, results });
});
const RELEASE_BASE = "https://github.com/interscript/interscript-ml/releases/download";
/**
 * CORS-enabled streaming proxy for release assets (TODO.client-work 13):
 * browsers cannot fetch GH Releases directly — the github.com redirect
 * hop carries no Access-Control-Allow-Origin. Releases stay the origin
 * of truth; this is the edge front door on the API's own domain.
 */
rest.get("/v1/assets/*", async (c) => {
    const path = c.req.path.replace(/^\/v1\/assets\//, "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._.-]*$/.test(path)) {
        return errorResponse(400, "bad_request", "path must be {tag}/{file}");
    }
    const upstream = await fetch(`${RELEASE_BASE}/${path}`).catch(() => null);
    if (!upstream || !upstream.ok) {
        return errorResponse(404, "asset_not_found", `Couldn't locate ${path}`);
    }
    const headers = new Headers();
    headers.set("access-control-allow-origin", "*");
    headers.set("content-type", upstream.headers.get("content-type") ?? "application/octet-stream");
    const length = upstream.headers.get("content-length");
    if (length)
        headers.set("content-length", length);
    return new Response(upstream.body, { status: upstream.status, headers });
});
rest.get("/v1/models", (c) => c.json({ count: listModels().length, models: listModels() }));
rest.get("/v1/models/:id", (c) => {
    const model = getModel(c.req.param("id"));
    if (!model)
        return errorResponse(404, "model_not_found", `Couldn't locate ${c.req.param("id")}`);
    return c.json(model);
});
rest.post("/v1/infer/batch", async (c) => {
    // TODO.client-work 10: N inputs per request against one model;
    // per-item isolation — one bad input cannot fail the batch.
    const body = await c.req.json().catch(() => null);
    const { model, inputs } = (body ?? {});
    if (typeof model !== "string" || !Array.isArray(inputs) || inputs.length === 0) {
        return errorResponse(400, "bad_request", "body must be JSON {model, inputs: string[]}");
    }
    if (inputs.length > 50) {
        return errorResponse(400, "bad_request", "batch limited to 50 inputs");
    }
    if (inputs.some((i) => typeof i !== "string")) {
        return errorResponse(400, "bad_request", "inputs must all be strings");
    }
    if (!getModel(model)) {
        return errorResponse(404, "model_not_found", `Couldn't locate ${model}`);
    }
    // Hono types c.env as always present, but outside a Workers runtime
    // (direct rest.request calls, tests) there is no env at all.
    const { ML_ENDPOINT, ML_TOKEN } = (c.env ?? {});
    if (!ML_ENDPOINT || !ML_TOKEN) {
        return errorResponse(503, "inference_unconfigured", "ML_ENDPOINT/ML_TOKEN are not set");
    }
    const results = await Promise.all(inputs.map(async (input) => {
        try {
            const upstream = await fetch(`${ML_ENDPOINT}/infer`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": ML_TOKEN },
                body: JSON.stringify({ model, input }),
                signal: AbortSignal.timeout(INFER_TIMEOUT_MS),
            }).catch(() => null);
            if (!upstream || !upstream.ok) {
                return { input, output: null, error: "inference_upstream" };
            }
            const r = (await upstream.json().catch(() => null));
            if (!r || typeof r.output !== "string") {
                return { input, output: null, error: "inference_upstream" };
            }
            return { input, output: r.output, error: null };
        }
        catch {
            return { input, output: null, error: "inference_upstream" };
        }
    }));
    return c.json({ model, count: results.length, results });
});
rest.post("/v1/infer", async (c) => {
    const body = await c.req.json().catch(() => null);
    const { model, input } = (body ?? {});
    if (typeof model !== "string" || typeof input !== "string") {
        return errorResponse(400, "bad_request", "body must be JSON {model, input}");
    }
    if (!getModel(model)) {
        return errorResponse(404, "model_not_found", `Couldn't locate ${model}`);
    }
    // Edge-first (WO15): plane artifacts inside the worker memory budget
    // execute IN-WORKER; anything else falls through to the proxy.
    const preserve = body.preserve_diacritics;
    try {
        const req = {
            id: model,
            text: input,
        };
        if (preserve !== undefined)
            req.preserveDiacritics = preserve;
        const output = await runModel(req);
        return c.json({ model, input, output, executed: "in-worker" });
    }
    catch (err) {
        if (!isEdgeIneligible(err)) {
            if (err instanceof MlError && err.status === 404) {
                return errorResponse(404, "model_not_found", `Couldn't locate ${model}`);
            }
            if (err instanceof MlError && err.status === 502) {
                return errorResponse(502, err.code, err.message);
            }
            throw err;
        }
    }
    // As in /v1/infer/batch: env may be absent outside a Workers runtime.
    const { ML_ENDPOINT, ML_TOKEN } = (c.env ?? {});
    if (!ML_ENDPOINT || !ML_TOKEN) {
        return errorResponse(503, "inference_unconfigured", "ML_ENDPOINT/ML_TOKEN are not set on this deployment");
    }
    const upstream = await fetch(`${ML_ENDPOINT}/infer`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": ML_TOKEN },
        body: JSON.stringify({ model, input }),
        signal: AbortSignal.timeout(INFER_TIMEOUT_MS),
    }).catch(() => null);
    if (!upstream || !upstream.ok) {
        const detail = upstream ? await upstream.text().catch(() => "") : "upstream unreachable";
        if (upstream && upstream.status >= 400 && upstream.status < 500) {
            // upstream rejected the request itself (unknown model, task not
            // served, oversized input) — pass the status + detail through
            return errorResponse(upstream.status, "inference_rejected", detail.slice(0, 500));
        }
        return errorResponse(502, "inference_upstream", detail.slice(0, 500));
    }
    const result = (await upstream.json());
    return c.json({
        model,
        task: result["task"],
        input,
        output: result["output"],
    });
});
