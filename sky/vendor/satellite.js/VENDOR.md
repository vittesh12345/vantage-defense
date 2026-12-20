# satellite.js 7.2.0, vendored

- Source: the npm tarball `satellite.js-7.2.0.tgz` (`npm pack satellite.js@7.2.0`), `dist/`.
- Licence: MIT, `LICENSE.md` in this folder.
- Copied unchanged: every `dist/**/*.js` file.
- Left out: `dist/index.js` (it re-exports the WebAssembly build, which needs Node's
  package `imports` map), `dist/wasm/`, `wasm-build/`, and the `.d.ts` type files.
- Entry point for this site: `sky/sgp4.js`, which imports `io.js`, `propagation.js`,
  `transforms.js` and `ext.js` directly.

To upgrade: `npm pack satellite.js@<version>`, replace these files the same way, update
this note and the version in `sky/sgp4.js`, and run `node --test tests/*.test.mjs`. The
Vallado reference test must still pass at its stated tolerance.
