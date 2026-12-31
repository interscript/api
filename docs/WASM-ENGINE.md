# The wasm engine under workerd: wiring, memory envelope, budgets

The worker runs the **wasm engine** — the interscript-rs core behind
`@interscript/engine-wasm`, through the `interscript` package's engine
contract (`configure({ engine: wasmEngine(...) })`) — first, with the
**host engine** (the TypeScript interpreter over JSON IR) as a
per-request fallback. `INTERSCRIPT_ENGINE=host` selects the host engine
alone. This page records how the engine is wired, why the memory policy
is what it is, the measured workerd budgets, and how to reproduce every
number.

Tracking: interscript/interscript-api#40. Upstream context:
interscript-ts#167 (dual-engine adapter), interscript-ts#168 (host
regex executor removal, which names this flip as a precondition).

## 1. Wiring

One strategy object serves both engines through the existing
map-strategies surface (`src/engine.ts`):

| channel            | serves     | asset                       | consumed by      |
| ------------------ | ---------- | --------------------------- | ---------------- |
| the strategy call  | JSON IR    | `maps/<code>.json`          | host engine      |
| `.source` property | ISC source | `maps/isc/<code>.isc`       | wasm engine      |

The wasm engine reads only the `.source` channel (`sourceOf`), walks the
map's dependency closure with the core's own `mapDependencies`, and
hands the closure to `loadBundle`, which builds it dependency-first.
Loading is **lazy and per closure**: nothing is parsed until a system is
addressed, and only the not-yet-resident part of its closure loads. The
JSON-IR assets stay: `GET /v1/maps/:code` serves them and the host
engine executes them.

The binary reaches the runtime **pre-compiled**. workerd disallows all
runtime wasm code generation (`WebAssembly.Module` / `WebAssembly.compile`
both fail with "Wasm code generation disallowed by embedder"; the
platform instantiates pre-compiled modules only), so `src/wasm-module.ts`
imports `@interscript/engine-wasm/engine_bg.wasm` as a module and the
`CompiledWasm` rule in `wrangler.jsonc` makes wrangler hand it over as a
`WebAssembly.Module`. `initSync({ module })` instantiates it: under 1 ms
and 1.7 MiB, once per isolate, at first use.

### The fallback: every system is served

When the wasm engine cannot take a system, that request runs on the host
engine instead. There is no wasm-only production mode that answers an
error for a map the host engine serves.

| trigger on the wasm engine                                     | reason recorded  |
| -------------------------------------------------------------- | ---------------- |
| the memory gate refuses the closure before anything is parsed   | `memory-budget`  |
| the maps fail to load or run (a parse error, an unsupported construct, a missing asset, a runtime failure) | `load-error`    |
| `INTERSCRIPT_ENGINE=host`                                      | `configuration` |

The fallback is **per system and deterministic** (the committed footprint
table decides it before any request) and **recorded**:

- every response that reached an engine carries `x-interscript-engine:
  wasm|host`, and for the host engine `x-interscript-engine-reason` with
  the reason above — GraphQL and REST alike;
- `GET /v1/info` lists the deterministic fallback set (`host_fallback`,
  count + systems) and what the isolate has actually served on the host
  engine (`host_fallback_observed`), plus the live memory state;
- one `console.warn` line per system per isolate marks the first
  fallback; a system in `host_fallback_observed` but not in
  `host_fallback` is a deployment problem (a missing or corrupt ISC
  asset) — the signal to look for.

Only when **both** engines fail does the request fail, with the host
engine's real error (REST `404 map_not_found` for a map neither engine
can locate, `500 engine_memory_budget` when neither can hold it,
`500 engine_error` otherwise).

**481 of 481 systems are served: 470 on wasm, 11 on the host fallback**
(maps v3.3.5, `interscript/engine-wasm` 0.4.2, budget §2):

| system | wasm closure | why not wasm | host IR |
| --- | ---: | --- | ---: |
| `bgn-kor-Kore-Latn-1943` | 282.0 MiB | over budget | 16.9 MiB |
| `var-kor-Kore-Hang-2013` | 229.8 MiB | over budget | 14.0 MiB |
| `bgnpcgn-kor-Kore-Latn-rok-2011` | 223.6 MiB | over budget | 16.8 MiB |
| `var-kor-Kore-Latn-mr-1939` | 223.4 MiB | over budget | 16.9 MiB |
| `lshk-yue-Hani-Latn-jyutping-1993` | 145.0 MiB | over budget | 8.7 MiB |
| `var-zho-Hani-Latn-wd-1979` | 127.8 MiB | over budget | 7.9 MiB |
| `hk-yue-Hani-Latn-1888` | 123.7 MiB | over budget | 8.0 MiB |
| `acadsin-zho-Hani-Latn-2002` | 122.8 MiB | over budget | 7.9 MiB |
| `alalc-cjm-Cham-Latn-2015` | 104.1 MiB | over budget | 4.4 MiB |
| `sac-zho-Hans-Latn-1979` | 99.9 MiB | over budget | 5.5 MiB |
| `var-ara-Arab-Arab-rababa` | — | load error: an ML funcall (the API routes it to the ML surface before the engine) | 0.0 MiB |

"host IR" is the system's IR dependency closure as the host engine keeps
it resident (§2). The Korean romanization closures share the
`var-kor-Kore-Hang-2013` library. `odni-prs-Arab-Latn-2004` — the stray
character in the 2.5.2 source — remains fixed and loads on the wasm
engine; the fallback set is unchanged in membership since v3.3.2, with
`bgn-kor-Kore-Latn-1943`'s wasm closure rising from 223.4 to 282.0 MiB
at v3.3.5.

### Bundle granularity: per-closure assets, not a bundle

A single pre-packed `iscrs bundle` of the corpus was rejected on the
numbers: the whole corpus needs ~380 MiB of linear memory (the ts
package's measurement), and the heaviest closures exceed the 128 MiB
isolate cap on their own. So the granularity is **one ISC source per map
as a static asset** (489 files, 11.2 MiB, the deployed set's closure at the
pinned maps release) and the engine assembles each closure's bundle at
load time. No closure is ever held that was not asked for.

The footprint table (`maps/isc/manifest.json`, generated by
`scripts/gen-isc.mjs`: release tag + commit, per-file sha256, every
system's measured footprint on both engines) is inlined into the bundle
at build time — the gate admits against it.

## 2. The memory envelope

Two resident sets share one isolate, and Workers cap the isolate at
**128 MB including the JavaScript heap and WebAssembly allocations**
(Cloudflare docs, "Limits", 2026-11-25):

- the **wasm arena**: linear memory never shrinks. It grows to the
  high-water mark of everything the isolate ever parsed; the core's
  per-map state lives in it until the Rust `Engine` is dropped (and even
  then the mark stays — only the pages become reusable).
- the **host engine's IR**: each loaded map's normalised JSON IR stays on
  the JavaScript heap (the worker's cache and the engine's loader cache
  share the objects), ~2.5–3× the JSON file's size, until the runtime is
  re-configured (the loader cache is private; re-configuring IS the
  eviction).

### Measured footprint per closure (both engines)

Fresh process per system, at maps v3.3.5 / engine 0.4.2
(`maps/isc/manifest.json`; 489 closures = 481 systems + 8 libraries):

| wasm closure footprint | systems |                                   |
| --------------------- | ------: | --------------------------------- |
| 2–5 MiB               |     166 |                                   |
| 5–10 MiB              |     283 |                                   |
| 10–40 MiB             |      16 |                                   |
| 40–60 MiB             |       9 | Korean Hangul→Latin family, small |
| 60–80 MiB             |       4 | the jamo family (72.0 MiB)        |
| 80–100 MiB            |       1 | `sac-zho-Hans-Latn-1979` 99.9     |
| ≥ 100 MiB             |       9 | up to 282.0 MiB                   |

`var-ara-Arab-Arab-rababa` has no wasm load (the ML funcall).

Median 5.1 MiB. The wasm footprint is ~150–250 B of arena per byte of the
largest source in the closure, plus the grammar (~2 MiB once) — mostly a
fixed base: 45 of the smallest closures coexist in one arena at 8.5 MiB.

The host side is the opposite shape: under 0.2 MiB for 447 of the 489
measured closures, 2.8–3.9 MiB for the admitted Korean Hangul closures
(the shared jamo library), and 4.4–16.9 MiB for exactly the systems wasm
cannot take (the table in §1) — the big Han, Korean and Cham tables.
Those eleven closures are 16 IR maps summing to ~59 MiB, all resident at
once.

### The gate (`src/engine.ts`)

- **Budget** `MEMORY_BUDGET_BYTES = 108 MiB` for BOTH resident sets
  together — the 128 MiB isolate cap less 20 MiB for the runtime, the
  request bodies (input cap 1 MB) and the engine's working memory. A
  constant, not a var: it encodes the platform cap.
- **Headroom** ×1.3 on a measured footprint. A closure reloaded into an
  arena with a fragmented history was measured up to +25 % over its
  fresh figure (one-off, after a long mixed sequence); a clean
  dispose → reload cycle reproduces the fresh figure within 5 %. The
  host figure is a V8 reading (reproducible to 0.01 MiB) with the
  normalised IR's compiled rule programs (~0.3 MiB) inside the headroom.
- **Admission (wasm, before anything is fetched or parsed):** a closure
  loads only if `footprint × 1.3` fits the budget next to the host
  engine's resident IR — ≤ 83 MiB on an empty isolate. Everything above
  falls back to the host engine. A bundled system without a footprint
  record is treated the same way (the gate admits nothing it has no
  number for); an unknown system code raises the engine's
  `MapNotFoundError` without a fallback.
- **Admission (host):** a root loads only if its IR closure
  (`hostBytes × 1.3`) fits next to the wasm mark and the resident IR.
- **Eviction — the cheaper set goes first.** A system already resident
  on the same engine costs nothing (the warm path). When a wasm closure
  overflows only because of the host IR, the host set is dropped (a fresh
  runtime; it reloads in tens of ms). When the new wasm closure cannot
  fit beside the live wasm set, the Rust engine is disposed and a fresh
  one configured before the load, so the new closure reuses its pages
  (the mark itself stays). The wasm mark can never be lowered: if a host
  closure does not fit beside it even after the host set is dropped,
  neither engine can hold the system in this isolate and the request
  fails with `engine_memory_budget` — unreachable at the committed table
  (the largest host closure, 16.9 MiB × 1.3, fits beside the heaviest
  admitted mark, 72 MiB, at 94 MiB).
- **Serialisation**: every wasm load+run takes one turn (a promise
  chain), so an eviction never disposes an engine another request is
  mid-load on; the host engine holds its own runtime for the duration of
  a call, so a host eviction never disturbs an in-flight request.

**Steady state with N distinct closures:** whatever N, `wasm mark +
host resident IR ≤ 108 MiB` holds inductively — the sum before each load
is within budget, and the load either fits beside both sets or evicts
first. In practice the mark is the heaviest admitted closure's footprint
(72 MiB after any jamo-family request, 4–10 MiB otherwise), and the host
set is whatever fitted beside it: one Korean romanization closure
(16.9 MiB) or several Han ones (~55 MiB after a Han detect with a small
mark). Nothing else bounds N, and nothing needs to: an evicted closure
reloads at its cold cost (§3).

## 3. workerd budgets (measured)

Reproduce with `npm run measure` (`scripts/measure-workerd.mjs`: the
real app under `wrangler dev` through a probe entry,
`scripts/measure/worker.ts`; every scenario a fresh isolate). Recorded
2026-12-03, `wrangler dev` (local workerd), Apple M-series laptop, maps
v2.5.2, engine 0.4.2 — re-measure at the deployed maps release after deploy (`npm run
measure`); the candidate counts move with the corpus and the `odni-prs`
load-error row was fixed upstream:

| scenario | system | cold handler ms | warm handler ms | wasm mark | host IR | note |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| boot (first request) | `alalc-kat-Geor-Latn-1997` | 68 | 0.00 | 4.1 MiB | 0 | `wrangler dev` spawn → first 200: 1.2 s (wrangler's own boot included) |
| cold load, small | `alalc-bul-Cyrl-Latn-1997` | 50 | 0.00 | 4.1 MiB | 0 | module init + grammar + one map |
| cold load, mid | `bgnpcgn-kor-Hang-Latn-rok-2011` (4 maps) | 778 | 0.00 | 49.6 MiB | 0 | |
| cold load, large | `bgnpcgn-kor-Hang-Latn-kn-1945` (3 maps) | 871 | 1.00 | 71.4 MiB | 0 | the heaviest admitted class |
| fallback, memory-budget | `sac-zho-Hans-Latn-1979` | 42 | 6.0 | 1.7 MiB (module only) | 5.5 MiB | `host/memory-budget`; nothing parsed on wasm |
| fallback, memory-budget | `acadsin-zho-Hani-Latn-2002` ("阜康" → "Fukang") | 49 | 9.0 | 1.7 MiB | 7.9 MiB | `host/memory-budget` |
| fallback, load-error | `odni-prs-Arab-Latn-2004` | 102 | 4.0 | 4.4 MiB | 0.0 MiB | `host/load-error`; the failed wasm parse is part of the cold cost |
| eviction + fallback | 72 MiB → another 72 MiB → `acadsin` on host | 838 → 782 → 48 | — | 72.0 MiB | 7.9 MiB | 1 wasm eviction; the mark stays; **sum 79.9 MiB** |
| detect, Georgian input | 8 candidates | 92 | — | 4.1 MiB | 0 | |
| detect, Han input | 17 candidates, 9 of them fallbacks | 1,040 | — | 28.7 MiB | 55.0 MiB | **sum 83.7 MiB**; top result `acadsin`, as recorded |
| detect, Hangul input | 15 candidates of 50–72 MiB | 7,952 | — | 59.9 MiB | 16.9 MiB | 10 wasm + 3 host evictions; the sum stayed ≤ 108 MiB |

Handler ms is wall time measured inside the isolate
(`performance.now()` around the app's fetch): the path is CPU-bound — the
only wait is the asset fetch, served locally by the ASSETS binding — so
it stands in for CPU time per request. Across runs on a loaded machine
the cold wasm loads varied up to 2× (≈ 800 → 1,553 ms); the ratios held.
The host IR column is the committed per-map measurement summed over the
resident maps (workerd exposes no heap reading; the figure is V8's from
the generator, reproducible to 0.01 MiB per map).

**The fallback's cost.** A host-served request pays the IR compile once
(42–49 ms cold for the Han maps) and then 4–9 ms warm per request — the
interpreter's per-request work — against microseconds on wasm. The host
engine is created lazily on the first fallback and reused; its resident
IR counts in the same budget, and it is the first set to go when a wasm
closure needs the room.

**What this measurement cannot see, and the owner reads from the
platform after deploy:**

- **CPU time per request** — `wrangler dev` does not report it. After a
  deploy: Workers Logs (invocation CPU/wall time), or
  `npx wrangler tail --format json` (`cpuTime`, `wallTime` per event).
  The Free plan allows 10 ms CPU per request: a cold wasm load (50 ms for
  the smallest closure) and a host-served request (4–9 ms warm, more
  cold) do not reliably fit it; the Paid plan's default 30 s covers every
  measured scenario including the Hangul detect.
- **The 128 MB cap as an OOM** — local workerd does not enforce it (a
  150 MiB closure loaded fine in a calibration harness). The gate is a
  design constraint derived from the documented cap, not an observed
  crash. The platform's behaviour on breach: in-flight requests
  complete, a new isolate is created, Error 1102 for subsequent ones.
- **Startup time** — the platform's `startup_time_ms` (limit: 1 s of
  global-scope CPU) comes from `wrangler deploy` / `wrangler versions
  upload`. The worker's global scope compiles nothing; the module
  instantiates at first use (under 1 ms), so startup should not move
  with this change — confirm it on the deploy output.

Platform limits (Cloudflare docs, "Limits", 2026-11-25): memory 128 MB
per isolate incl. wasm; CPU 10 ms/request (Free), 30 s default and up to
5 min (Paid); startup 1 s; worker size 64 MiB uncompressed (this bundle:
3.8 MB upload with 592 asset files; static assets allow 20,000 files of
25 MiB).

## 4. Dependency pin (temporary)

The flip needs two unpublished packages: `interscript` 6.0.0 at
`interscript-ts@39a5e383f67eaa4da374ea56cf50a7446a8782a8` (ts#167
merged) and `@interscript/engine-wasm` 0.4.2 vendored in it. They are
pinned as `file:` tarballs under `vendor/` (a `git:` install of the
commit is not installable: the package's npm `files` allowlist drops
`dist/` and there is no `prepare` script). `vendor/PROVENANCE.md`
records the commits, the sha256s, the reproduction, and the two-line
swap to published ranges once the owner publishes both packages:

    "interscript": "file:vendor/interscript-6.0.0.tgz"  ->  "^6.0.0"
    "@interscript/engine-wasm": "file:vendor/..."      ->  "^0.4.2"

then drop the `overrides` entry and delete `vendor/`. The worker's own
version is not bumped here.

## 5. Regenerating the ISC assets

Whenever `maps/` is rebuilt from a new maps release:

    npm run build-maps ...                         # JSON IR (existing)
    npm run gen:isc -- /path/to/interscript/maps v<release>   # ISC + footprint

Both scripts work from the release artifacts (3.x ships both; verify the
tarballs against their `.sha256` sidecars first — never a checkout, never
raw.githubusercontent.com):

    node scripts/build-maps.mjs --artifact <extracted interscript-maps-ir-<tag>.tar.gz>
    node scripts/gen-isc.mjs --artifacts <extracted interscript-maps-isc-<tag>.tar.gz> <tag> <commit>

`--artifact` verifies the IR artifact's own `SHA256SUMS` (manifest +
every `maps/*.json`) before laying anything down; `<commit>` is the tag's
commit (`git ls-remote https://github.com/interscript/maps
'refs/tags/<tag>^{}'`). The checkout forms remain: `build-maps.mjs
<maps-dir> <ts-dir>` rebuilds the IR with the same TS converter that
built the release artifact, and `gen-isc.mjs <maps-checkout> <tag>`
extracts the closure at the tag from git. `gen-isc.mjs` measures every
system's footprint on both engines in a fresh node process
(`--expose-gc`; the host figure is `normaliseMap` over
`Response.json()`, after a warm-up call), and rewrites
`maps/isc/manifest.json`. The tests assert the table covers every
bundled system — a map present in `maps/manifest.js` but absent from the
table means the two were generated from different releases.

**Maps release pin.** The committed JSON IR (`maps/*.json`), the
vendored ISC sources (`maps/isc/`) and the footprint table are all at
maps **v3.3.5** (commit
`42b93d98afecda6d3c307d6466ed11cd3f75de36`), laid down from the two
release artifacts:

| artifact | sha256 | contents |
| --- | --- | --- |
| `interscript-maps-ir-3.3.5.tar.gz` | `d95a426cc38b1f29204a90b5d714c4430cf8d93b646419b7a885fca0f9fa2b3f` | 489 JSON-IR systems + manifest + SHA256SUMS |
| `interscript-maps-isc-3.3.5.tar.gz` | `4e5ce00f707fe4a8f40cc485bdd1938ec132c833b802d29278b6ef8743593f85` | 489 ISC sources (481 maps + 8 libraries) |

The previous pin was v3.3.2 (2026-11-20, commit `32d39209`, 465 maps =
457 systems + 8 libraries); the added and removed systems versus it are
listed in the PR that made the upgrade. The production parity fixtures
(`test/fixtures/parity.json`) replay byte-identically.

## 6. Deploying (owner-held)

The deploy commands live in the deployment repo and are run by the
owner; none were run for this change. What a deployment needs beyond the
JSON-IR artifact it already fetches:

1. **The ISC assets** next to the JSON IR in the assets directory, from
   the SAME maps release as the IR and as the footprint table inlined in
   the package bundle. From v3.x on the release ships both artifacts —
   `interscript-maps-ir-<tag>.tar.gz` at the assets root and
   `interscript-maps-isc-<tag>.tar.gz` under `isc/` (489 files at
   v3.3.5; `maps/isc/manifest.json` carries the per-file sha256s to
   verify against). Without them the wasm engine cannot load anything
   and every request takes the host fallback with `load-error` —
   `/v1/info`'s `host_fallback_observed` shows it.
2. **The `CompiledWasm` rule** in the deployment's `wrangler.jsonc`:

       "rules": [{ "type": "CompiledWasm", "globs": ["**/*.wasm"], "fallthrough": true }]

   Without it the deploy fails at runtime with "Wasm code generation
   disallowed by embedder".
3. **`INTERSCRIPT_ENGINE`** (optional var): unset or `wasm` is
   wasm-first with the host fallback (481/481 systems served); `host`
   serves everything through the interpreter at a higher CPU cost per
   request.

Verify after deploy (owner-run):

    curl -s https://<host>/v1/info | jq '.engine, .host_fallback.count'   # "interscript-ts@wasm/interscript-rs@0.4.2", 11
    curl -s -X POST https://<host>/v1/transliterate -H 'content-type: application/json' \
      -d '{"system":"alalc-kat-Geor-Latn-1997","input":"ქართული"}' -D -   # x-interscript-engine: wasm; "kʻartʻuli"
    curl -s -X POST https://<host>/v1/transliterate -H 'content-type: application/json' \
      -d '{"system":"acadsin-zho-Hani-Latn-2002","input":"阜康"}' -D -    # x-interscript-engine: host / memory-budget; "Fukang"
    npx wrangler tail --format json                     # cpuTime / wallTime per invocation
    node scripts/e2e.mjs E2E_BASE_URL=https://<host>    # the v1 smoke
