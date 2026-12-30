import { parse as parseJs } from "@babel/parser";
import type { Node } from "@babel/types";
import {
  isValidPagesProtectedRoutes,
  wrapPagesWorkerWithAccessGuard,
  type PagesProtectedRoute,
} from "../pages-access-guard";
import {
  isWranglerSiteBindingKey,
  WRANGLER_ROUTING_KEYS,
} from "../site-bindings/site-binding-admission";
import type { SiteBindingDeclaration } from "../site-bindings/site-binding-types";
import {
  asThemeBuildOutputs,
  heldThemeBuildOutputFile,
  type ThemeBuildOutputFile,
  type ThemeBuildOutputsInput,
} from "../compiler/theme-build-outputs";
import {
  checkKeptWorkerSettings,
  declareNativeWranglerSiteBindings,
  normalizeWranglerEnvironments,
  refuseNativeBuild,
  type NativeBuildRefusal,
  type NativeBuildWarning,
  type NativeThemeArtifact,
} from "./cloudflare-native-build";
import {
  pagesRoutesToRunWorkerFirst,
  parsePagesRoutesJson,
  parseStaticHeadersFile,
  splitWorkerStaticRedirects,
} from "./pages-routing-config";
import { selectWranglerEnvironment } from "./wrangler-environment";
import { parseWranglerConfigFile } from "./wrangler-toml";

/**
 * Cloudflare Pages Functions support for Astro/static projects deployed on
 * Morph Workers using official `wrangler pages functions build`.
 *
 * Preserves original site layouts (`pages_build_output_dir`, `wrangler.toml`/
 * `.jsonc`/`.json`, `functions/**`, `_routes.json`, `_headers`, `_redirects`,
 * `env.preview`/`env.production` resource-only overrides) while enforcing:
 * - Strict site-binding admission (all resource IDs/dataset names dropped).
 * - Fail-closed protection on `/admin`, `/_admin`, `/internal` Functions that
 *   lack verified in-code JWT/Access/auth checks (plus optional
 *   `src/morph.access.json`).
 * - AST-based secret detection (`env.<NAME>`) surfaced as build warnings so
 *   operators know which site secrets to configure in Morph's vault.
 * - Zero silent downgrade to static HTML.
 */

export const PAGES_WORKER_OUTDIR = ".morph/pages-worker";
export const PAGES_WORKER_BUNDLE_PATH = `${PAGES_WORKER_OUTDIR}/index.js`;
export const PAGES_GENERATED_ROUTES_PATH = ".morph/pages-routes.json";
export const PAGES_META_PATH = ".morph/pages-functions.meta.json";
export const PAGES_ACCESS_CONFIG_PATH = "src/morph.access.json";

const ROOT_WRANGLER_FILES = ["wrangler.toml", "wrangler.jsonc", "wrangler.json"] as const;
const FUNCTION_FILE_RE = /^functions\/.+\.[cm]?[jt]s$/;
const ADMIN_ROUTE_PREFIXES = ["/admin", "/_admin", "/internal"] as const;

type SourceFile = Readonly<{ path: string; content: string }>;

export type PagesFunctionsMetadata = Readonly<{
  outputDir: string;
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  siteBindings: SiteBindingDeclaration;
  protectedRoutes: readonly PagesProtectedRoute[];
  detectedRuntimeSecrets: readonly string[];
  /** The Worker settings the project decides, as its config writes them. */
  settings?: Readonly<Record<string, unknown>>;
}>;

const PROJECT_SETTINGS = ["vars", "observability", "placement"] as const;

export type PagesFunctionsDetection =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "refused"; refusal: NativeBuildRefusal }>
  | Readonly<{
      kind: "pages-functions";
      configFile: string;
      metadata: PagesFunctionsMetadata;
      compileArgs: readonly string[];
      warnings: readonly NativeBuildWarning[];
    }>;

function normalizeOutputDir(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  if (cleaned === "" || cleaned === ".") return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p === ".morph" || p === ".wrangler" || p === "node_modules")) {
    return null;
  }
  return parts.join("/");
}

/**
 * Converts a Cloudflare Pages Function file path into its URL route prefix.
 * e.g. `functions/admin/stats.js` -> `/admin/stats`,
 *      `functions/api/[[catchall]].ts` -> `/api`.
 */
export function pagesFunctionPathToRoute(filePath: string): string | null {
  if (!FUNCTION_FILE_RE.test(filePath)) return null;
  const rel = filePath.slice("functions/".length).replace(/\.[cm]?[jt]s$/, "");
  const parts = rel.split("/");
  // Ignore `_middleware.*` and `_shared/**` helper modules.
  if (parts.some((part) => part.startsWith("_"))) return null;
  const cleaned: string[] = [];
  for (const part of parts) {
    if (part === "index") continue;
    if (/^\[\[.*\]\]$/.test(part) || /^\[.*\]$/.test(part)) break;
    cleaned.push(part);
  }
  return `/${cleaned.join("/")}`;
}

function isProtectedAdminRoute(route: string): boolean {
  const lower = route.toLowerCase();
  return ADMIN_ROUTE_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

/**
 * Lightweight AST walker over `@babel/parser` output. Never uses regex to
 * inspect JS/TS code for security checks or secret detection.
 */
function walkAst(node: unknown, visit: (n: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const candidate = node as Record<string, unknown>;
  if (typeof candidate.type === "string") {
    visit(candidate as unknown as Node);
  }
  for (const [key, value] of Object.entries(candidate)) {
    if (key === "loc" || key === "start" || key === "end" || key === "tokens" || key === "comments") {
      continue;
    }
    walkAst(value, visit);
  }
}

const AUTH_HEADER_TOKENS = new Set([
  "cf-access-jwt-assertion",
  "cf_authorization",
  "authorization",
]);

function hasInCodeAuthVerification(ast: Node): boolean {
  let checksHeader = false;
  let checksSignatureOrVerify = false;
  walkAst(ast, (node) => {
    if (node.type === "StringLiteral") {
      const lower = node.value.toLowerCase();
      if (AUTH_HEADER_TOKENS.has(lower)) checksHeader = true;
      if (lower.includes("cf-access-jwt-assertion") || lower.includes("cf_authorization")) {
        checksHeader = true;
      }
    }
    if (node.type === "Identifier") {
      const lower = node.name.toLowerCase();
      if (
        lower === "verify" ||
        lower === "jwtverify" ||
        lower === "verifyjwt" ||
        lower === "verifyaccess"
      ) {
        checksSignatureOrVerify = true;
      }
    }
    if (node.type === "MemberExpression" && node.property.type === "Identifier") {
      if (node.property.name === "verify") checksSignatureOrVerify = true;
    }
  });
  return checksHeader && checksSignatureOrVerify;
}

function collectEnvKeysFromAst(ast: Node, out: Set<string>): void {
  walkAst(ast, (node) => {
    // Direct `env.SECRET_NAME` member access
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.object.type === "Identifier" &&
      node.object.name === "env" &&
      node.property.type === "Identifier"
    ) {
      out.add(node.property.name);
      return;
    }
    // `const { A, B } = env` or `const { A, B } = context.env`
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "ObjectPattern" &&
      node.init &&
      ((node.init.type === "Identifier" && node.init.name === "env") ||
        (node.init.type === "MemberExpression" &&
          !node.init.computed &&
          node.init.property.type === "Identifier" &&
          node.init.property.name === "env"))
    ) {
      for (const prop of node.id.properties) {
        if (prop.type === "ObjectProperty" && prop.key.type === "Identifier") {
          out.add(prop.key.name);
        }
      }
    }
  });
}

function parseAccessConfig(
  files: readonly SourceFile[],
):
  | Readonly<{ ok: true; paths: readonly string[] }>
  | Readonly<{ ok: false; refusal: NativeBuildRefusal }> {
  const file = files.find((entry) => entry.path === PAGES_ACCESS_CONFIG_PATH);
  if (!file) return { ok: true, paths: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return {
      ok: false,
      refusal: refuseNativeBuild(
        "INVALID_ACCESS_CONFIG",
        `${PAGES_ACCESS_CONFIG_PATH} is not valid JSON.`,
      ),
    };
  }
  const paths =
    parsed && typeof parsed === "object" && "paths" in parsed
      ? (parsed as { paths: unknown }).paths
      : null;
  if (
    !Array.isArray(paths) ||
    paths.length > 64 ||
    paths.some(
      (p) =>
        typeof p !== "string" ||
        !p.startsWith("/") ||
        p.includes("..") ||
        !/^\/[A-Za-z0-9_.\-/]*$/.test(p),
    )
  ) {
    return {
      ok: false,
      refusal: refuseNativeBuild(
        "INVALID_ACCESS_CONFIG",
        `${PAGES_ACCESS_CONFIG_PATH} must contain { "paths": ["/prefix", ...] }.`,
      ),
    };
  }
  return { ok: true, paths: [...new Set(paths)].sort() };
}

export type PagesSecurityAudit = Readonly<{
  protectedRoutes: readonly PagesProtectedRoute[];
  detectedRuntimeSecrets: readonly string[];
  warnings: readonly NativeBuildWarning[];
}>;

/**
 * Inspects `functions/**` via `@babel/parser`:
 * 1. Identifies admin/internal routes lacking verified in-code auth/JWT checks
 *    (plus any explicit `src/morph.access.json` paths) so they fail closed.
 * 2. Surfaces undeclared `env.<NAME>` references as build warnings (never
 *    auto-injecting or exposing Morph's own secrets).
 */
export function auditPagesFunctionsSecurity(
  files: readonly SourceFile[],
  declaredEnvNames: ReadonlySet<string>,
  declaredAccessPaths: readonly string[] = [],
): PagesSecurityAudit {
  const protectedRoutes: PagesProtectedRoute[] = [];
  const seenProtected = new Set<string>();
  const envRefs = new Set<string>();
  const warnings: NativeBuildWarning[] = [];

  for (const path of declaredAccessPaths) {
    const key = path.toLowerCase();
    if (seenProtected.has(key)) continue;
    seenProtected.add(key);
    protectedRoutes.push({
      path,
      sourceFile: PAGES_ACCESS_CONFIG_PATH,
      reason: "declared-access-route",
    });
  }

  for (const file of files) {
    if (!FUNCTION_FILE_RE.test(file.path)) continue;
    let ast: Node | null = null;
    try {
      const parsed = parseJs(file.content, {
        sourceType: "unambiguous",
        plugins: [
          "typescript",
          "jsx",
          "importAttributes",
          "topLevelAwait",
        ],
      });
      ast = parsed.program;
    } catch {
      // Unparseable JS/TS in an admin route fails closed as protected.
      const route = pagesFunctionPathToRoute(file.path);
      if (route && isProtectedAdminRoute(route) && !seenProtected.has(route.toLowerCase())) {
        seenProtected.add(route.toLowerCase());
        protectedRoutes.push({
          path: route,
          sourceFile: file.path,
          reason: "unprotected-admin-function",
        });
        warnings.push({
          code: "PAGES_ACCESS_REQUIRED",
          path: file.path,
          message: `Route "${route}" (${file.path}) could not be statically audited for authentication and is blocked (403) until an Access policy or staff guard is configured.`,
        });
      }
      continue;
    }

    collectEnvKeysFromAst(ast, envRefs);

    const route = pagesFunctionPathToRoute(file.path);
    if (route && isProtectedAdminRoute(route) && !seenProtected.has(route.toLowerCase())) {
      if (!hasInCodeAuthVerification(ast)) {
        seenProtected.add(route.toLowerCase());
        protectedRoutes.push({
          path: route,
          sourceFile: file.path,
          reason: "unprotected-admin-function",
        });
        warnings.push({
          code: "PAGES_ACCESS_REQUIRED",
          path: file.path,
          message: `Route "${route}" (${file.path}) has no verified in-code JWT/Access authentication check. Morph will fail closed (403) until an Access policy or staff route guard is configured.`,
        });
      }
    }
  }

  const detectedRuntimeSecrets = [...envRefs]
    .filter(
      (name) =>
        !declaredEnvNames.has(name) &&
        name !== "ASSETS" &&
        !name.toUpperCase().startsWith("MORPH_") &&
        /^[A-Z][A-Z0-9_]*$/.test(name),
    )
    .sort();

  if (detectedRuntimeSecrets.length > 0) {
    warnings.push({
      code: "PAGES_UNDECLARED_SECRETS",
      message: `Pages Functions reference ${detectedRuntimeSecrets.join(", ")}. Configure these values in the site's secret vault or declare them under secrets.required in the Wrangler config; Morph never injects its own secrets.`,
    });
  }

  return {
    protectedRoutes,
    detectedRuntimeSecrets,
    warnings,
  };
}

/**
 * Builds the official `wrangler pages functions build` argument list.
 */
export function buildPagesFunctionsCompileArgs(
  compatibilityDate: string,
  compatibilityFlags: readonly string[],
): string[] {
  const args = [
    "pages",
    "functions",
    "build",
    "functions",
    "--outdir",
    PAGES_WORKER_OUTDIR,
    "--output-routes-path",
    PAGES_GENERATED_ROUTES_PATH,
    "--fallback-service",
    "ASSETS",
    "--compatibility-date",
    compatibilityDate,
  ];
  for (const flag of compatibilityFlags) {
    args.push("--compatibility-flag", flag);
  }
  return args;
}

/**
 * Detects and validates a Cloudflare Pages Functions project (root Wrangler
 * config with `pages_build_output_dir` + `functions/**`).
 */
export function detectPagesFunctionsProject(
  files: readonly SourceFile[],
): PagesFunctionsDetection {
  const hasFunctions = files.some((file) => FUNCTION_FILE_RE.test(file.path));
  if (!hasFunctions) return { kind: "none" };

  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const rootConfigs = ROOT_WRANGLER_FILES.filter((path) => byPath.has(path));
  if (rootConfigs.length === 0) return { kind: "none" };
  if (rootConfigs.length > 1) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `Multiple root Wrangler configs found (${rootConfigs.join(", ")}). Keep only one.`,
      ),
    };
  }

  const configFile = rootConfigs[0]!;
  let rawConfig: Record<string, unknown>;
  try {
    rawConfig = parseWranglerConfigFile(configFile, byPath.get(configFile)!);
  } catch (error) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `${configFile} could not be read (${error instanceof Error ? error.message : String(error)}).`,
      ),
    };
  }

  if (typeof rawConfig.pages_build_output_dir !== "string") {
    return { kind: "none" };
  }
  const outputDir = normalizeOutputDir(rawConfig.pages_build_output_dir);
  if (!outputDir) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `${configFile} sets pages_build_output_dir to an unsupported path (${JSON.stringify(rawConfig.pages_build_output_dir)}).`,
      ),
    };
  }

  // Validate compatibility_date.
  const compatibilityDate = rawConfig.compatibility_date;
  if (typeof compatibilityDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate)) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `${configFile} sets no valid compatibility_date ("YYYY-MM-DD").`,
      ),
    };
  }

  const rawFlags = rawConfig.compatibility_flags;
  if (
    rawFlags !== undefined &&
    (!Array.isArray(rawFlags) || !rawFlags.every((flag) => typeof flag === "string"))
  ) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(
        "NATIVE_WRANGLER_CONFIG",
        `${configFile} sets compatibility_flags to something other than a list of strings.`,
      ),
    };
  }
  const compatibilityFlags = rawFlags ? [...rawFlags] : [];

  // Normalize env.* blocks (allows resource-ID-only differences across preview/production).
  // A Pages project's production deployment is env.production, when it has one.
  const production = selectWranglerEnvironment(rawConfig, {
    file: configFile,
    pages: true,
  });
  if (!production.ok) return { kind: "refused", refusal: production };
  const envResult = normalizeWranglerEnvironments(production.config, configFile);
  if (!envResult.ok) {
    return { kind: "refused", refusal: envResult };
  }
  const normalized = envResult.config;

  // Reject unsupported non-site bindings before admitting site bindings.
  const allowedTopKeys = new Set<string>([
    "name",
    "$schema",
    "pages_build_output_dir",
    "compatibility_date",
    "compatibility_flags",
    "vars",
    "secrets",
    "observability",
    "placement",
    ...Object.keys({
      d1_databases: true,
      r2_buckets: true,
      kv_namespaces: true,
      analytics_engine_datasets: true,
      send_email: true,
      ratelimits: true,
    }),
    ...WRANGLER_ROUTING_KEYS,
  ]);
  for (const key of Object.keys(normalized)) {
    if (!allowedTopKeys.has(key) && !isWranglerSiteBindingKey(key)) {
      return {
        kind: "refused",
        refusal: refuseNativeBuild(
          "NATIVE_WRANGLER_SETTING_UNSUPPORTED",
          `${configFile} sets "${key}", which is not yet supported for Pages Functions builds.`,
        ),
      };
    }
  }

  const refusedSetting = checkKeptWorkerSettings(normalized, configFile);
  if (refusedSetting) return { kind: "refused", refusal: refusedSetting };

  const site = declareNativeWranglerSiteBindings(normalized, configFile);
  if (!site.ok) {
    return {
      kind: "refused",
      refusal: refuseNativeBuild(site.code, site.message.slice(site.code.length + 2)),
    };
  }

  const accessConfig = parseAccessConfig(files);
  if (!accessConfig.ok) {
    return { kind: "refused", refusal: accessConfig.refusal };
  }

  const declaredEnvNames = new Set<string>([
    ...site.declaration.bindings.map((b) => b.name),
    ...site.declaration.secrets.map((s) => s.name),
    ...(normalized.vars && typeof normalized.vars === "object"
      ? Object.keys(normalized.vars as Record<string, unknown>)
      : []),
  ]);
  const audit = auditPagesFunctionsSecurity(
    files,
    declaredEnvNames,
    accessConfig.paths,
  );

  const warnings: NativeBuildWarning[] = [
    ...(production.notice ? [production.notice] : []), ...envResult.notices,
    ...site.notices.map((notice) => ({ ...notice, path: configFile })),
    ...audit.warnings,
  ];

  // Validate authored public/_routes.json, public/_headers, public/_redirects early.
  if (byPath.has("public/_routes.json")) {
    const parsed = parsePagesRoutesJson(byPath.get("public/_routes.json")!);
    if (!parsed.ok) {
      return { kind: "refused", refusal: refuseNativeBuild(parsed.code, parsed.message.slice(parsed.code.length + 2)) };
    }
  }
  if (byPath.has("public/_headers")) {
    const parsed = parseStaticHeadersFile(byPath.get("public/_headers")!);
    if (!parsed.ok) {
      return { kind: "refused", refusal: refuseNativeBuild(parsed.code, parsed.message.slice(parsed.code.length + 2)) };
    }
  }
  if (byPath.has("public/_redirects")) {
    const parsed = splitWorkerStaticRedirects(byPath.get("public/_redirects")!);
    if (!parsed.ok) {
      return { kind: "refused", refusal: refuseNativeBuild(parsed.code, parsed.message.slice(parsed.code.length + 2)) };
    }
  }

  return {
    kind: "pages-functions",
    configFile,
    metadata: {
      outputDir,
      compatibilityDate,
      compatibilityFlags,
      siteBindings: site.declaration,
      protectedRoutes: audit.protectedRoutes,
      detectedRuntimeSecrets: audit.detectedRuntimeSecrets,
      settings: Object.fromEntries(
        PROJECT_SETTINGS.flatMap((key) =>
          normalized[key] === undefined ? [] : [[key, normalized[key]]],
        ),
      ),
    },
    compileArgs: buildPagesFunctionsCompileArgs(compatibilityDate, compatibilityFlags),
    warnings,
  };
}

const EXCLUDED_STATIC_CONFIG_NAMES = new Set([
  "_headers",
  "_redirects",
  "_routes.json",
  "_worker.js",
  "wrangler.json",
  "wrangler.jsonc",
  "wrangler.toml",
  ".dev.vars",
  ".assetsignore",
]);

/**
 * Collects a compiled Pages Functions Worker + static output directory into
 * Morph's canonical `NativeThemeArtifact` layout (`runtime/server/`,
 * `runtime/client/`).
 */
export async function collectPagesFunctionsArtifact(
  input: ThemeBuildOutputsInput,
  metadata: PagesFunctionsMetadata,
  sources: readonly SourceFile[],
): Promise<NativeThemeArtifact> {
  const outputs = asThemeBuildOutputs(input);
  const compiledWorker = await outputs.readText(PAGES_WORKER_BUNDLE_PATH);
  if (compiledWorker === undefined) {
    throw new Error(
      `NATIVE_ARTIFACT_INCOMPLETE: Pages Functions bundle missing (${PAGES_WORKER_BUNDLE_PATH}).`,
    );
  }

  const outputDir = metadata.outputDir;
  const distClientPrefix = `${outputDir}/client/`;
  const distPrefix = `${outputDir}/`;
  const hasDistClient = [...outputs.values()].some((file) =>
    file.path.startsWith(distClientPrefix),
  );
  const clientPrefix = hasDistClient ? distClientPrefix : distPrefix;

  const files = new Map<string, ThemeBuildOutputFile>();
  const bySourcePath = new Map(sources.map((file) => [file.path, file.content]));

  for (const file of outputs.values()) {
    if (!file.path.startsWith(clientPrefix)) continue;
    const rel = file.path.slice(clientPrefix.length);
    if (rel === "" || rel.startsWith(".wrangler/") || rel.startsWith(".morph/")) continue;
    if (EXCLUDED_STATIC_CONFIG_NAMES.has(rel)) continue;
    files.set(`runtime/client/${rel}`, file);
  }
  if (![...files.keys()].some((path) => path.startsWith("runtime/client/"))) {
    throw new Error(
      `NATIVE_ARTIFACT_INCOMPLETE: Pages Functions output directory "${clientPrefix}" has no static assets.`,
    );
  }

  // Prefer post-build generated configs in outputDir, then public/, then Wrangler's generated routes.
  const routesRaw =
    (await outputs.readText(`${clientPrefix}_routes.json`)) ??
    (await outputs.readText(`${distPrefix}_routes.json`)) ??
    bySourcePath.get("public/_routes.json") ??
    (await outputs.readText(PAGES_GENERATED_ROUTES_PATH));
  let runWorkerFirst: string[] | undefined;
  if (routesRaw !== undefined) {
    const parsedRoutes = parsePagesRoutesJson(routesRaw);
    if (!parsedRoutes.ok) throw new Error(parsedRoutes.message);
    runWorkerFirst = pagesRoutesToRunWorkerFirst(parsedRoutes.value);
  }

  const headersRaw =
    (await outputs.readText(`${clientPrefix}_headers`)) ??
    (await outputs.readText(`${distPrefix}_headers`)) ??
    bySourcePath.get("public/_headers");
  let staticHeaders: string | undefined;
  if (headersRaw !== undefined && headersRaw.trim() !== "") {
    const parsedHeaders = parseStaticHeadersFile(headersRaw);
    if (!parsedHeaders.ok) throw new Error(parsedHeaders.message);
    staticHeaders = headersRaw;
  }

  const redirectsRaw =
    (await outputs.readText(`${clientPrefix}_redirects`)) ??
    (await outputs.readText(`${distPrefix}_redirects`)) ??
    bySourcePath.get("public/_redirects");
  let staticRedirects: string | undefined;
  let notFoundHandling: "404-page" | undefined;
  if (redirectsRaw !== undefined && redirectsRaw.trim() !== "") {
    const split = splitWorkerStaticRedirects(redirectsRaw);
    if (!split.ok) throw new Error(split.message);
    staticRedirects = split.value.workerRedirects;
    notFoundHandling = split.value.notFoundHandling;
    if (notFoundHandling === "404-page" && !files.has("runtime/client/404.html")) {
      throw new Error(
        'NATIVE_ARTIFACT_INCOMPLETE: _redirects declares "/* /404.html 404" but no 404.html exists in the static output.',
      );
    }
  }

  // Enforce fail-closed protection inside the Worker entry itself when any
  // admin/internal/Access route lacks verified in-code authentication.
  const protectedRoutes = metadata.protectedRoutes;
  if (!isValidPagesProtectedRoutes(protectedRoutes)) {
    throw new Error("INVALID_PROTECTED_ROUTES: protectedRoutes metadata is invalid.");
  }

  const compiledOutputFile = outputs.get(PAGES_WORKER_BUNDLE_PATH)!;
  if (protectedRoutes.length > 0) {
    files.set("runtime/server/pages-functions-entry.mjs", compiledOutputFile);
    files.set(
      "runtime/server/entry.mjs",
      heldThemeBuildOutputFile(
        "runtime/server/entry.mjs",
        wrapPagesWorkerWithAccessGuard("pages-functions-entry.mjs", protectedRoutes),
      ),
    );
  } else {
    files.set("runtime/server/entry.mjs", compiledOutputFile);
  }

  // Preserve any extra chunks Wrangler emitted beside index.js.
  for (const file of outputs.values()) {
    if (!file.path.startsWith(`${PAGES_WORKER_OUTDIR}/`)) continue;
    const rel = file.path.slice(PAGES_WORKER_OUTDIR.length + 1);
    if (rel === "index.js" || rel.endsWith(".map")) continue;
    files.set(`runtime/server/${rel}`, file);
  }

  // Emitted Worker config carries NO raw bindings (Morph injects isolated
  // bindings from `siteBindings` at deploy / local preview time).
  const emittedWorkerConfig = {
    ...metadata.settings,
    main: "entry.mjs",
    compatibility_date: metadata.compatibilityDate,
    compatibility_flags: [...metadata.compatibilityFlags],
    assets: {
      directory: "../client",
      binding: "ASSETS",
      ...(notFoundHandling ? { not_found_handling: notFoundHandling } : {}),
      ...(runWorkerFirst ? { run_worker_first: runWorkerFirst } : {}),
    },
  };
  files.set(
    "runtime/server/wrangler.json",
    heldThemeBuildOutputFile(
      "runtime/server/wrangler.json",
      `${JSON.stringify(emittedWorkerConfig, null, 2)}\n`,
    ),
  );

  const metaOut: Record<string, unknown> = {
    siteBindings: metadata.siteBindings,
    ...(runWorkerFirst ? { runWorkerFirst } : {}),
    ...(staticHeaders !== undefined ? { staticHeaders } : {}),
    ...(staticRedirects !== undefined ? { staticRedirects } : {}),
    ...(notFoundHandling !== undefined ? { notFoundHandling } : {}),
    ...(protectedRoutes.length > 0 ? { protectedRoutes } : {}),
  };

  return {
    files,
    workerEntry: "runtime/server/entry.mjs",
    clientAssetsDirectory: "runtime/client",
    sourceDirectories: { server: PAGES_WORKER_OUTDIR, client: clientPrefix.replace(/\/$/, "") },
    metadata: metaOut,
  };
}
