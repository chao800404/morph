/**
 * Test support: the `.astro` parser Worker of one compiler-rs version, run
 * locally (packages/astro-parser-worker `startLocalAstroParser`), with the
 * `AstroParserBinding` Core's client takes for it (`parser.bound`).
 *
 * The default version is the one the baseline Astro toolchain compiles
 * with, which is what `astroParserForFiles` chooses for a fixture without a
 * package-lock.json naming another Astro. Tests that put the parser in a
 * Worker `env` bind `parser.binding` under `parser.bindingName`.
 */
import {
  startLocalAstroParser,
  type LocalAstroParser,
} from "@morph/astro-parser-worker/testing";

import { astroToolchainCompiler } from "@/lib/storefront/source-language/astro-compiler-version";
import {
  boundAstroParser,
  type AstroParserBinding,
} from "@/lib/storefront/source-language/astro-parser-client";
import { themeToolchainForFramework } from "@/lib/storefront/theme-framework/theme-toolchains";

export type CoreAstroParser = LocalAstroParser & {
  /** `parser.binding` as the client's parser for `parser.compiler`. */
  bound: AstroParserBinding;
};

/** The compiler-rs version the baseline Astro toolchain compiles with. */
export function baselineAstroCompiler(): string {
  const compiler = astroToolchainCompiler(themeToolchainForFramework("astro"));
  if (!compiler.ok) throw new Error(compiler.detail);
  return compiler.version;
}

export async function startCoreAstroParser(
  version: string = baselineAstroCompiler(),
): Promise<CoreAstroParser> {
  const parser = await startLocalAstroParser(version);
  return Object.assign(parser, {
    bound: boundAstroParser(parser.binding, parser.compiler),
  });
}
