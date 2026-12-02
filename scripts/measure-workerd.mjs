#!/usr/bin/env node
/**
 * Measure the worker under `wrangler dev` (local workerd) with the wasm
 * engine first and the host engine as the fallback: cold load, warm run,
 * the fallback (memory-budget and load-error), eviction, detect —
 * handler wall time measured INSIDE workerd (x-handler-ms) and both
 * resident sets (the wasm arena's mark, the host engine's IR) through a
 * probe route (scripts/measure/worker.ts). Every scenario starts a
 * FRESH `wrangler dev`, so each isolate's memory state is clean.
 *
 *   npm run measure            # or: node scripts/measure-workerd.mjs
 *
 * What this can and cannot see (docs/WASM-ENGINE.md):
 *   - handler ms is wall time inside the isolate; the transliteration
 *     path is CPU-bound, so it stands in for CPU time locally;
 *   - the host engine's resident IR is the committed measurement
 *     (maps/isc/manifest.json) summed over the loaded maps — workerd
 *     exposes no heap reading; the figure is Node/V8's, reproducible
 *     to 0.01 MiB per map;
 *   - local workerd does NOT enforce the 128 MiB isolate cap, so the
 *     cap is a design constraint here, not an observed OOM;
 *   - the startup figure includes wrangler's own boot; the platform's
 *     startup_time_ms comes from `wrangler deploy` / `versions upload`
 *     (owner-held).
 */
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const MIB = 1048576
const manifest = JSON.parse(readFileSync(join(ROOT, "maps", "isc", "manifest.json"), "utf8"))
const footprint = manifest.footprint
// Dependency libraries are not user-addressable systems (src/maps.ts).
const LIBRARIES = new Set(["unicode", "posix", "var-Cyrl", "var-kor"])
const measuredSystems = () =>
  Object.entries(footprint)
    .filter(([code, f]) => f.linearBytes && !f.error && !LIBRARIES.has(code))
    .sort((a, b) => a[1].linearBytes - b[1].linearBytes)
const BUDGET_MIB = 108
const HEADROOM = 1.3

/** The smallest measured system at or above `mib`, or the largest measured one. */
function systemAtLeast(mib) {
  const rows = measuredSystems()
  return (rows.find(([, f]) => f.linearBytes >= mib * MIB) ?? rows.at(-1))[0]
}
function smallestRefused() {
  return measuredSystems()
    .filter(([, f]) => f.linearBytes * HEADROOM > BUDGET_MIB * MIB)
    .map(([code]) => code)[0]
}

const inputs = {
  "alalc-kat-Geor-Latn-1997": "ქართული მწიგნური ენა",
  "acadsin-zho-Hani-Latn-2002": "阜康",
  "sac-zho-Hans-Latn-1979": "中国",
  "odni-prs-Arab-Latn-2004": "عبد الله",
  default: "한국 ქართული",
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

async function freshWorkerd() {
  const port = 8800 + Math.floor(Math.random() * 150)
  const proc = spawn(
    process.execPath,
    [
      join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
      "dev",
      "--config",
      join(ROOT, "scripts", "measure", "wrangler.jsonc"),
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", BROWSER: "none" },
    },
  )
  let log = ""
  proc.stdout.on("data", (d) => (log += d))
  proc.stderr.on("data", (d) => (log += d))
  const url = `http://127.0.0.1:${port}`
  const t0 = Date.now()
  let ready = false
  for (let i = 0; i < 240 && !ready; i++) {
    await sleep(250)
    try {
      const r = await fetch(`${url}/__engine`)
      if (r.status === 200) ready = true
    } catch {
      // not up yet
    }
  }
  if (!ready) {
    proc.kill("SIGTERM")
    throw new Error(`wrangler dev did not come up:\n${log.slice(-2000)}`)
  }
  return {
    url,
    startupMs: Date.now() - t0,
    async stop() {
      proc.kill("SIGTERM")
      await sleep(500)
    },
  }
}

async function post(w, path, body) {
  const r = await fetch(`${w.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return {
    status: r.status,
    json,
    handlerMs: Number(r.headers.get("x-handler-ms")),
    engine: r.headers.get("x-interscript-engine") ?? "?",
    reason: r.headers.get("x-interscript-engine-reason") ?? "",
  }
}
const engine = async (w) => (await fetch(`${w.url}/__engine`)).json()

const rows = []
function row(scenario, system, coldMs, warmMs, wasmMiB, hostMiB, note = "") {
  rows.push({ scenario, system, coldMs, warmMs, wasmMiB, hostMiB, note })
}

// 1. boot + warm throughput on a small closure
{
  const w = await freshWorkerd()
  try {
    const system = "alalc-kat-Geor-Latn-1997"
    const input = inputs[system]
    const cold = await post(w, "/v1/transliterate", { system, input })
    const warm = []
    for (let i = 0; i < 200; i++) {
      warm.push((await post(w, "/v1/transliterate", { system, input })).handlerMs)
    }
    const e = await engine(w)
    row(
      "boot",
      system,
      cold.handlerMs,
      median(warm),
      e.memory.wasmBytes / MIB,
      e.memory.hostResidentBytes / MIB,
      `startup ${w.startupMs} ms; ${cold.engine}; fallback set ${e.hostFallback.count}`,
    )
  } finally {
    await w.stop()
  }
}

// 2. cold load by closure size on the wasm engine (fresh isolate each)
for (const [band, mib, iterations] of [
  ["load small", 0, 200],
  ["load mid", 40, 20],
  ["load large", 60, 20],
]) {
  const w = await freshWorkerd()
  try {
    const system = systemAtLeast(mib)
    const input = inputs[system] ?? inputs.default
    const cold = await post(w, "/v1/transliterate", { system, input })
    const warm = []
    for (let i = 0; i < iterations; i++) {
      warm.push((await post(w, "/v1/transliterate", { system, input })).handlerMs)
    }
    const e = await engine(w)
    row(
      band,
      system,
      cold.handlerMs,
      median(warm),
      e.memory.wasmBytes / MIB,
      e.memory.hostResidentBytes / MIB,
      `${footprint[system].maps} maps in closure; ${cold.engine}; status ${cold.status}`,
    )
  } finally {
    await w.stop()
  }
}

// 3. the fallback: a memory-budget refusal (smallest refused system) and
//    the recorded Han fixture, cold and warm; then a wasm load error.
for (const [label, system] of [
  ["fallback memory-budget", smallestRefused()],
  ["fallback memory-budget", "acadsin-zho-Hani-Latn-2002"],
  ["fallback load-error", "odni-prs-Arab-Latn-2004"],
]) {
  const w = await freshWorkerd()
  try {
    const input = inputs[system]
    const cold = await post(w, "/v1/transliterate", { system, input })
    const warm = []
    for (let i = 0; i < 100; i++) {
      warm.push((await post(w, "/v1/transliterate", { system, input })).handlerMs)
    }
    const e = await engine(w)
    row(
      label,
      system,
      cold.handlerMs,
      median(warm),
      e.memory.wasmBytes / MIB,
      e.memory.hostResidentBytes / MIB,
      `${cold.engine}/${cold.reason}; output ${JSON.stringify(cold.json.output)}; observed ${Object.keys(e.observed).length}`,
    )
  } finally {
    await w.stop()
  }
}

// 4. the fallback beside a 72 MiB mark: both resident sets counted
{
  const w = await freshWorkerd()
  try {
    const heavy = measuredSystems()
      .filter(([, f]) => f.linearBytes * HEADROOM <= BUDGET_MIB * MIB)
      .reverse()
      .map(([code]) => code)
    const first = await post(w, "/v1/transliterate", { system: heavy[0], input: inputs.default })
    const m1 = (await engine(w)).memory
    const second = await post(w, "/v1/transliterate", {
      system: heavy[1],
      input: inputs.default,
    })
    const e2 = await engine(w)
    // A host closure beside the 72 MiB mark (eviction of the live wasm
    // set happened above; the mark stays).
    const host = await post(w, "/v1/transliterate", {
      system: "acadsin-zho-Hani-Latn-2002",
      input: inputs["acadsin-zho-Hani-Latn-2002"],
    })
    const e3 = await engine(w)
    row(
      "evict + fallback",
      `${heavy[0]} -> ${heavy[1]} -> acadsin`,
      second.handlerMs,
      null,
      e3.memory.wasmBytes / MIB,
      e3.memory.hostResidentBytes / MIB,
      `first ${first.handlerMs} ms -> ${(m1.wasmBytes / MIB).toFixed(1)} MiB; wasm evictions ${e3.memory.evictions}, host evictions ${e3.memory.hostEvictions}; acadsin on ${host.engine} in ${host.handlerMs} ms; sum ${((e3.memory.wasmBytes + e3.memory.hostResidentBytes) / MIB).toFixed(1)} MiB`,
    )
  } finally {
    await w.stop()
  }
}

// 5. detect: Georgian (8 small closures), Han (4 fallbacks + Japanese), Hangul (11 heavy)
{
  const w = await freshWorkerd()
  try {
    for (const [label, input, output] of [
      ["detect Georgian", "ქართული", "kʻartʻuli"],
      ["detect Han", "阜康", "Fukang"],
      ["detect Hangul", "한국", "Hanguk"],
    ]) {
      const r = await post(w, "/v1/detect", { input, output })
      const e = await engine(w)
      row(
        label,
        `${r.json.count ?? 0} candidates`,
        r.handlerMs,
        null,
        e.memory.wasmBytes / MIB,
        e.memory.hostResidentBytes / MIB,
        `top ${r.json.results?.[0]?.mapName}; wasm evictions ${e.memory.evictions}, host ${e.memory.hostEvictions}; observed fallbacks ${Object.keys(e.observed).length}`,
      )
    }
  } finally {
    await w.stop()
  }
}

const fmt = (x, d = 1) => (x === null || x === undefined ? "-" : Number(x).toFixed(d))
console.log(
  "\n| scenario | system | cold handler ms | warm handler ms | wasm mark MiB | host IR MiB | note |",
)
console.log("| --- | --- | ---: | ---: | ---: | ---: | --- |")
for (const r of rows) {
  console.log(
    `| ${r.scenario} | ${r.system} | ${fmt(r.coldMs)} | ${fmt(r.warmMs, 3)} | ${fmt(r.wasmMiB)} | ${fmt(r.hostMiB)} | ${r.note} |`,
  )
}
console.log(
  "\n" + JSON.stringify({ engine: manifest.engine, maps_release: manifest.maps_release, rows }),
)
