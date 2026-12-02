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
 *     (the interscript-rs core) serves the systems whose measured
 *     footprint fits the isolate's memory budget and refuses the rest
 *     (docs/WASM-ENGINE.md); "host" selects the TypeScript interpreter
 *     over the JSON-IR assets instead, which serves every system at a
 *     higher CPU cost per request. Unset means "wasm".
 */
interface Env {
  ML_ENDPOINT?: string
  ML_TOKEN?: string
  INTERSCRIPT_ENGINE?: "wasm" | "host"
}
