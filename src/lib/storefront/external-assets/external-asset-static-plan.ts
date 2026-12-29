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
  precheckMs: number;
}>;

const ASTRO_CONFIG_RE = /^astro\.config\.(?:mjs|js|ts|mts)$/;
const REMOTE_IMAGE_CONFIG_RE = /\b(?:domains|remotePatterns)\s*:/;
const REMOTE_FONT_CONFIG_RE = /\b(?:fontProviders|fonts)\s*[:.(]/;
const INFER_REMOTE_IMAGE_RE = /\b(?:inferSize|inferRemoteSize)\b/;
const ASTRO_ASSETS_IMPORT_RE =
  /from\s+["']astro:assets["']|\bimport\s*\(\s*["']astro:assets["']\s*\)/;
const CODE_FILE_RE = /\.(?:astro|tsx|ts|jsx|js|mjs|mts)$/i;
const CONTENT_FILE_RE = /\.(?:mdx|md)$/i;
const HTTPS_URL_RE = /https:\/\/[^\s"'`<>()[\]{},;]+/g;
const MARKDOWN_IMG_URL_RE = /!\[[^\]]*]\(\s*(https:\/\/[^)\s]+)\s*\)/g;
const FRONTMATTER_IMAGE_RE =
  /^\s*(?:image|heroImage|cover|coverImage|ogImage|thumbnail|banner)\s*:\s*['"]?(https:\/\/[^\s'"]+)['"]?/gm;
const GOOGLE_FONTS_CATALOG_URL = "https://fonts.google.com/metadata/fonts";
const GOOGLE_FONTS_CSS_ORIGIN = "https://fonts.googleapis.com";
const GOOGLE_FONTS_FILE_ORIGIN = "https://fonts.gstatic.com";
const FONTSOURCE_CATALOG_URL = "https://api.fontsource.org/v1/fonts";
const FONTSOURCE_CDN_ORIGIN = "https://cdn.jsdelivr.net";

const ESTIMATED_IMAGE_BYTES = 120 * 1024;
const ESTIMATED_FONT_BYTES = 80 * 1024;
const ESTIMATED_FONT_CSS_BYTES = 8 * 1024;
const ESTIMATED_FONT_CATALOG_BYTES = 2 * 1024 * 1024;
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
  const pkg = files.find((f) => f.path === "package.json");
  if (!pkg || files.some((f) => ASTRO_CONFIG_RE.test(f.path))) return null;
  let parsed: {
    dependencies?: Record<string, unknown>;
    scripts?: Record<string, unknown>;
  };
  try {
    parsed = JSON.parse(pkg.content) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed?.dependencies?.["@tanstack/react-start"]) return null;
  const buildScript = parsed.scripts?.build;
  if (typeof buildScript !== "string") return null;
  const preName = /^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$/.exec(
    buildScript,
  )?.[1];
  if (!preName || !parsed.scripts || !Object.hasOwn(parsed.scripts, preName)) {
    return null;
  }
  const preCmd = parsed.scripts[preName];
  if (typeof preCmd !== "string") return null;
  const scriptPath = /^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$/.exec(preCmd)?.[1];
  if (!scriptPath) return null;
  const scriptFile = files.find((f) => f.path === scriptPath);
  if (
    scriptFile &&
    /\bfetch\s*\(\s*['"]https:\/\/fonts\.googleapis\.com\/css2?\?/.test(
      scriptFile.content,
    )
  ) {
    return scriptPath;
  }
  return null;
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
  if (!/\bfontProviders\s*\.\s*google\s*\(/.test(configSource)) return [];
  const urls: string[] = [];
  // Best-effort extraction of family names declared under `fonts: [...]`.
  const nameRe = /\bname\s*:\s*["']([A-Za-z0-9 +_-]{1,64})["']/g;
  const families = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(configSource)) !== null) {
    const raw = m[1]!.trim();
    if (raw) families.add(raw);
  }
  for (const family of families) {
    const encoded = encodeURIComponent(family).replace(/%20/g, "+");
    urls.push(`${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=${encoded}&display=swap`);
  }
  return urls;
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
  const specs: string[] = [];
  const re =
    /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

/**
 * Finds local props passed into components that directly render `astro:assets`
 * `<Image>`/`<Picture>`/`getImage()`/`inferSize`, so URL arrays defined in
 * parent views/data modules are included ONLY when they actually feed a
 * build-time image component (and plain `<img>` sibling branches are excluded).
 */
function findAstroImageRelevantFiles(
  files: readonly StaticExternalAssetSourceFile[],
): {
  directImageFiles: Set<string>;
  relevantFiles: Set<string>;
  hasInferSize: boolean;
} {
  const filePaths = new Set(files.map((f) => f.path));
  const aliases = parseTsconfigAliases(files);

  const directImageFiles = new Set<string>();
  const callersByTarget = new Map<string, Set<string>>();
  const importsByFile = new Map<string, string[]>();
  let hasInferSize = false;

  for (const file of files) {
    if (!CODE_FILE_RE.test(file.path)) continue;
    if (INFER_REMOTE_IMAGE_RE.test(file.content)) {
      hasInferSize = true;
      directImageFiles.add(file.path);
    }
    if (
      ASTRO_ASSETS_IMPORT_RE.test(file.content) &&
      (/\b(?:Image|Picture|getImage)\b/.test(file.content) ||
        INFER_REMOTE_IMAGE_RE.test(file.content))
    ) {
      // Only treat as remote-image consumer when the file references a prop,
      // string URL, inferSize, or dynamic src (not purely static local imports).
      if (
        /src\s*=\s*\{/.test(file.content) ||
        /getImage\s*\(/.test(file.content) ||
        INFER_REMOTE_IMAGE_RE.test(file.content)
      ) {
        directImageFiles.add(file.path);
      }
    }
    const resolved: string[] = [];
    for (const spec of extractImports(file.content)) {
      const target = resolveImportToFile(spec, file.path, filePaths, aliases);
      if (!target) continue;
      resolved.push(target);
      let callers = callersByTarget.get(target);
      if (!callers) {
        callers = new Set();
        callersByTarget.set(target, callers);
      }
      callers.add(file.path);
    }
    importsByFile.set(file.path, resolved);
  }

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

  // Bounded reverse reachability from Astro image components (e.g. Avatar.astro
  // <- HeroSection.astro <- HomeView.astro), plus data-module imports pulled
  // into those components (e.g. MegaMenuLink.astro -> src/data_files/mega_link.ts).
  const relevantFiles = new Set<string>(directImageFiles);
  let frontier = new Set<string>(directImageFiles);
  for (let pass = 0; pass < MAX_GRAPH_PASSES && frontier.size > 0; pass += 1) {
    const next = new Set<string>();
    for (const node of frontier) {
      const callers = callersByTarget.get(node);
      if (!callers) continue;
      for (const caller of callers) {
        if (relevantFiles.has(caller) || plainImgOnlyFiles.has(caller)) {
          continue;
        }
        // Stop climbing at layout shells (they wrap page slots and never pass
        // page-level image arrays down into leaf <Image> components).
        if (/(?:^|\/)layouts\//.test(caller)) {
          continue;
        }
        if (CODE_FILE_RE.test(caller)) {
          relevantFiles.add(caller);
          next.add(caller);
        }
      }
    }
    frontier = next;
  }

  // Also include directly imported TS/JS/MJS data modules for any relevant component
  // that explicitly imports `astro:assets` (e.g., MegaMenuLink -> mega_link.ts).
  for (const node of directImageFiles) {
    for (const dep of importsByFile.get(node) ?? []) {
      if (/\.(?:ts|js|mjs|mts|json)$/i.test(dep)) {
        relevantFiles.add(dep);
      }
    }
  }

  return { directImageFiles, relevantFiles, hasInferSize };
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
  const reasons: string[] = [];
  const astroConfig = files.find((f) => ASTRO_CONFIG_RE.test(f.path));
  const startScript = detectStartBuildFontScript(files);

  const hasRemoteImageConfig = Boolean(
    astroConfig && REMOTE_IMAGE_CONFIG_RE.test(astroConfig.content),
  );
  const hasRemoteFontConfig = Boolean(
    astroConfig && REMOTE_FONT_CONFIG_RE.test(astroConfig.content),
  );
  const hasInferSizeInCode = files.some(
    (f) =>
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
  const companionOrigins = new Map<string, Set<ExternalAssetPurpose>>();

  const addCandidate = (
    rawUrl: string,
    kind: ExternalAssetKind,
    purpose: ExternalAssetPurpose,
    sourcePath: string,
  ) => {
    if (candidatesByUrl.size >= MAX_SCANNED_CANDIDATES) return;
    const cleaned = cleanExtractedUrl(rawUrl);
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
      cachedByKey.get(canonicalExternalAssetKey(parsed.href, undefined)) ??
      cachedByUrl.get(parsed.href);
    candidatesByUrl.set(parsed.href, {
      url: parsed.href,
      redactedUrl: redactExternalAssetUrlForLog(parsed.href),
      origin: parsed.origin,
      kind,
      purpose,
      sourcePath,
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
      addCandidate(
        FONTSOURCE_CATALOG_URL,
        "font-metadata",
        "font-catalog",
        astroConfig.path,
      );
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
        addCandidate(m[0], "font-stylesheet", "web-font", startScript);
      }
      companionOrigins.set(GOOGLE_FONTS_FILE_ORIGIN, new Set(["web-font"]));
    }
  }

  // 3) Build-time remote images via Astro Image/Picture/getImage/inferSize graph
  if (hasRemoteImageConfig || hasInferSizeInCode) {
    const { hostnames, hasRemotePatterns } = astroConfig
      ? parseConfiguredImageHosts(astroConfig.content)
      : { hostnames: new Set<string>(), hasRemotePatterns: false };
    const { relevantFiles, hasInferSize } = findAstroImageRelevantFiles(files);
    const defaultPurpose: ExternalAssetPurpose = hasInferSize
      ? "image-dimensions"
      : "image-optimization";

    for (const file of files) {
      if (!relevantFiles.has(file.path)) continue;
      if (ASTRO_CONFIG_RE.test(file.path)) continue;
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
    // inferSize/remotePatterns/domains for build-time image processing.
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
    precheckMs: Math.round((nowMs() - started) * 100) / 100,
  };
}
