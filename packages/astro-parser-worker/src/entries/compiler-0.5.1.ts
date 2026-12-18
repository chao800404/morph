/**
 * The parser Worker for `@astrojs/compiler-rs` 0.5.1, the compiler of the
 * Astro 7.4 toolchain (sandbox/toolchains/astro-7.4). Deployed as
 * `morph-astro-parser-0-5-1` from wrangler.compiler-0.5.1.jsonc; Core binds
 * it as `ASTRO_PARSER_0_5_1` (contract.ts names both).
 *
 * The `.wasm` and the version come from the same aliased package, so the
 * version an answer reports is the one of the module this Worker loaded.
 */
import compilerPackage from "@astrojs/compiler-binding-wasm32-wasi-0.5.1/package.json";
import wasmModule from "@astrojs/compiler-binding-wasm32-wasi-0.5.1/astro.wasm32-wasi.wasm";

import { createAstroCompiler } from "../compiler";
import { createAstroParserWorker } from "../worker";

export default createAstroParserWorker(
  createAstroCompiler({ wasmModule, version: compilerPackage.version }),
);
