import { THEME_HIDE_GUARD_VERSION } from "../ast/theme-hide-guard-version";
import { withThemeWorkerGuardIdentity } from "./theme-worker-guard-version";
import {
  THEME_SECTION_GATE_MODULE,
  THEME_SECTION_GATE_PATH,
  themeSectionGateFile,
} from "./theme-section-gate";
import {
  GENERATED_MORPH_SDK_SOURCES,
  MORPH_SDK_SOURCE_HASH,
} from "./morph-sdk-sources.generated";

/**
 * How a TanStack Start Theme reads Morph content through the SDK.
 *
 * Theme code imports two bare names:
 *
 * - `@morph/sdk`: the framework-agnostic core (`packages/morph-sdk/src`);
 * - `@morph/sdk/start`: the platform's thin entry, which names the request's
 *   content source from Start's `getRequest()` on each call
 *   (`packages/morph-sdk/start`).
 *
 * Neither is a package the Theme installs or a file it owns. Every build
 * workspace — Morph's own preview and build config
 * (theme-sandbox-workspace.ts) and a native project's wrapper
 * (tanstack-start-native-wrapper.ts) — gets the platform's copy under
 * `.morph/sdk/` and a Vite alias from each name to it. The copy is generated
 * from the package (scripts/generate-morph-sdk-sources.mjs), so the code a
 * Theme runs is the code the SDK's tests ran.
 */

/** Where the copy lives in a workspace, relative to its root. */
export const THEME_MORPH_SDK_ROOT = ".morph/sdk";

/** Each bare name a Theme may import, and the workspace file it resolves to. */
export const THEME_MORPH_SDK_MODULES: Readonly<Record<string, string>> = {
  "@morph/sdk": `${THEME_MORPH_SDK_ROOT}/src/index.ts`,
  "@morph/sdk/start": `${THEME_MORPH_SDK_ROOT}/start/index.ts`,
  "@morph/sdk/astro": `${THEME_MORPH_SDK_ROOT}/astro/index.ts`,
  // The platform's section gate, which Morph's compiled hide guard mounts
  // (theme-section-gate.ts). Not part of the SDK package: covered by the
  // guard version in the build identity, not the SDK hash.
  [THEME_SECTION_GATE_MODULE]: THEME_SECTION_GATE_PATH,
};

/**
 * The platform's Astro middleware in a workspace, which Morph's Astro
 * integrations (Live Preview and build) add with
 * `addMiddleware({ order: "pre" })`. Workspace-relative.
 *
 * It owns the AsyncLocalStorage that holds each render's request and hands
 * it to `@morph/sdk/astro` (`useMorphRenders`). It is the platform's, not
 * the SDK package's: the package must name no Node built-in
 * (scripts/sdk-package-check.mjs). On Workers the official
 * `@astrojs/cloudflare` adapter adds `nodejs_als` when no ALS-capable flag
 * is set. It reads no content and changes neither the request nor the
 * response; the author never writes or imports it. For a page Astro serves at
 * a file's name (`build.format`), it also leaves the page's own address.
 *
 * Not in the build identity (`withThemeMorphSdkIdentity`), like the rest of
 * the platform's Astro wrapper code: change it only with the SDK entry it
 * serves, so the SDK hash moves too.
 */
export const THEME_MORPH_SDK_ASTRO_MIDDLEWARE = ".morph/astro-middleware.ts";

const ASTRO_MIDDLEWARE_SOURCE = `import { AsyncLocalStorage } from "node:async_hooks";
import { useMorphRenders } from "./sdk/astro/index.ts";

// One for the process, however often a dev server loads this file: a render
// may run in the handler of one load and read through another's.
const key = Symbol.for("morph.sdk.renders");
const shared = globalThis as { [key]?: AsyncLocalStorage<Request> };
const renders = (shared[key] ??= new AsyncLocalStorage<Request>());
useMorphRenders(renders);

// Each page's own address, where Astro serves it at a file's name
// (build.format "file" or "preserve"): Morph keys content by the page.
const addressesKey = Symbol.for("morph.sdk.addresses");
const kept = globalThis as {
  [addressesKey]?: WeakMap<Request, { from: string; to: string }>;
};
const addresses = (kept[addressesKey] ??= new WeakMap());

type Context = {
  request: Request;
  url: URL;
  routePattern?: string;
  params?: Record<string, string | undefined>;
};

function pageAddress({ url, routePattern, params }: Context): string {
  const path = url.pathname;
  if (!path.endsWith(".html") || !routePattern) return path;
  // The address the route itself names: one that ends in ".html" is the
  // page's own, not a file's.
  const named = routePattern.replace(
    /\\[(?:\\.\\.\\.)?([^\\]]+)\\]/g,
    (_part, name) => params?.[name] ?? "",
  );
  let decoded = path;
  try {
    decoded = decodeURI(path);
  } catch {
    // Not an address Astro would have matched.
  }
  if (named.endsWith(".html") && decoded.endsWith(named)) return path;
  return path.replace(/(?:(\\/)index)?\\.html$/, "$1").replace(/(.)\\/$/, "$1");
}

export function onRequest(
  context: Context,
  next: () => Promise<Response>,
): Promise<Response> {
  const from = context.url.pathname;
  const to = pageAddress(context);
  if (to !== from) addresses.set(context.request, { from, to });
  return renders.run(context.request, next);
}
`;

/** The middleware file an Astro workspace carries; see above. */
export function themeMorphSdkAstroMiddlewareFile(): {
  path: string;
  content: string;
} {
  return {
    path: THEME_MORPH_SDK_ASTRO_MIDDLEWARE,
    content: ASTRO_MIDDLEWARE_SOURCE,
  };
}

/**
 * How a build names the SDK it was built with.
 *
 * The copy is platform-injected, not part of the Theme's revision, so the
 * revision's files — and so `inputHash` over them — do not change when the
 * SDK does. Without this, a build of the same revision after an SDK change
 * would carry the same identity as one before it, and a reuse of a succeeded
 * build by identity (`findSucceededBuildByIdentity`) could hand back an
 * artifact bundling the old SDK.
 *
 * So the SDK is folded into the compiler version every TanStack Start build
 * records, as semver build metadata: `<toolchain>+morph-sdk.<first 16 hex of
 * MORPH_SDK_SOURCE_HASH>`. The compiler version is already part of the
 * identity in every place it is used — the `inputHash` payload, the reuse
 * match, the runner's identity check, the artifact store's check — and it is
 * frozen on the build record when the build starts, so a recorded build keeps
 * naming the SDK it was built with and re-verifying its hash later does not
 * depend on what the SDK is now. No schema change: the column is the existing
 * `compiler_version`, and 16 hex characters keep the value within its
 * 50-character input limit.
 *
 * Read at call time, never at module scope: the identity test replaces the
 * hash to show a different SDK gives a different identity.
 */
export const THEME_MORPH_SDK_IDENTITY_HEX_LENGTH = 16;
export const THEME_MORPH_SDK_IDENTITY_SEPARATOR = "+morph-sdk.";

/** The full SHA-256 of the SDK sources this Morph injects. */
export function themeMorphSdkSourceHash(): string {
  return MORPH_SDK_SOURCE_HASH;
}

/** A Start toolchain version, with the injected SDK's identity appended. */
export function withThemeMorphSdkIdentity(toolchainVersion: string): string {
  return `${toolchainVersion}${THEME_MORPH_SDK_IDENTITY_SEPARATOR}${themeMorphSdkSourceHash().slice(
    0,
    THEME_MORPH_SDK_IDENTITY_HEX_LENGTH,
  )}`;
}

/**
 * A TanStack Start build's compiler version: the toolchain, the injected SDK,
 * and the M3 Hide guard the build's sources carry (`prepareSourcesForBuild`),
 * as one more build-metadata identifier: `<toolchain>+morph-sdk.<hex>.hide-1`.
 *
 * The guard is compiled into the artifact, so a build without it, or with an
 * older one, cannot hide a section the way the preview does. Recording it in
 * the identity every Start build already freezes is how publish tells such a
 * build apart (`buildHideGuardVersion`) with no new column. Astro builds do
 * not carry the guard and do not use this.
 */
export function withThemeStartBuildIdentity(toolchainVersion: string): string {
  return `${withThemeMorphSdkIdentity(toolchainVersion)}.${THEME_HIDE_GUARD_VERSION}`;
}

/**
 * The managed (platform) Start build's compiler version: the Start build
 * identity above and the Web Worker guard its generated config gives every
 * worker bundle (theme-worker-guard-version.ts). The native Start build does
 * not carry that guard yet, so it keeps `withThemeStartBuildIdentity`.
 */
export function withThemeManagedStartBuildIdentity(
  toolchainVersion: string,
): string {
  return withThemeWorkerGuardIdentity(
    withThemeStartBuildIdentity(toolchainVersion),
  );
}

/**
 * The hide guard version a build records in its compiler version, or null
 * when it records none (a build from before the guard, or not a Start build).
 */
export function buildHideGuardVersion(
  compilerVersion: string | null | undefined,
): string | null {
  const metadata = compilerVersion?.split("+")[1];
  if (!metadata) return null;
  return (
    metadata.split(".").find((identifier) => /^hide-\d+$/.test(identifier)) ??
    null
  );
}

/**
 * The Astro Hide guard version a build records in its compiler version
 * (`nativeAstroCompilerIdentity`, D3), or null when it records none: a build
 * from before the guard, or not an Astro build. Kept apart from Start's
 * (`buildHideGuardVersion`): the two guards are different transforms, and a
 * build of one framework never carries the other's.
 */
export function buildAstroHideGuardVersion(
  compilerVersion: string | null | undefined,
): string | null {
  const metadata = compilerVersion?.split("+")[1];
  if (!metadata) return null;
  return (
    metadata
      .split(".")
      .find((identifier) => /^astro-hide-\d+$/.test(identifier)) ?? null
  );
}

/** The SDK files a workspace carries, at paths relative to its root. */
export function themeMorphSdkFiles(): ReadonlyArray<{
  path: string;
  content: string;
}> {
  return [...GENERATED_MORPH_SDK_SOURCES, themeSectionGateFile()];
}

/**
 * The aliases, as JavaScript source for a generated Vite config: an array of
 * `{ find, replacement }` with exact-match patterns, so `@morph/sdk/other`
 * is not quietly mapped into the copy. `rootExpression` is source evaluating
 * to the workspace's root on the filesystem the toolchain runs on.
 */
export function themeMorphSdkAliasesSource(rootExpression: string): string {
  const entries = Object.entries(THEME_MORPH_SDK_MODULES).map(
    ([name, file]) =>
      `{ find: new RegExp(${JSON.stringify(
        exactNamePattern(name),
      )}), replacement: path.join(${rootExpression}, ${JSON.stringify(file)}) }`,
  );
  return `[\n  ${entries.join(",\n  ")},\n]`;
}

/**
 * The same aliases as values, for a Vite config built in process (the local
 * build runner). `resolve` maps a workspace-relative file to its path on the
 * filesystem the build runs on.
 */
export function themeMorphSdkAliases(
  resolve: (workspaceFile: string) => string,
): Array<{ find: RegExp; replacement: string }> {
  return Object.entries(THEME_MORPH_SDK_MODULES).map(([name, file]) => ({
    find: new RegExp(exactNamePattern(name)),
    replacement: resolve(file),
  }));
}

/** `^@morph\/sdk$`: the name itself, never a longer one under it. */
function exactNamePattern(name: string): string {
  return `^${name.replace(/[/]/g, "\\/")}$`;
}
