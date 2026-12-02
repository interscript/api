# Vendored runtime pin (temporary)

The wasm engine flip (interscript/interscript-api#40) needs two packages
that are not published to npm yet:

| package | version | source commit | sha256 |
| --- | --- | --- | --- |
| `interscript` | 6.0.0 | `interscript/interscript-ts@39a5e383f67eaa4da374ea56cf50a7446a8782a8` (main, ts#167 merged) | `7f79b7c0796ad154407cc8bbef0b468f122d5cf03ad02cf1095e9a381dee4b53` |
| `@interscript/engine-wasm` | 0.4.2 | vendored inside the same commit (`packages/engine-wasm`, rs `2e7c531a`; see its `PROVENANCE.md`) | `3659debc1e96d2722616a433a99ee97b8d039268d92ea59d2dcd9e082b43ebfd` |

Both are `npm pack` tarballs of the built tree at that commit. They are
pinned as `file:` dependencies in `package.json` because a `git:` install of
the commit is not installable: the package's npm `files` allowlist drops
`dist/`, and there is no `prepare` script to build it. The `overrides`
entry redirects the `file:packages/engine-wasm` dependency the tarball
declares to the sibling tarball.

## Reproduce

    git clone https://github.com/interscript/interscript-ts /tmp/isc-ts
    git -C /tmp/isc-ts checkout 39a5e383f67eaa4da374ea56cf50a7446a8782a8
    npm ci --prefix /tmp/isc-ts && npm run build --prefix /tmp/isc-ts
    (cd /tmp/isc-ts && npm pack --pack-destination /tmp/ts-packs)
    (cd /tmp/isc-ts/packages/engine-wasm && npm pack --pack-destination /tmp/ts-packs)
    shasum -a 256 /tmp/ts-packs/interscript-6.0.0.tgz /tmp/ts-packs/interscript-engine-wasm-0.4.2.tgz

## Remove (once the owner publishes both packages)

Two lines in `package.json` (`dependencies`):

    "interscript": "file:vendor/interscript-6.0.0.tgz"              ->  "^6.0.0"
    "@interscript/engine-wasm": "file:vendor/interscript-engine-wasm-0.4.2.tgz"  ->  "^0.4.2"

then drop the `"@interscript/engine-wasm"` entry from `overrides`, delete
this directory, run `npm install`, and re-run `npm test` (the parity tests
pin the behaviour, not the package path).
