/**
 * Test-only: calls each `.astro` parser through Core's real service binding
 * for it (`ASTRO_PARSER_<version>`, one per compiler-rs version a registered
 * Astro toolchain compiles with) and answers with the outcomes, so a local
 * check can see every binding work from inside Core rather than from a test
 * double.
 *
 * Fenced three ways, any one of which keeps it out of production:
 *
 * 1. `src/server.ts` imports this module only under `import.meta.env.DEV`,
 *    which a production build replaces with `false`, so the branch and this
 *    module are not in a deployed Worker at all;
 * 2. it answers 404 when the environment looks like production;
 * 3. it answers 404 when no parser binding is present, which only
 *    `env.local_preview_e2e` in wrangler.jsonc declares (a test pins that the
 *    top level, which is what deploys, has none), or a container E2E run that
 *    opted in with `MORPH_E2E_ASTRO_PARSER=1` (`e2eWorkerConfig` adds them to
 *    that run's resolved config only). Plain `pnpm dev` has none.
 *
 * It takes no input: the source is fixed (the ROADMAP's Astro homepage case,
 * with non-ASCII text before the first element so UTF-16 and UTF-8 offsets
 * differ), and the answer carries ranges and versions only. Each parser is
 * held to its own compiler, as a Theme's call is (`astroParserForToolchain`).
 */
import {
  astroToolchainCompiler,
  registeredAstroCompilerVersions,
} from "@/lib/storefront/source-language/astro-compiler-version";
import {
  astroParserForToolchain,
  parseAstroTemplate,
} from "@/lib/storefront/source-language/astro-parser-client";
import { isProductionEnvironment } from "@/lib/storefront/service/storefront-domain-provider";
import { themeToolchainsForFramework } from "@/lib/storefront/theme-framework/theme-toolchains";

export const ASTRO_PARSER_BINDING_CHECK_PATH =
  "/_morph/e2e/astro-parser-binding-check";

export const ASTRO_PARSER_BINDING_CHECK_SOURCE = [
  "---",
  'import Hero from "../components/Hero.astro";',
  "// 首頁 café",
  'const home = await morph.pages.get("/");',
  "const { hero } = home;",
  "---",
  "<Hero {...hero} />",
  "<p>Café {hero.title}</p>",
  "",
].join("\n");

const notFound = () => new Response("Not Found", { status: 404 });

/**
 * One registered Astro toolchain per compiler-rs version: the parser a
 * Theme on that toolchain is read with.
 */
function toolchainPerCompiler() {
  const toolchains = themeToolchainsForFramework("astro");
  return registeredAstroCompilerVersions().map((version) => {
    const toolchain = toolchains.find((candidate) => {
      const compiler = astroToolchainCompiler(candidate);
      return compiler.ok && compiler.version === version;
    })!;
    return { version, toolchain };
  });
}

/** Null for any other path, so the caller goes on as before. */
export async function serveAstroParserBindingCheck(
  request: Request,
  env: Record<string, unknown>,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== ASTRO_PARSER_BINDING_CHECK_PATH)
    return null;
  if (isProductionEnvironment(env)) return notFound();
  const parsers = toolchainPerCompiler().map(({ version, toolchain }) => ({
    version,
    binding: astroParserForToolchain(env, toolchain),
  }));
  if (parsers.every(({ binding }) => binding.status !== "bound"))
    return notFound();
  if (request.method !== "GET")
    return new Response("Method Not Allowed", { status: 405 });

  const results = [];
  for (const { version, binding } of parsers) {
    results.push({
      compiler: version,
      bindingName: binding.status === "bound" ? binding.bindingName : null,
      outcome: await parseAstroTemplate(
        binding,
        ASTRO_PARSER_BINDING_CHECK_SOURCE,
      ),
    });
  }
  return Response.json(
    { source: ASTRO_PARSER_BINDING_CHECK_SOURCE, parsers: results },
    { headers: { "cache-control": "no-store" } },
  );
}
