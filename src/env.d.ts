/**
 * Bindings that `wrangler types` cannot see, declared into the
 * generated Env (worker-configuration.d.ts) via declaration merging —
 * the documented pattern for secrets and deployment-supplied vars.
 *
 * The ML pair is optional: a deployment without it serves the
 * transliteration surface only, and the ml surface answers with a
 * named "ML inference unavailable" error.
 *
 *   ML_ENDPOINT — the inference service endpoint (POST {model, input}
 *     -> {output}, x-api-key auth). Set as a var or secret in the
 *     deployment's own config (this repo's canonical wrangler.jsonc
 *     deliberately carries no placeholder: a `vars` entry would pin
 *     the type to that literal for every deployment).
 *   ML_TOKEN — the x-api-key credential; set with
 *     `npx wrangler secret put ML_TOKEN`.
 *
 *   INTERSCRIPT_ENGINE — "wasm" (default) or "host". The wasm engine
 *     (the interscript-rs core) runs first; a system it cannot hold
 *     within the isolate's memory budget, or whose maps fail to load
 *     there, runs on the host engine for that request (recorded in the
 *     x-interscript-engine* headers and GET /v1/info;
 *     docs/WASM-ENGINE.md). "host" selects the host interpreter alone
 *     for every request. Unset means "wasm".
 */
interface Env {
  ML_ENDPOINT?: string
  ML_TOKEN?: string
  INTERSCRIPT_ENGINE?: "wasm" | "host"
}
