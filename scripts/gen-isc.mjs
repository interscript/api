#!/usr/bin/env node
/**
 * Generate the wasm engine's map assets from an interscript/maps checkout:
 *
 *   node scripts/gen-isc.mjs <maps-checkout> <tag>
 *   node scripts/gen-isc.mjs --artifacts <extracted-isc-dir> <tag> <commit>
 *
 * The --artifacts form reads the sources from the extracted
 * interscript-maps-isc-<tag>.tar.gz release artifact instead of a git
 * checkout (verify the tarball's .sha256 sidecar before extracting, and
 * pass the tag's commit — `git ls-remote ... refs/tags/<tag>^{}`).
 *
 *   1. extracts the ISC sources of the deployed map set's dependency
 *      closure (maps + libraries) AT THE TAG, straight from git — never
 *      from the working tree — (or from the extracted artifact) into
 *      maps/isc/<name>.isc;
 *   2. measures every system's memory footprint in FRESH node processes
 *      (one per system; the wasm arena never shrinks, so a shared
 *      process would report the previous systems' high-water mark):
 *        linearBytes  the wasm engine's linear memory after loading the
 *                     system's closure (the host-fallback gate admits
 *                     against it);
 *        irBytes      the JavaScript heap the host engine keeps resident
 *                     for the system's normalised JSON IR (after a
 *                     warm-up, max of V8 used heap / heapUsed);
 *   3. writes maps/isc/manifest.json: the release tag + commit, per-file
 *      sha256, and the per-system footprints the worker's memory gate
 *      (src/engine.ts) admits against — hostBytes being the IR closure
 *      sum the host path needs for a root.
 *
 * The JSON-IR assets (maps/<code>.json) are unchanged: the REST map
 * endpoint serves them and the host engine (INTERSCRIPT_ENGINE=host, and
 * the per-request fallback) executes them. This script adds the ISC
 * channel the wasm engine needs.
 *
 * Re-run whenever maps/ is rebuilt from a new maps release, then redeploy
 * (the footprint table is inlined into the bundle at build time).
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { availableParallelism, platform, arch, release } from "node:os"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { getHeapStatistics } from "node:v8"

const execFileP = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const OUT = join(ROOT, "maps", "isc")

const gc2 = () => {
  global.gc()
  global.gc()
  return Math.max(getHeapStatistics().used_heap_size, process.memoryUsage().heapUsed)
}

// The per-system measurement runs in a FRESH process (spawned with
// --expose-gc for the heap reading).
if (process.argv[2] === "--child") {
  const systemCode = process.argv[3]
  const { WasmEngine, iscBundledStrategy } = await import("interscript")
  const sources = {}
  for (const name of readdirSync(OUT).filter((n) => n.endsWith(".isc"))) {
    sources[name.replace(/\.isc$/, "")] = readFileSync(join(OUT, name), "utf8")
  }
  const t0 = performance.now()
  // `strategies`, not `sources`: iscBundledStrategy is a SourceProvidingStrategy
  // and the adapter reads its `.source` channel (sourceOf) — the same shape
  // the worker hands the engine.
  const engine = new WasmEngine({ strategies: [iscBundledStrategy(sources)] })
  let loadMs = null
  let linearBytes = null
  let loaded = null
  let error = null
  try {
    engine.loadMap(systemCode)
    loadMs = Math.round(performance.now() - t0)
    linearBytes = engine.memoryBytes()
    loaded = engine.loadedMaps().length
  } catch (e) {
    error = String(e?.message ?? e).slice(0, 200)
  }
  // The host engine's resident cost for this map: its normalised JSON IR
  // (what src/maps.ts caches and the host loader keeps), measured after a
  // warm-up call — the first normaliseMap initialises ~2 MiB of runtime
  // state that belongs to the isolate, not to any map. Reading the max of
  // V8's used heap and heapUsed; reproducible to 0.01 MiB per process.
  const { normaliseMap } = await import("interscript")
  normaliseMap(
    await new Response(readFileSync(join(ROOT, "maps", "alalc-kat-Geor-Latn-1997.json"))).json(),
  )
  const before = gc2()
  const keep = normaliseMap(
    await new Response(readFileSync(join(ROOT, "maps", `${systemCode}.json`))).json(),
  )
  const irBytes = Math.max(0, gc2() - before)
  if (!keep) throw new Error("unreachable")
  process.stdout.write(
    JSON.stringify({ systemCode, loadMs, linearBytes, loaded, error, irBytes }) + "\n",
  )
  process.exit(0)
}

const argv = process.argv.slice(2)
let tag
let commit
let listed
let readSource
if (argv[0] === "--artifacts") {
  const [iscDir, tagArg, commitArg] = argv.slice(1)
  if (!iscDir || !tagArg || !commitArg) {
    console.error(
      "usage: node scripts/gen-isc.mjs --artifacts <extracted interscript-maps-isc-<tag>.tar.gz dir> <tag> <commit>",
    )
    process.exit(2)
  }
  tag = tagArg
  commit = commitArg
  const isc = (dir) =>
    readdirSync(join(iscDir, dir))
      .filter((n) => n.endsWith(".isc"))
      .map((n) => `${dir}/${n}`)
  listed = [...isc("maps"), ...isc("libs")].sort()
  readSource = async (path) => readFileSync(join(iscDir, path), "utf8")
} else {
  const [checkout, tagArg] = argv
  if (!checkout || !tagArg) {
    console.error(
      "usage: node scripts/gen-isc.mjs <maps-checkout> <tag> | --artifacts <extracted-isc-dir> <tag> <commit>",
    )
    process.exit(2)
  }
  tag = tagArg
  async function git(args) {
    const { stdout } = await execFileP("git", ["-C", checkout, ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 26,
    })
    return stdout
  }
  commit = (await git(["rev-parse", `${tag}^{commit}`])).trim()
  listed = (await git(["ls-tree", "--name-only", tag, "maps/", "libs/"]))
    .split("\n")
    .filter((p) => p.endsWith(".isc"))
    .sort()
  readSource = async (path) => git(["show", `${tag}:${path}`])
}
console.log(`${tag} = ${commit}; ${listed.length} ISC files`)

// The deployed set (maps/manifest.js) decides what ships: every map in
// it plus the libraries its closure reaches.
const { systemCodes } = await import(join(ROOT, "maps", "manifest.js"))
const atTag = new Map(
  listed.map((p) => [
    p
      .split("/")
      .pop()
      .replace(/\.isc$/, ""),
    p,
  ]),
)
const missing = systemCodes.filter((c) => !atTag.has(c))
if (missing.length) {
  throw new Error(`maps in maps/manifest.js absent from ${tag}: ${missing.join(", ")}`)
}

// Extract at the tag: the working tree may be anywhere.
const tagSources = new Map()
for (const [name, path] of atTag) {
  if (!systemCodes.includes(name)) continue
  tagSources.set(name, await readSource(path))
}

// Closure walk with the engine's own dependency reader, so libraries the
// deployed maps reach ship too (and nothing else does).
const glue = await import("@interscript/engine-wasm")
const { createRequire } = await import("node:module")
const wasmPath = join(
  dirname(createRequire(import.meta.url).resolve("@interscript/engine-wasm/package.json")),
  "engine_bg.wasm",
)
glue.initSync({ module: readFileSync(wasmPath) })
const queue = [...systemCodes]
const closure = new Set()
while (queue.length) {
  const code = queue.shift()
  if (closure.has(code)) continue
  closure.add(code)
  const path = atTag.get(code)
  if (!path) throw new Error(`dependency ${code} of the deployed set is not in ${tag}`)
  if (!tagSources.has(code)) tagSources.set(code, await readSource(path))
  try {
    for (const dep of glue.mapDependencies(tagSources.get(code))) {
      if (!closure.has(dep)) queue.push(dep)
    }
  } catch (e) {
    // A source the engine cannot even walk (a 2.5.2 typo, fixed upstream)
    // ships anyway — the footprint records the failure, the gate falls
    // back to the host engine for it.
    console.warn(`dependency walk failed for ${code}: ${String(e?.message ?? e).slice(0, 120)}`)
  }
}
console.log(`deployed ${systemCodes.length} maps, closure ${closure.size} members`)

mkdirSync(OUT, { recursive: true })
// A regenerated set must not keep stale members of a previous release.
for (const stale of readdirSync(OUT).filter((n) => n.endsWith(".isc"))) {
  if (!closure.has(stale.replace(/\.isc$/, ""))) {
    console.warn(`removing ${stale}: not in the ${tag} closure`)
    throw new Error(`remove ${join(OUT, stale)} by hand (this script deletes nothing)`)
  }
}
const files = {}
for (const [name, source] of tagSources) {
  writeFileSync(join(OUT, `${name}.isc`), source)
  files[`${name}.isc`] = {
    bytes: Buffer.byteLength(source),
    sha256: createHash("sha256").update(source).digest("hex"),
  }
}

// Footprint: one fresh process per system.
const footprint = {}
let next = 0
const measured = { node: process.version, platform: `${platform()} ${arch()} ${release()}` }
async function worker() {
  while (next < systemCodes.length) {
    const code = systemCodes[next++]
    const { stdout } = await execFileP(
      process.execPath,
      ["--expose-gc", fileURLToPath(import.meta.url), "--child", code],
      { encoding: "utf8", maxBuffer: 1 << 24 },
    )
    const row = JSON.parse(stdout.trim().split("\n").pop())
    footprint[code] = row.error
      ? { error: row.error, irBytes: row.irBytes }
      : { linearBytes: row.linearBytes, maps: row.loaded, irBytes: row.irBytes }
  }
}
await Promise.all(Array.from({ length: Math.min(6, availableParallelism()) }, worker))

// hostBytes: what the HOST engine keeps resident for a root — its IR
// dependency closure (the host loader follows the IR's `dependencies`),
// summed over the per-map irBytes just measured.
const irDependencies = (code) => {
  const ir = JSON.parse(readFileSync(join(ROOT, "maps", `${code}.json`), "utf8"))
  return Array.isArray(ir.dependencies) ? ir.dependencies : []
}
for (const code of systemCodes) {
  const seen = new Set()
  const todo = [code]
  let sum = 0
  while (todo.length) {
    const member = todo.pop()
    if (seen.has(member)) continue
    seen.add(member)
    const irBytes = footprint[member]?.irBytes
    if (irBytes === undefined) throw new Error(`no irBytes for ${member} (closure of ${code})`)
    sum += irBytes
    for (const dep of irDependencies(member)) todo.push(dep)
  }
  footprint[code].hostBytes = sum
}

const refused = Object.values(footprint).filter((f) => f.error).length
const sizes = Object.values(footprint)
  .map((f) => f.linearBytes ?? 0)
  .sort((a, b) => b - a)
const hostSizes = Object.values(footprint)
  .map((f) => f.hostBytes)
  .sort((a, b) => b - a)
console.log(
  `footprint: ${systemCodes.length} systems, ${refused} unloadable, wasm max ${(
    sizes[0] / 1048576
  ).toFixed(
    1,
  )} MiB, median ${(sizes[Math.floor(sizes.length / 2)] / 1048576).toFixed(1)} MiB; host IR max ${(
    hostSizes[0] / 1048576
  ).toFixed(
    1,
  )} MiB, median ${(hostSizes[Math.floor(hostSizes.length / 2)] / 1048576).toFixed(1)} MiB`,
)

const manifest = {
  format: "interscript-api-isc-assets",
  version: 1,
  maps_release: tag,
  maps_commit: commit,
  engine: glue.version(),
  measured,
  note: "linearBytes: wasm linear memory after loading the system's closure into a fresh engine. irBytes: JS heap the host engine keeps resident for the system's normalised JSON IR (warm process, fresh per system); hostBytes: the same summed over its IR dependency closure (what the host path needs for a root). The worker's memory gate (src/engine.ts) admits against all three. loadMs is machine-dependent and lives in docs/WASM-ENGINE.md, not here.",
  footprint,
  files,
}
writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n")
console.log(`wrote ${closure.size} sources + manifest.json to maps/isc`)
