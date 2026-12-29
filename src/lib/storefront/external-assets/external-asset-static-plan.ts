import {
  ASTRO_CONFIG_RE,
  FONTSOURCE_CATALOG_URL,
  FONTSOURCE_CDN_ORIGIN,
  GOOGLE_FONTS_CATALOG_URL,
  GOOGLE_FONTS_CSS_ORIGIN,
  GOOGLE_FONTS_FILE_ORIGIN,
  INFER_REMOTE_IMAGE_RE,
  REMOTE_FONT_CONFIG_RE,
  REMOTE_IMAGE_CONFIG_RE,
  buildFontsourceMetadataUrls,
  buildGoogleFontsCss2UrlsFromConfig,
  classifyExternalUrlCategory,
  parseFontsourceSpecsFromConfig,
  recognizeStartFontAssetScript,
} from "./external-asset-demand-contract";
import {
  canonicalExternalAssetKey,
  redactExternalAssetUrlForLog,
  validateExternalAssetUrl,
  type ExternalAssetKind,
  type ThemeExternalAssetManifestEntry,
} from "./external-asset-types";

/**
 * Pure, browser-and-Worker-safe static analyzer for build-time external assets
 * (Option A1).
 *
 * Distinguishes:
 * - Build-time external assets that Astro / Vite / font pipelines must read
 *   during build (e.g., `<Image>`, `<Picture>`, `getImage()`, `inferSize`,
 *   `fontProviders.google()`, or explicit Google Fonts CSS2 URLs inside a
 *   `package.json`-referenced prebuild script), vs.
 * - Ordinary browser-runtime `<img src="https://...">` or CSS
 *   `background-image: url(https://...)`, which are left untouched.
 *
 * Zero Node imports, zero network calls, zero R2 ops, zero build container
 * launches. Never treats `astro.config` `image.domains` as platform
 * authorization — every origin still requires explicit user confirmation and
 * server-side safety verification.
 */

export type StaticExternalAssetSourceFile = Readonly<{
  path: string;
  content: string;
}>;

export type ExternalAssetPurpose =
  | "image-optimization"
  | "image-dimensions"
  | "web-font"
  | "font-catalog";

export type StaticExternalAssetCandidate = Readonly<{
  url: string;
  redactedUrl: string;
  origin: string;
  kind: ExternalAssetKind;
  purpose: ExternalAssetPurpose;
  sourcePath: string;
  varyUserAgent?: string;
  cached: boolean;
  cachedDigest?: string;
  cachedSizeBytes?: number;
}>;

export type ExternalAssetOriginSummary = Readonly<{
  origin: string;
  hostname: string;
  purposes: ExternalAssetPurpose[];
  assetCount: number;
  cachedCount: number;
  newCount: number;
  knownBytes: number;
  estimatedAddedBytes: number;
  /** Companion origin required at acquisition time (e.g. fonts.gstatic.com for Google Fonts CSS). */
  companion?: boolean;
  sampleRedactedUrls: string[];
}>;

export type ExternalAssetWarning = Readonly<{
  sourcePath: string;
  redactedUrl: string;
  reason: string;
}>;

export type StaticExternalAssetPlan = Readonly<{
  hasDemand: boolean;
  status: "none" | "cached" | "needs_confirmation";
  reasons: string[];
  /** Explicit URL candidates that can be fetched directly (excludes companion-only origins). */
  candidates: StaticExternalAssetCandidate[];
  /** Grouped origin summaries shown in the single confirmation dialog. */
  origins: ExternalAssetOriginSummary[];
  /** All origins (including companion origins such as fonts.gstatic.com) required for approval. */
  requiredOrigins: string[];
  cachedCount: number;
  newCount: number;
  totalCachedBytes: number;
  estimatedAddedBytes: number;
  warnings: ExternalAssetWarning[];
  optionalEmbeds?: readonly Readonly<{
    sourcePath: string;
    redactedUrl: string;
    reason: string;
  }>[];
  precheckMs: number;
}>;

const ASTRO_ASSETS_IMPORT_RE =
  /from\s+["']astro:assets["']|\bimport\s*\(\s*["']astro:assets["']\s*\)/;
const CODE_FILE_RE = /\.(?:astro|tsx|ts|jsx|js|mjs|mts)$/i;
const CONTENT_FILE_RE = /\.(?:mdx|md)$/i;
const HTTPS_URL_RE = /https:\/\/[^\s"'`<>()[\]{},;]+/g;
const MARKDOWN_IMG_URL_RE = /!\[[^\]]*]\(\s*(https:\/\/[^)\s]+)\s*\)/g;
const FRONTMATTER_IMAGE_RE =
  /^\s*(?:image|heroImage|cover|coverImage|ogImage|thumbnail|banner)\s*:\s*['"]?(https:\/\/[^\s'"]+)['"]?/gm;

const ESTIMATED_IMAGE_BYTES = 120 * 1024;
const ESTIMATED_FONT_BYTES = 80 * 1024;
const ESTIMATED_FONT_CSS_BYTES = 8 * 1024;
const ESTIMATED_FONT_CATALOG_BYTES = 2 * 1024 * 1024;
const ENTRYPOINT_FILE_RE =
  /(?:^|\/)src\/(?:pages\/|middleware\.[cm]?[jt]s$|actions\/)/;
const UNPIC_IMPORT_RE =
  /from\s+["'](?:@unpic\/core|unpic)["']|\bimport\s*\(\s*["'](?:@unpic\/core|unpic)["']\s*\)/;
/**
 * Standard CDN hosts rewritten at runtime into plain `<img>` URLs by `unpic`.
 * Kept conservative (`cdn.pixabay.com` is intentionally excluded because `unpic`
 * does not detect it and it falls through to Astro's build-time optimizer).
 */
const UNPIC_RUNTIME_CDN_HOSTS = new Set<string>([
  "images.unsplash.com",
  "res.cloudinary.com",
  "images.pexels.com",
  "images.ctfassets.net",
  "cdn.sanity.io",
  "ik.imagekit.io",
  "media.graphassets.com",
  "images.prismic.io",
  "ucarecdn.com",
  "cdn.shopify.com",
  "imagedelivery.net",
]);
const MAX_GRAPH_PASSES = 6;
const MAX_SCANNED_CANDIDATES = 200;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function estimateBytesForKind(kind: ExternalAssetKind): number {
  switch (kind) {
    case "image":
      return ESTIMATED_IMAGE_BYTES;
    case "font":
      return ESTIMATED_FONT_BYTES;
    case "font-stylesheet":
      return ESTIMATED_FONT_CSS_BYTES;
    case "font-metadata":
      return ESTIMATED_FONT_CATALOG_BYTES;
  }
}

function cleanExtractedUrl(raw: string): string {
  return raw.replace(/[\\.,;:!?]+$/, "");
}

function detectStartBuildFontScript(
  files: readonly StaticExternalAssetSourceFile[],
): string | null {
  return recognizeStartFontAssetScript(files) ?? null;
}

function parseConfiguredImageHosts(configSource: string): {
  hostnames: Set<string>;
  hasRemotePatterns: boolean;
} {
  const hostnames = new Set<string>();
  const domainsMatch = /\bdomains\s*:\s*\[([\s\S]*?)\]/.exec(configSource);
  if (domainsMatch?.[1]) {
    const strRe = /["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = strRe.exec(domainsMatch[1])) !== null) {
      const host = m[1]!.trim().toLowerCase();
      if (host) hostnames.add(host);
    }
  }
  const remotePatternsMatch = /\bremotePatterns\s*:\s*\[([\s\S]*?)\]/.exec(
    configSource,
  );
  let hasRemotePatterns = false;
  if (remotePatternsMatch?.[1]) {
    hasRemotePatterns = true;
    const hostRe = /\bhostname\s*:\s*["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = hostRe.exec(remotePatternsMatch[1])) !== null) {
      const host = m[1]!.trim().toLowerCase();
      if (host && !host.includes("*")) hostnames.add(host);
    }
  }
  return { hostnames, hasRemotePatterns };
}

function matchesConfiguredImageHost(
  hostname: string,
  configured: ReadonlySet<string>,
  hasWildcardPattern: boolean,
): boolean {
  const lower = hostname.toLowerCase();
  if (configured.size === 0) return hasWildcardPattern;
  if (configured.has(lower)) return true;
  // Ignore obvious non-image hosts when scanning Astro docs/links.
  return false;
}

function extractGoogleFontCssUrls(configSource: string): string[] {
  return buildGoogleFontsCss2UrlsFromConfig(configSource);
}

function parseTsconfigAliases(
  files: readonly StaticExternalAssetSourceFile[],
): Array<{ prefix: string; target: string }> {
  const out: Array<{ prefix: string; target: string }> = [];
  const tsconfig = files.find((f) => f.path === "tsconfig.json");
  if (tsconfig) {
    // String-aware JSONC comment stripper so `"@/*": ["./src/*"]` is preserved!
    const stripped = tsconfig.content.replace(
      /"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      (match) => (match.startsWith('"') ? match : ""),
    );
    try {
      const parsed = JSON.parse(stripped) as {
        compilerOptions?: {
          baseUrl?: string;
          paths?: Record<string, string[]>;
        };
      };
      const baseUrl = (parsed.compilerOptions?.baseUrl ?? ".")
        .replace(/^\.\//, "")
        .replace(/\/+$/, "");
      const paths = parsed.compilerOptions?.paths ?? {};
      for (const [alias, targets] of Object.entries(paths)) {
        const first = targets?.[0];
        if (!first) continue;
        if (alias.endsWith("/*") && first.endsWith("/*")) {
          const prefix = alias.slice(0, -1);
          const target = first.slice(0, -1).replace(/^\.\//, "");
          out.push({
            prefix,
            target: baseUrl && baseUrl !== "." ? `${baseUrl}/${target}` : target,
          });
        }
      }
    } catch {
      // Fall through to vite.resolve.alias parsing.
    }
  }
  // Also parse simple string aliases in astro.config / vite.config (e.g. `'~': path.resolve(__dirname, './src')`).
  for (const file of files) {
    if (!ASTRO_CONFIG_RE.test(file.path) && !/^vite\.config\.(?:mjs|js|ts|mts)$/.test(file.path)) {
      continue;
    }
    const aliasBlock = /\balias\s*:\s*\{([\s\S]*?)\}/.exec(file.content);
    if (!aliasBlock?.[1]) continue;
    const entryRe =
      /["']([^"']+)["']\s*:\s*(?:path\.resolve\([^,]+,\s*["']([^"']+)["']\)|["']([^"']+)["'])/g;
    let m: RegExpExecArray | null;
    while ((m = entryRe.exec(aliasBlock[1])) !== null) {
      const key = m[1]!;
      const rawTarget = (m[2] ?? m[3] ?? "").replace(/^\.\//, "").replace(/\/+$/, "");
      if (!key || !rawTarget) continue;
      out.push({
        prefix: key.endsWith("/") ? key : `${key}/`,
        target: `${rawTarget}/`,
      });
    }
  }
  return out;
}

function dirnamePosix(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(0, idx) : "";
}

function normalizePosix(p: string): string {
  const parts = p.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function resolveImportToFile(
  specifier: string,
  fromPath: string,
  filePaths: ReadonlySet<string>,
  aliases: readonly { prefix: string; target: string }[],
): string | null {
  let candidateBase: string | null = null;
  if (specifier.startsWith(".")) {
    const dir = dirnamePosix(fromPath);
    candidateBase = normalizePosix(dir ? `${dir}/${specifier}` : specifier);
  } else {
    for (const alias of aliases) {
      if (specifier.startsWith(alias.prefix)) {
        candidateBase = normalizePosix(
          `${alias.target}${specifier.slice(alias.prefix.length)}`,
        );
        break;
      }
    }
  }
  if (!candidateBase) return null;
  const tries = [
    candidateBase,
    `${candidateBase}.astro`,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}.js`,
    `${candidateBase}.jsx`,
    `${candidateBase}.mjs`,
    `${candidateBase}.mts`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.tsx`,
    `${candidateBase}/index.astro`,
    `${candidateBase}/index.js`,
  ];
  for (const t of tries) {
    if (filePaths.has(t)) return t;
  }
  return null;
}

function extractImports(source: string): string[] {
  if (!source.includes("from") && !source.includes("import")) return [];
  const specs: string[] = [];
  const fromRe = /\bfrom\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(source)) !== null) {
    specs.push(m[1]!);
  }
  if (source.includes("import")) {
    const dynRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
    while ((m = dynRe.exec(source)) !== null) {
      specs.push(m[1]!);
    }
    const sideEffectRe = /^\s*import\s+["']([^"']+)["']/gm;
    while ((m = sideEffectRe.exec(source)) !== null) {
      specs.push(m[1]!);
    }
  }
  return specs;
}

/**
 * Extracts imported binding names per module specifier so reverse reachability
 * from shared helper modules (e.g. `src/utils/images.ts` exporting both
 * `findImage` and `getImage`-backed `adaptOpenGraphImages`) only climbs edges
 * that actually import a `getImage()`-calling export.
 */
function extractImportedBindingsBySpecifier(
  source: string,
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const ensure = (spec: string) => {
    let set = map.get(spec);
    if (!set) {
      set = new Set();
      map.set(spec, set);
    }
    return set;
  };
  const clauseRe =
    /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = clauseRe.exec(source)) !== null) {
    const clause = m[1]!.trim();
    const spec = m[2]!;
    if (!clause || clause.includes("\n\n")) continue;
    const set = ensure(spec);
    if (/\*\s+as\s+/.test(clause)) {
      set.add("*");
      continue;
    }
    const namedMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (namedMatch?.[1]) {
      for (const raw of namedMatch[1].split(",")) {
        const cleaned = raw.replace(/\btype\s+/, "").trim();
        if (!cleaned) continue;
        const imported = cleaned.split(/\s+as\s+/)[0]!.trim();
        if (imported) set.add(imported);
      }
      const beforeBrace = clause.slice(0, namedMatch.index).replace(/,\s*$/, "").trim();
      if (beforeBrace) set.add("default");
    } else {
      set.add("default");
    }
  }
  const dynRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = dynRe.exec(source)) !== null) {
    ensure(m[1]!).add("*");
  }
  return map;
}

/**
 * Finds exported symbols inside a helper module whose body invokes `getImage(`.
 * Uses brace-depth scanning so sibling non-`getImage` exports (like `findImage`)
 * do not falsely taint callers that only resolve URLs for `unpic`.
 */
function findExportsCallingGetImage(source: string): Set<string> | null {
  if (!/\bgetImage\s*\(/.test(source)) return null;
  const out = new Set<string>();
  const declRe =
    /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(source)) !== null) {
    const name = m[1]!;
    const afterDecl = m.index + m[0].length;
    // Find the start of the function/initializer body (either `=` or `(` then `{`).
    let pos = afterDecl;
    let parenDepth = 0;
    let bodyStart = -1;
    let bodyEnd = source.length;
    while (pos < source.length) {
      const ch = source[pos]!;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "{" && parenDepth === 0) {
        bodyStart = pos;
        break;
      } else if (ch === ";" && parenDepth === 0) {
        bodyEnd = pos;
        break;
      }
      pos += 1;
    }
    if (bodyStart >= 0) {
      let depth = 0;
      for (let i = bodyStart; i < source.length; i += 1) {
        const ch = source[i]!;
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            bodyEnd = i + 1;
            break;
          }
        }
      }
      const body = source.slice(bodyStart, bodyEnd);
      if (/\bgetImage\s*\(/.test(body)) out.add(name);
    } else {
      const stmt = source.slice(afterDecl, bodyEnd);
      if (/\bgetImage\s*\(/.test(stmt)) out.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(source)) {
    const defIdx = source.search(/\bexport\s+default\b/);
    if (defIdx >= 0 && /\bgetImage\s*\(/.test(source.slice(defIdx))) {
      out.add("default");
    }
  }
  return out.size > 0 ? out : null;
}

/**
 * Returns true when an Astro file's `<Image>` / `<Picture>` tags exclusively
 * bind `src={...}` to:
 * - a static local image ESM import (`import hero from './hero.avif'`), or
 * - a typed `CollectionEntry<...>` / `ImageMetadata` prop (e.g.
 *   `product: CollectionEntry<'products'>` -> `src={product.data.main.imgCard}`),
 * with no `inferSize`, `getImage()`, or literal remote URL. Such components
 * render local assets and must NOT pull unrelated remote URL arrays from their
 * parent views.
 */
function isLocalOnlyAstroImageComponent(source: string): boolean {
  if (
    INFER_REMOTE_IMAGE_RE.test(source) ||
    /\bgetImage\s*\(/.test(source) ||
    /https:\/\//.test(source)
  ) {
    return false;
  }
  const localImports = new Set<string>();
  const imgImportRe =
    /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+["'][^"']+\.(?:avif|webp|png|jpe?g|gif|svg|bmp|tiff?)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = imgImportRe.exec(source)) !== null) {
    localImports.add(m[1]!);
  }
  const typedLocalProps = new Set<string>();
  const propRe =
    /\b([A-Za-z_$][\w$]*)\s*\??:\s*(?:CollectionEntry\s*<|ImageMetadata\b)/g;
  while ((m = propRe.exec(source)) !== null) {
    typedLocalProps.add(m[1]!);
  }
  if (localImports.size === 0 && typedLocalProps.size === 0) return false;
  const tagSrcRe = /<(?:Image|Picture|AstroImage)\b[^>]*?\bsrc\s*=\s*\{([^}]+)\}/g;
  let seen = 0;
  while ((m = tagSrcRe.exec(source)) !== null) {
    seen += 1;
    const expr = m[1]!.trim();
    if (localImports.has(expr)) continue;
    const root = /^([A-Za-z_$][\w$]*)(?:\.|$)/.exec(expr)?.[1];
    if (!root || (!localImports.has(root) && !typedLocalProps.has(root))) {
      return false;
    }
  }
  return seen > 0;
}

/**
 * Finds local props passed into components that directly render `astro:assets`
 * `<Image>`/`<Picture>`/`getImage()`/`inferSize`, so URL arrays defined in
 * parent views/data modules are included ONLY when they are:
 * - reachable from project entrypoints (`src/pages/**`, `src/middleware.*`,
 *   `src/actions/**`) when entrypoints are present, and
 * - actually feeding a build-time image component (excluding plain `<img>`
 *   sibling branches and `CollectionEntry`-only local card components).
 *
 * Also tracks `unpic`-delegated image wrappers so CDN URLs rewritten to plain
 * runtime `<img>` tags are skipped on code files that only reach `astro:assets`
 * through that wrapper (while preserving `getImage()` / content OG covers).
 */
function findAstroImageRelevantFiles(
  files: readonly StaticExternalAssetSourceFile[],
): {
  directImageFiles: Set<string>;
  relevantFiles: Set<string>;
  unpicOnlyFiles: Set<string>;
  hasInferSize: boolean;
  hasGetImage: boolean;
  hasUnpicWrapper: boolean;
} {
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const filePaths = new Set(fileByPath.keys());
  const aliases = parseTsconfigAliases(files);

  const directImageFiles = new Set<string>();
  const directNonUnpicImageFiles = new Set<string>();
  const inferSizeFiles = new Set<string>();
  const unpicWrapperFiles = new Set<string>();
  const callersByTarget = new Map<string, Set<string>>();
  const importsByFile = new Map<string, string[]>();
  const bindingsByFileTarget = new Map<string, Map<string, Set<string>>>();
  const getImageExportsByFile = new Map<string, Set<string>>();
  const entrypoints: string[] = [];
  let hasInferSize = false;
  let hasGetImage = false;

  for (const file of files) {
    if (!CODE_FILE_RE.test(file.path)) continue;
    if (ENTRYPOINT_FILE_RE.test(file.path)) {
      entrypoints.push(file.path);
    }
    const usesUnpic =
      UNPIC_IMPORT_RE.test(file.content) &&
      /<img\b/i.test(file.content) &&
      ASTRO_ASSETS_IMPORT_RE.test(file.content);
    if (usesUnpic) {
      unpicWrapperFiles.add(file.path);
    }
    const fileHasInfer = INFER_REMOTE_IMAGE_RE.test(file.content);
    const fileHasGetImage = /\bgetImage\s*\(/.test(file.content);
    if (fileHasInfer) {
      hasInferSize = true;
      directImageFiles.add(file.path);
      inferSizeFiles.add(file.path);
    }
    if (
      ASTRO_ASSETS_IMPORT_RE.test(file.content) &&
      (/\b(?:Image|Picture|getImage)\b/.test(file.content) || fileHasInfer)
    ) {
      if (fileHasGetImage) {
        hasGetImage = true;
        if (!file.path.endsWith(".astro")) {
          const exported = findExportsCallingGetImage(file.content);
          if (exported) getImageExportsByFile.set(file.path, exported);
        }
      }
      // Only treat as remote-image consumer when the file references a prop,
      // string URL, inferSize, or dynamic src (not purely static local imports
      // or CollectionEntry/ImageMetadata-only local image cards).
      if (
        (fileHasGetImage ||
          fileHasInfer ||
          /src\s*=\s*\{/.test(file.content)) &&
        !isLocalOnlyAstroImageComponent(file.content)
      ) {
        directImageFiles.add(file.path);
        if (!usesUnpic) {
          directNonUnpicImageFiles.add(file.path);
        }
      }
    }
    const resolved: string[] = [];
    const targetBindings = new Map<string, Set<string>>();
    const bindingsBySpec = extractImportedBindingsBySpecifier(file.content);
    for (const spec of extractImports(file.content)) {
      const target = resolveImportToFile(spec, file.path, filePaths, aliases);
      if (!target) continue;
      resolved.push(target);
      const specBindings = bindingsBySpec.get(spec);
      if (specBindings) {
        let existing = targetBindings.get(target);
        if (!existing) {
          existing = new Set();
          targetBindings.set(target, existing);
        }
        for (const b of specBindings) existing.add(b);
      }
      let callers = callersByTarget.get(target);
      if (!callers) {
        callers = new Set();
        callersByTarget.set(target, callers);
      }
      callers.add(file.path);
    }
    importsByFile.set(file.path, resolved);
    if (targetBindings.size > 0) {
      bindingsByFileTarget.set(file.path, targetBindings);
    }
  }

  // An `inferSize` caller that only imports an `unpic` wrapper (and not
  // `astro:assets` directly) still rewrites `unpic`-handled CDN hosts to plain
  // runtime <img> URLs — only mark it non-`unpic` if it directly uses
  // `astro:assets` or does not route through an `unpic` wrapper.
  for (const inferFile of inferSizeFiles) {
    const content = fileByPath.get(inferFile)?.content ?? "";
    const imported = importsByFile.get(inferFile) ?? [];
    const routesThroughUnpicWrapper =
      !ASTRO_ASSETS_IMPORT_RE.test(content) &&
      imported.some((dep) => unpicWrapperFiles.has(dep));
    if (!routesThroughUnpicWrapper && !unpicWrapperFiles.has(inferFile)) {
      directNonUnpicImageFiles.add(inferFile);
    }
  }

  // Forward reachability from entrypoints so unused optional components
  // (e.g. unmounted alternative navbars and their data modules) are pruned.
  // Synthetic unit tests with zero `src/pages/**` entrypoints keep all files.
  const reachableFiles = new Set<string>();
  const useReachability = entrypoints.length > 0;
  if (useReachability) {
    const queue = [...entrypoints];
    for (const ep of queue) reachableFiles.add(ep);
    for (const file of files) {
      if (
        ASTRO_CONFIG_RE.test(file.path) ||
        /^src\/content(?:\.config|\/config)\.[cm]?[jt]s$/.test(file.path)
      ) {
        if (!reachableFiles.has(file.path)) {
          reachableFiles.add(file.path);
          queue.push(file.path);
        }
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const dep of importsByFile.get(cur) ?? []) {
        if (!reachableFiles.has(dep)) {
          reachableFiles.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  const isReachable = (p: string) => !useReachability || reachableFiles.has(p);

  // Track files that only serve plain <img> (never importing astro:assets).
  const plainImgOnlyFiles = new Set<string>();
  for (const file of files) {
    if (!file.path.endsWith(".astro")) continue;
    if (directImageFiles.has(file.path)) continue;
    if (/<img\b/i.test(file.content)) {
      const imported = importsByFile.get(file.path) ?? [];
      if (!imported.some((t) => directImageFiles.has(t))) {
        plainImgOnlyFiles.add(file.path);
      }
    }
  }

  const walkCallers = (
    seeds: ReadonlySet<string>,
    blocked?: ReadonlySet<string>,
    respectGetImageExports?: boolean,
  ): Set<string> => {
    const visited = new Set<string>();
    let frontier = new Set<string>();
    for (const seed of seeds) {
      if (!isReachable(seed)) continue;
      visited.add(seed);
      frontier.add(seed);
    }
    for (let pass = 0; pass < MAX_GRAPH_PASSES && frontier.size > 0; pass += 1) {
      const next = new Set<string>();
      for (const node of frontier) {
        const callers = callersByTarget.get(node);
        if (!callers) continue;
        const getImageExports = respectGetImageExports
          ? getImageExportsByFile.get(node)
          : undefined;
        for (const caller of callers) {
          if (!isReachable(caller)) continue;
          if (blocked?.has(caller)) continue;
          if (visited.has(caller) || plainImgOnlyFiles.has(caller)) {
            continue;
          }
          // Stop climbing helper modules across named imports that never call getImage().
          if (getImageExports) {
            const imported = bindingsByFileTarget.get(caller)?.get(node);
            if (
              imported &&
              !imported.has("*") &&
              ![...imported].some((b) => getImageExports.has(b))
            ) {
              continue;
            }
          }
          // Stop climbing at layout shells (they wrap page slots and never pass
          // page-level image arrays down into leaf <Image> components).
          if (/(?:^|\/)layouts\//.test(caller)) {
            continue;
          }
          if (CODE_FILE_RE.test(caller)) {
            visited.add(caller);
            next.add(caller);
          }
        }
      }
      frontier = next;
    }
    return visited;
  };

  // Bounded reverse reachability from Astro image components (e.g. Avatar.astro
  // <- HeroSection.astro <- HomeView.astro), plus data-module imports pulled
  // into reachable components that directly import `astro:assets`.
  const relevantFiles = walkCallers(directImageFiles);
  // Prevent climbing from shared helpers (e.g. `src/utils/images.ts` exporting
  // both `findImage` and `getImage`-based OG helpers) back through an `unpic`
  // wrapper or `findImage`-only callers into every landing page.
  const nonUnpicRelevant = walkCallers(
    directNonUnpicImageFiles,
    unpicWrapperFiles,
    true,
  );

  for (const node of directImageFiles) {
    if (!isReachable(node)) continue;
    for (const dep of importsByFile.get(node) ?? []) {
      if (!isReachable(dep)) continue;
      if (/\.(?:ts|js|mjs|mts|json)$/i.test(dep)) {
        relevantFiles.add(dep);
        if (directNonUnpicImageFiles.has(node)) {
          nonUnpicRelevant.add(dep);
        }
      }
    }
  }

  const unpicOnlyFiles = new Set<string>();
  if (unpicWrapperFiles.size > 0) {
    for (const file of relevantFiles) {
      if (!nonUnpicRelevant.has(file)) {
        unpicOnlyFiles.add(file);
      }
    }
  }

  return {
    directImageFiles,
    relevantFiles,
    unpicOnlyFiles,
    hasInferSize,
    hasGetImage,
    hasUnpicWrapper: unpicWrapperFiles.size > 0,
  };
}

function isLikelyImageUrl(url: URL): boolean {
  const path = url.pathname.toLowerCase();
  if (/\.(?:avif|webp|png|jpe?g|gif|bmp|tiff?)$/.test(path)) return true;
  if (url.hostname === "images.unsplash.com") return true;
  if (url.hostname === "cdn.pixabay.com" && path.includes("/photo/")) return true;
  if (
    url.searchParams.has("auto") ||
    url.searchParams.has("w") ||
    url.searchParams.has("fit")
  ) {
    return true;
  }
  return false;
}

function collectExternalAssetDemandReasons(
  files: readonly StaticExternalAssetSourceFile[],
): {
  reasons: string[];
  astroConfig: StaticExternalAssetSourceFile | undefined;
  startScript: string | null;
  hasRemoteImageConfig: boolean;
  hasRemoteFontConfig: boolean;
  hasInferSizeInCode: boolean;
} {
  const reasons: string[] = [];
  const astroConfig = files.find((f) => ASTRO_CONFIG_RE.test(f.path));
  const startScript = astroConfig ? null : detectStartBuildFontScript(files);

  const hasRemoteImageConfig = Boolean(
    astroConfig && REMOTE_IMAGE_CONFIG_RE.test(astroConfig.content),
  );
  const hasRemoteFontConfig = Boolean(
    astroConfig && REMOTE_FONT_CONFIG_RE.test(astroConfig.content),
  );
  // Only scan files for Astro's `inferSize`/`inferRemoteSize` when an Astro
  // config is present so non-Astro projects (e.g. TanStack Start) skip the
  // full-project scan completely.
  const hasInferSizeInCode =
    Boolean(astroConfig) &&
    files.some(
      (f) =>
        f.content.includes("infer") &&
        /\.(?:astro|tsx|ts|jsx|js|mjs|mdx|md)$/i.test(f.path) &&
        INFER_REMOTE_IMAGE_RE.test(f.content),
    );

  if (astroConfig && hasRemoteImageConfig) {
    reasons.push(`${astroConfig.path}: image domains/remotePatterns`);
  }
  if (astroConfig && hasRemoteFontConfig) {
    reasons.push(`${astroConfig.path}: fonts/fontProviders`);
  }
  if (hasInferSizeInCode) {
    reasons.push("source: inferSize/inferRemoteSize");
  }
  if (startScript) {
    reasons.push(`${startScript}: build-time font request`);
  }
  return {
    reasons,
    astroConfig,
    startScript,
    hasRemoteImageConfig,
    hasRemoteFontConfig,
    hasInferSizeInCode,
  };
}

/**
 * Fast-path client-and-server precheck (`<0.3 ms` typical) sharing the exact
 * same demand indicators as `analyzeStaticBuildTimeExternalAssets`. Used right
 * after import to decide whether to open the External build assets dialog
 * without paying full URL/graph analysis cost on the client.
 */
export function hasStaticBuildTimeExternalAssetDemand(
  files: readonly StaticExternalAssetSourceFile[],
): boolean {
  return collectExternalAssetDemandReasons(files).reasons.length > 0;
}

/**
 * Pure static build-time external asset planner. Safe in browser, Worker, and Node.
 */
export function analyzeStaticBuildTimeExternalAssets(
  files: readonly StaticExternalAssetSourceFile[],
  options?: Readonly<{
    cachedEntries?: readonly ThemeExternalAssetManifestEntry[] | null;
  }>,
): StaticExternalAssetPlan {
  const started = nowMs();
  const cachedEntries = options?.cachedEntries ?? [];
  const {
    reasons,
    astroConfig,
    startScript,
    hasRemoteImageConfig,
    hasRemoteFontConfig,
    hasInferSizeInCode,
  } = collectExternalAssetDemandReasons(files);

  // Zero-cost bailout for ordinary sites (including plain <img src="https://...">).
  if (reasons.length === 0) {
    const totalCachedBytes = cachedEntries.reduce(
      (sum, entry) => sum + entry.sizeBytes,
      0,
    );
    return {
      hasDemand: false,
      status: "none",
      reasons: [],
      candidates: [],
      origins: [],
      requiredOrigins: [],
      cachedCount: cachedEntries.length,
      newCount: 0,
      totalCachedBytes,
      estimatedAddedBytes: 0,
      warnings: [],
      precheckMs: Math.round((nowMs() - started) * 100) / 100,
    };
  }

  const cachedByKey = new Map<string, ThemeExternalAssetManifestEntry>();
  const cachedByUrl = new Map<string, ThemeExternalAssetManifestEntry>();
  for (const entry of cachedEntries) {
    cachedByKey.set(
      canonicalExternalAssetKey(entry.requestUrl, entry.varyUserAgent),
      entry,
    );
    if (!cachedByUrl.has(entry.requestUrl)) {
      cachedByUrl.set(entry.requestUrl, entry);
    }
  }

  const candidatesByUrl = new Map<string, StaticExternalAssetCandidate>();
  const warnings: ExternalAssetWarning[] = [];
  const seenWarnings = new Set<string>();
  const optionalEmbeds: Array<{ sourcePath: string; redactedUrl: string; reason: string }> = [];
  const seenOptionalEmbeds = new Set<string>();
  const companionOrigins = new Map<string, Set<ExternalAssetPurpose>>();

  const addCandidate = (
    rawUrl: string,
    kind: ExternalAssetKind,
    purpose: ExternalAssetPurpose,
    sourcePath: string,
    varyUserAgent?: string,
  ) => {
    if (candidatesByUrl.size >= MAX_SCANNED_CANDIDATES) return;
    const cleaned = cleanExtractedUrl(rawUrl);
    const taxonomy = classifyExternalUrlCategory(cleaned);
    if (taxonomy.category === "optional-third-party-embed") {
      const redacted = redactExternalAssetUrlForLog(cleaned);
      if (!seenOptionalEmbeds.has(redacted)) {
        seenOptionalEmbeds.add(redacted);
        optionalEmbeds.push({ sourcePath, redactedUrl: redacted, reason: taxonomy.reason });
      }
      return;
    }
    let parsed: URL;
    try {
      parsed = validateExternalAssetUrl(cleaned);
    } catch (err) {
      const redacted = redactExternalAssetUrlForLog(cleaned);
      const warnKey = `${sourcePath}\0${redacted}`;
      if (!seenWarnings.has(warnKey)) {
        seenWarnings.add(warnKey);
        warnings.push({
          sourcePath,
          redactedUrl: redacted,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (candidatesByUrl.has(parsed.href)) return;
    const hit =
      cachedByKey.get(canonicalExternalAssetKey(parsed.href, varyUserAgent)) ??
      (varyUserAgent ? undefined : cachedByUrl.get(parsed.href));
    candidatesByUrl.set(parsed.href, {
      url: parsed.href,
      redactedUrl: redactExternalAssetUrlForLog(parsed.href),
      origin: parsed.origin,
      kind,
      purpose,
      sourcePath,
      ...(varyUserAgent ? { varyUserAgent } : {}),
      cached: Boolean(hit),
      ...(hit ? { cachedDigest: hit.digest, cachedSizeBytes: hit.sizeBytes } : {}),
    });
  };

  // 1) Google Fonts / Fontsource from astro.config
  if (astroConfig && hasRemoteFontConfig) {
    if (/\bfontProviders\s*\.\s*google\s*\(/.test(astroConfig.content)) {
      addCandidate(
        GOOGLE_FONTS_CATALOG_URL,
        "font-metadata",
        "font-catalog",
        astroConfig.path,
      );
      for (const cssUrl of extractGoogleFontCssUrls(astroConfig.content)) {
        addCandidate(cssUrl, "font-stylesheet", "web-font", astroConfig.path);
      }
      companionOrigins.set(GOOGLE_FONTS_FILE_ORIGIN, new Set(["web-font"]));
      companionOrigins.set(GOOGLE_FONTS_CSS_ORIGIN, new Set(["web-font"]));
    }
    if (/\bfontProviders\s*\.\s*fontsource\s*\(/.test(astroConfig.content)) {
      const fsSpecs = parseFontsourceSpecsFromConfig(astroConfig.content);
      if (fsSpecs.length > 0) {
        for (const spec of fsSpecs) {
          for (const metaUrl of buildFontsourceMetadataUrls(spec)) {
            addCandidate(
              metaUrl,
              "font-metadata",
              "font-catalog",
              astroConfig.path,
            );
          }
        }
      } else {
        addCandidate(
          FONTSOURCE_CATALOG_URL,
          "font-metadata",
          "font-catalog",
          astroConfig.path,
        );
      }
      companionOrigins.set(FONTSOURCE_CDN_ORIGIN, new Set(["web-font"]));
    }
  }

  // 2) Explicit Google Fonts CSS2 URLs inside Start build scripts
  if (startScript) {
    const scriptFile = files.find((f) => f.path === startScript);
    if (scriptFile) {
      const re = /https:\/\/fonts\.googleapis\.com\/css2?\?[^\s"'`]+/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(scriptFile.content)) !== null) {
        // The stylesheet bytes depend on the browser signature. Only read
        // a literal browser UA from this fetch, never forward other headers.
        const before = scriptFile.content.slice(Math.max(0, m.index - 64), m.index);
        const after = scriptFile.content.slice(re.lastIndex, re.lastIndex + 512);
        const ua = /\bfetch\s*\(\s*['"]$/.test(before)
          ? /^['"]\s*,\s*\{\s*headers\s*:\s*\{\s*["']user-agent["']\s*:\s*["'](Mozilla\/5\.0 [a-z0-9 ().;,/_:-]{1,230})["']\s*,?\s*\}/i.exec(after)?.[1]
          : undefined;
        addCandidate(m[0], "font-stylesheet", "web-font", startScript, ua);
      }
      companionOrigins.set(GOOGLE_FONTS_FILE_ORIGIN, new Set(["web-font"]));
    }
  }

  // 3) Build-time remote images via Astro Image/Picture/getImage/inferSize graph
  if (hasRemoteImageConfig || hasInferSizeInCode) {
    const { hostnames, hasRemotePatterns } = astroConfig
      ? parseConfiguredImageHosts(astroConfig.content)
      : { hostnames: new Set<string>(), hasRemotePatterns: false };
    const {
      relevantFiles,
      unpicOnlyFiles,
      hasInferSize,
      hasGetImage,
      hasUnpicWrapper,
    } = findAstroImageRelevantFiles(files);
    const defaultPurpose: ExternalAssetPurpose = hasInferSize
      ? "image-dimensions"
      : "image-optimization";

    for (const file of files) {
      if (!relevantFiles.has(file.path)) continue;
      if (ASTRO_CONFIG_RE.test(file.path)) continue;
      const delegatedToUnpic = unpicOnlyFiles.has(file.path);
      let m: RegExpExecArray | null;
      HTTPS_URL_RE.lastIndex = 0;
      while ((m = HTTPS_URL_RE.exec(file.content)) !== null) {
        let parsed: URL;
        try {
          parsed = new URL(cleanExtractedUrl(m[0]));
        } catch {
          continue;
        }
        if (!isLikelyImageUrl(parsed)) continue;
        // Skip CDN hosts rewritten at runtime by `unpic` to plain <img> tags
        // when this file only reaches `astro:assets` via the `unpic` wrapper.
        if (
          delegatedToUnpic &&
          UNPIC_RUNTIME_CDN_HOSTS.has(parsed.hostname.toLowerCase())
        ) {
          continue;
        }
        if (
          hasRemoteImageConfig &&
          !hasInferSize &&
          !matchesConfiguredImageHost(parsed.hostname, hostnames, hasRemotePatterns)
        ) {
          continue;
        }
        addCandidate(m[0], "image", defaultPurpose, file.path);
      }
    }

    // Content markdown/frontmatter images only when the site actually uses
    // inferSize/remotePatterns/domains for build-time image processing
    // (including `getImage()` OG-card generation even when page images use `unpic`).
    if (hasInferSize || hasGetImage || !hasUnpicWrapper) {
      if (hasInferSize || hasRemotePatterns || hostnames.size > 0) {
        for (const file of files) {
          if (!CONTENT_FILE_RE.test(file.path)) continue;
          let m: RegExpExecArray | null;
          FRONTMATTER_IMAGE_RE.lastIndex = 0;
          while ((m = FRONTMATTER_IMAGE_RE.exec(file.content)) !== null) {
            const raw = cleanExtractedUrl(m[1]!);
            let parsed: URL;
            try {
              parsed = new URL(raw);
            } catch {
              continue;
            }
            if (
              hostnames.size === 0 ||
              hasRemotePatterns ||
              hostnames.has(parsed.hostname.toLowerCase())
            ) {
              addCandidate(raw, "image", defaultPurpose, file.path);
            }
          }
          MARKDOWN_IMG_URL_RE.lastIndex = 0;
          while ((m = MARKDOWN_IMG_URL_RE.exec(file.content)) !== null) {
            const raw = cleanExtractedUrl(m[1]!);
            let parsed: URL;
            try {
              parsed = new URL(raw);
            } catch {
              continue;
            }
            if (
              hostnames.size > 0 &&
              !hostnames.has(parsed.hostname.toLowerCase()) &&
              !hasRemotePatterns
            ) {
              continue;
            }
            if (hasInferSize) {
              addCandidate(raw, "image", defaultPurpose, file.path);
            }
          }
        }
      }
    }
  }

  const candidates = [...candidatesByUrl.values()].sort((a, b) =>
    a.url.localeCompare(b.url),
  );
  const originMap = new Map<
    string,
    {
      purposes: Set<ExternalAssetPurpose>;
      assetCount: number;
      cachedCount: number;
      newCount: number;
      knownBytes: number;
      estimatedAddedBytes: number;
      companion: boolean;
      samples: string[];
    }
  >();

  const ensureOrigin = (origin: string, companion: boolean) => {
    let cur = originMap.get(origin);
    if (!cur) {
      cur = {
        purposes: new Set(),
        assetCount: 0,
        cachedCount: 0,
        newCount: 0,
        knownBytes: 0,
        estimatedAddedBytes: 0,
        companion,
        samples: [],
      };
      originMap.set(origin, cur);
    }
    if (!companion) cur.companion = false;
    return cur;
  };

  let cachedCount = 0;
  let newCount = 0;
  let totalCachedBytes = 0;
  let estimatedAddedBytes = 0;

  for (const c of candidates) {
    const group = ensureOrigin(c.origin, false);
    group.purposes.add(c.purpose);
    group.assetCount += 1;
    if (c.cached) {
      group.cachedCount += 1;
      cachedCount += 1;
      const bytes = c.cachedSizeBytes ?? 0;
      group.knownBytes += bytes;
      totalCachedBytes += bytes;
    } else {
      group.newCount += 1;
      newCount += 1;
      const est = estimateBytesForKind(c.kind);
      group.estimatedAddedBytes += est;
      estimatedAddedBytes += est;
    }
    if (group.samples.length < 3) group.samples.push(c.redactedUrl);
  }

  // Add companion origins (e.g. fonts.gstatic.com) and count cached font blobs under them.
  for (const [origin, purposes] of companionOrigins) {
    const existingCachedForOrigin = cachedEntries.filter(
      (entry) => entry.origin === origin,
    );
    const hasExplicit = originMap.has(origin);
    if (hasExplicit && existingCachedForOrigin.length === 0) continue;
    const group = ensureOrigin(origin, !hasExplicit);
    for (const p of purposes) group.purposes.add(p);
    if (!hasExplicit && existingCachedForOrigin.length > 0) {
      group.assetCount = existingCachedForOrigin.length;
      group.cachedCount = existingCachedForOrigin.length;
      const sum = existingCachedForOrigin.reduce((s, e) => s + e.sizeBytes, 0);
      group.knownBytes += sum;
      totalCachedBytes += sum;
      cachedCount += existingCachedForOrigin.length;
    }
  }

  const origins: ExternalAssetOriginSummary[] = [...originMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([origin, g]) => ({
      origin,
      hostname: new URL(origin).hostname,
      purposes: [...g.purposes].sort(),
      assetCount: g.assetCount,
      cachedCount: g.cachedCount,
      newCount: g.newCount,
      knownBytes: g.knownBytes,
      estimatedAddedBytes: g.estimatedAddedBytes,
      ...(g.companion ? { companion: true } : {}),
      sampleRedactedUrls: g.samples,
    }));

  const hasDemand = candidates.length > 0 || cachedEntries.length > 0 || reasons.length > 0;
  const status: StaticExternalAssetPlan["status"] =
    candidates.length === 0 && cachedEntries.length === 0
      ? "none"
      : newCount > 0
        ? "needs_confirmation"
        : "cached";

  return {
    hasDemand: status !== "none" || hasDemand && reasons.length > 0 && warnings.length > 0,
    status,
    reasons,
    candidates,
    origins,
    requiredOrigins: origins.map((o) => o.origin),
    cachedCount,
    newCount,
    totalCachedBytes,
    estimatedAddedBytes,
    warnings,
    ...(optionalEmbeds.length > 0 ? { optionalEmbeds } : {}),
    precheckMs: Math.round((nowMs() - started) * 100) / 100,
  };
}
