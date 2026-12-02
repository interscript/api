# ADR 0001: The regex boundary — map-data path vs request handling

**Status:** Accepted (owner-delegated adjudication, 2026-11-27)
**Context:** The engine-wiring header (`src/engine.ts`) carries the standing
directive "No regex compilation, ever." An audit of the vendored
transliteration engine observed that the engine's own internals compile
per-rule `RegExp` objects, and closer inspection shows the package's own
request handlers (`src/rest.ts`, `src/docs.ts`) have used small static
regex literals since the blessed August 2026 snapshot. This ADR settles
what the directive binds so the invariant can be enforced instead of
debated.

## Facts

1. The map-data path — `src/engine.ts`, `src/maps.ts`, `src/resolvers.ts`
   — compiles no regexes and never has. Map IR is data: it is loaded,
   bound, and delegated to the `interscript` engine whole; nothing in this
   package parses or rewrites map definitions, and the directive was
   written to keep it that way.
2. Two request handlers use small static regex literals shipped in the
   blessed August 2026 snapshot: asset-path validation
   (`/^\/v1\/assets\//`-shaped patterns in `src/rest.ts`) and HTML
   escaping in `src/docs.ts`. These operate on request/output shape with
   bounded, static patterns — not on map data.
3. The `interscript` package carries two engines behind one contract.
   The **wasm engine** — the interscript-rs core compiled to
   WebAssembly (`@interscript/engine-wasm`), the worker's first engine
   since the flip of 2026-12-02 (docs/WASM-ENGINE.md) — parses ISC
   source and executes compiled rules in its own VM; **it constructs no
   `RegExp` at all**, in this package or in its own code. The **host
   engine** — the package's TypeScript interpreter over JSON IR —
   compiles per-rule `RegExp` objects for the subset of ISC rule forms
   whose semantics are regex-expressible. This worker runs it as the
   per-request fallback for the eleven systems the wasm engine cannot
   hold under the isolate's memory budget (278 of 289 systems run on
   wasm), and for every system when a deployment selects
   `INTERSCRIPT_ENGINE=host`. That compilation is the engine's
   dependency-pinned architecture, outside this package's code, and is
   slated for removal upstream (interscript-ts#168, which names this
   worker's flip as a precondition); until it lands the host engine
   remains in the package.
4. Workers' V8 supports `RegExp` natively; per-rule engine patterns are
   small and bounded by the map IR. Unbounded-input hazards are handled
   separately (streaming/windowing; detect under the paid CPU limit).

## Decision

The directive binds **the map-data path**: modules that touch map IR —
engine wiring, the assets loader, resolvers — compile no regexes, and
**every new `src/` module inherits that invariant by default**, enforced
by `no-restricted-syntax` in `eslint.config.js`.

The two named exceptions (`src/rest.ts`, `src/docs.ts`) are the blessed
request handlers; adding a file to that exception list is an ADR decision,
not a lint suppression. The engine-internal regex exemption now points at
the wasm core, which needs none; what it still covers is the host
engine's per-rule regex compilation — the engine's architecture, and
changing it is a dependency-pin decision, never an API-layer one. It
expires when interscript-ts#168 removes the host executor: after that,
no regex compilation of map rules exists anywhere in the org.

## Consequences

- Regex use cannot creep into the map-data path or any new module
  silently; CI fails on it.
- The engine dependency can be bumped freely for engine-internal changes;
  this ADR requires no re-litigation per release.
- If the engine ever grows an alternative no-regex back end, adopting it
  is a dependency-pin change recorded in a new ADR. The wasm engine was
  such a back end; its adoption as the worker's first engine (2026-12-02,
  docs/WASM-ENGINE.md) is recorded here rather than in a new ADR because
  it narrows the exemption instead of widening it: the first path
  constructs no regex, and the exempt host path runs only for the systems
  the wasm engine cannot hold (eleven, recorded per request) or when a
  deployment selects it.
