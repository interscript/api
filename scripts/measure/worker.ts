/**
 * Measurement harness ONLY (scripts/measure-workerd.mjs runs it under
 * `wrangler dev` with scripts/measure/wrangler.jsonc): the real app,
 * plus a probe route the driver reads the engine's memory state from.
 * Never deployed — the production entry is src/index.ts.
 */
import app from "../../src/server.js"
import { engineReport } from "../../src/engine.js"

export default {
  async fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/__engine") {
      return Response.json(engineReport())
    }
    // Handler wall time, measured inside workerd: the transliteration
    // path is CPU-bound (the asset fetch is the only wait), so this is
    // the local stand-in for CPU time per request.
    const t0 = performance.now()
    const response = await app.fetch(request, env, ctx)
    const ms = performance.now() - t0
    const headers = new Headers(response.headers)
    headers.set("x-handler-ms", ms.toFixed(2))
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  },
}
