/**
 * A filesystem double of the Workers ASSETS binding over this repo's
 * maps/ directory — the same directory a deployer ships as static
 * assets. Paths mirror the binding exactly (the assets directory is the
 * root): the JSON IR serves at /<code>.json, the ISC source at
 * /isc/<code>.isc. Shaped like the real binding's Fetcher (fetch +
 * connect); the tests exercise fetch only. `fetched` records every path
 * requested, for the loader-prefilter assertions.
 */
import { readFileSync } from "node:fs"
import type { MapAssets } from "../../src/maps.js"

export interface AssetsDouble extends MapAssets {
  readonly fetched: string[]
  connect(): Socket
}

export function assetsDouble(): AssetsDouble {
  const fetched: string[] = []
  return {
    fetched,
    fetch: async (url: RequestInfo): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
      const path = new URL(href).pathname
      fetched.push(path)
      if (path.includes("..")) return new Response(null, { status: 404 })
      try {
        return new Response(readFileSync(`maps${path}`), { status: 200 })
      } catch {
        return new Response(null, { status: 404 })
      }
    },
    connect: (): Socket => {
      throw new Error("connect is unsupported by the filesystem ASSETS double")
    },
  }
}
