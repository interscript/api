# interscript/api

**Interscript API software** — the GraphQL transliteration API as
deployable software for Cloudflare Workers (or any Workers-compatible
runtime).

This repository is the **software only**. Deployment configurations
(routes, domains, secrets, CI) live in separate deployment repositories —
interscript's own is [`interscript/api.interscript.org`](https://github.com/interscript/api.interscript.org).
Any organization can deploy this package privately on their own domain.

## What it serves

Field-for-field identical to the long-running Ruby API:

| field                                | behavior                        |
| ------------------------------------ | ------------------------------- |
| `info`                               | version + engine JSON           |
| `systemCodes`                        | all 481 bundled transliteration systems |
| `transliterate(systemCode!, input!)` | transliterate (1MB input cap)   |
| `detect(input!, output!)`            | ranked `[{mapName, distance}]`  |

Error strings match byte-for-byte (`Couldn't locate <code>`). All 481
systems are served: 470 run on the wasm engine and 11 on the host
interpreter as a per-request fallback (every response says which served
it in `x-interscript-engine`; `GET /v1/info` lists the set).
`INTERSCRIPT_ENGINE=host` serves everything through the interpreter
([docs/WASM-ENGINE.md](docs/WASM-ENGINE.md)).

## Architecture

- **Engine**: the wasm engine — the
  [`interscript-rs`](https://github.com/interscript/interscript-rs) core
  behind `@interscript/engine-wasm`, through
  [`interscript-ts`](https://github.com/interscript/interscript-ts)'s
  engine contract — no regex compilation. The host interpreter over JSON
  IR is the per-request fallback for the systems the wasm engine cannot
  hold, and selectable alone per deployment (`INTERSCRIPT_ENGINE=host`).
  A measured memory gate keeps both resident sets — the wasm arena and
  the host engine's IR — under one budget inside Workers' 128 MB isolate
  cap: per-closure footprints are committed with the assets, a closure
  that does not fit falls back to the host engine, and nothing is
  ever OOM'd for a map the host engine serves.
- **Maps**: the full corpus (481 systems + 8 dependency libraries from
  interscript-maps, at one pinned release) is a deploy-time asset in two
  forms — JSON IR (`maps/<code>.json`, served by `GET /v1/maps/:code`
  and run by the host engine) and ISC source (`maps/isc/<code>.isc`,
  run by the wasm engine) — not part of this npm package. Deployment
  repos fetch a pinned map artifact from `interscript/maps`, verify it,
  and expose it through the Workers Assets binding. Immutable per
  release, edge-cached, zero runtime third-party fetches.
- **Server**: Hono + GraphQL Yoga.

## Deploy your own

```bash
npm install @interscript/api-worker
# Then fetch/extract a pinned interscript/maps artifact into ./maps:
# the JSON IR at the root, the ISC sources under ./maps/isc — from the
# SAME release. Do not copy maps from this npm package; it is code-only.
```

Minimal `wrangler.jsonc` (the `rules` entry is required: workerd only
instantiates pre-compiled wasm):

```jsonc
{
  "name": "my-interscript-api",
  "main": "src/index.ts",
  "compatibility_date": "2026-08-01",
  "assets": {
    "directory": "./maps",
    "binding": "ASSETS",
  },
  "rules": [{ "type": "CompiledWasm", "globs": ["**/*.wasm"], "fallthrough": true }],
  "routes": [{ "pattern": "api.example.org/*" }],
}
```

A canonical `wrangler.jsonc` ships in this repository (no routes, no
secrets) — start from it, add your route, then `wrangler deploy`. It
includes an `alias` entry that redirects the engine's optional
`onnxruntime-node` probe to a stub (`stubs/onnxruntime-node.js`) so the
Worker bundle never traverses the native binary; if your own config
hits a "No loader is configured for \".node\" files" error, add the same
alias. If you edit the config, regenerate the ambient runtime types
with `npm run gen:types` (writes `worker-configuration.d.ts`).
Deployment-supplied bindings that `wrangler types` cannot see — the
`ML_ENDPOINT` var, the `ML_TOKEN` secret and the optional
`INTERSCRIPT_ENGINE` var (`"host"` selects the host interpreter for
every request; unset or `"wasm"` is the wasm engine first with the host
fallback) — are typed in `src/env.d.ts` (declaration merging
into the generated `Env`); point `ML_ENDPOINT` at your inference service
and set the token as a secret. The maps release ships both artifacts —
`interscript-maps-ir-<tag>.tar.gz` and `interscript-maps-isc-<tag>.tar.gz`
with sha256 sidecars: lay the JSON IR at the assets root and the ISC
sources under `isc/` (see docs/WASM-ENGINE.md §6). See the
[deployment repo](https://github.com/interscript/api.interscript.org)
for a complete, working example (it pins this package and fetches a
release map artifact — the deploy commands there stay owner-run).

## Development

```bash
npm install
npm run build          # tsc + esbuild bundle
npm test               # vitest (incl. the production parity gate)
npm run typecheck
npm run lint
npm run gen:types      # regenerate worker-configuration.d.ts after wrangler.jsonc edits
npm run measure        # workerd budgets under wrangler dev (docs/WASM-ENGINE.md)
```

Regenerating the map corpus (at the pinned maps release — both forms come
from the same release artifacts, fetched with sha256 verification):

```bash
# From the release artifacts (the preferred path — no checkouts):
node scripts/build-maps.mjs --artifact <extracted interscript-maps-ir-<tag>.tar.gz>
node scripts/gen-isc.mjs --artifacts <extracted interscript-maps-isc-<tag>.tar.gz> <tag> <commit>
# Or from checkouts (the same TS converter that builds the release artifact):
node scripts/build-maps.mjs /path/to/interscript/maps /path/to/interscript-ts
npm run gen:isc -- /path/to/interscript/maps v3.3.5   # ISC sources + footprint table
```

For production deploys, prefer a pinned release artifact from
`interscript/maps` over local regeneration; verify the artifact checksum
before `wrangler deploy`.

## Parity

`test/fixtures/parity.json` holds queries recorded from the production
Ruby API; CI replays them against this implementation on both engines.
Zero-diff is the release gate. A second gate runs every embedded map
test (27,781 rows, 470 systems) through both engines and requires
byte-equal output.

The runtime dependency is temporarily pinned to vendored tarballs of
`interscript` 6.0.0 and `@interscript/engine-wasm` 0.4.2 at
`interscript-ts@39a5e38` (`vendor/PROVENANCE.md` has the provenance and
the two-line swap to published ranges).

## REST v1 (OpenAPI)

REST endpoints serve alongside GraphQL (which remains at `POST /graphql`):

- `GET /openapi.json` — the OpenAPI 3.1 document
- `GET /v1/info` — version + capability summary
- `GET /v1/maps` / `GET /v1/maps/{code}` — bundled transliteration systems
- `POST /v1/transliterate` — `{system, input}` → `{output}`
- `POST /v1/detect` — `{input, output}` → ranked systems
- `GET /v1/models` / `GET /v1/models/{id}` — the neural model index (IMF v1, generated from interscript-ml's models.yaml via `npm run gen:models`)
- `POST /v1/infer` — `{model, input}` → `{output}`; proxies to the
  inference service configured with `ML_ENDPOINT` + `ML_TOKEN` env vars
  (Interscript runs `src/api/inference.py` on Modal: the same
  parity-verified ONNX decode that gates every release)
