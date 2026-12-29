/**
 * Shared pure demand contract for build-time external assets (Option A1).
 *
 * Keeps browser prechecks (`editor-source-import.tsx`), static dialog grouping
 * (`external-asset-static-plan.ts`), and server acquisition
 * (`theme-external-assets.service.ts`) aligned on one single source of truth,
 * with zero Node imports and zero site hardcoding.
 *
 * Note for Codex integration:
 * `mayHaveExternalAssetDemandContract` and `recognizeStartFontAssetScript`
 * mirror Codex's `external-asset-demand.ts` / `startAssetScript()` contract
 * (`^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$` ->
 * `^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$`) so all four modules can share
 * this single pure helper without divergence.
 */

export const ASTRO_CONFIG_RE = /^astro\.config\.(?:mjs|js|ts|mts)$/;
export const REMOTE_IMAGE_CONFIG_RE = /\b(?:domains|remotePatterns)\s*:/;
export const REMOTE_FONT_CONFIG_RE = /\b(?:fontProviders|fonts)\s*[:.(]/;
export const INFER_REMOTE_IMAGE_RE = /\b(?:inferSize|inferRemoteSize)\b/;

export const GOOGLE_FONTS_CATALOG_URL = "https://fonts.google.com/metadata/fonts";
export const GOOGLE_FONTS_CSS_ORIGIN = "https://fonts.googleapis.com";
export const GOOGLE_FONTS_FILE_ORIGIN = "https://fonts.gstatic.com";
export const FONTSOURCE_CATALOG_URL = "https://api.fontsource.org/v1/fonts";
export const FONTSOURCE_CDN_ORIGIN = "https://cdn.jsdelivr.net";

export type SupportedFontFormat = "woff2" | "woff" | "ttf" | "otf";

/**
 * Exact User-Agent variants used by Astro's `unifont` Google Fonts provider so
 * offline builds (including Satori `/og.png` rendering which needs `.ttf`, plus
 * browser `@font-face` rules needing `.woff`/`.woff2`) receive ONLY the font
 * stylesheet formats requested in `astro.config.*`.
 */
export const UNIFONT_GOOGLE_FONT_USER_AGENTS: readonly Readonly<{
  label: string;
  userAgent: string;
  purpose: "woff" | "ttf" | "woff2";
}>[] = Object.freeze([
  {
    label: "firefox-27-woff",
    userAgent:
      "Mozilla/5.0 (Windows NT 6.1; WOW64; rv:27.0) Gecko/20100101 Firefox/27.0",
    purpose: "woff",
  },
  {
    label: "safari-5-ttf",
    userAgent:
      "Mozilla/5.0 (Macintosh; U; Intel Mac OS X 10_6_8; de-at) AppleWebKit/533.21.1 (KHTML, like Gecko) Version/5.0.5 Safari/533.21.1",
    purpose: "ttf",
  },
  {
    label: "chrome-modern-woff2",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    purpose: "woff2",
  },
]);

export type ParsedGoogleFontSpec = Readonly<{
  name: string;
  weights: readonly string[];
  styles: readonly ("normal" | "italic")[];
  /** Requested formats from `astro.config.*` (`["woff2"]` default per Astro constants). */
  formats: readonly SupportedFontFormat[];
}>;

export type ParsedFontsourceSpec = Readonly<{
  name: string;
  slug: string;
  weights: readonly string[];
  hasVariableWeight: boolean;
  styles: readonly ("normal" | "italic")[];
  subsets: readonly string[];
}>;

export type ExternalUrlCategory =
  | "build-required-static-asset"
  | "build-required-public-metadata"
  | "optional-third-party-embed"
  | "authenticated-or-secret-service"
  | "browser-runtime-api";

const FONTSOURCE_REGISTERED_AXES = new Set([
  "wght",
  "ital",
  "slnt",
  "wdth",
  "opsz",
]);

const SECRET_PARAM_RE =
  /^(?:api[_-]?key|token|access[_-]?token|auth|authorization|key|secret|sig|signature|x-amz-signature|x-amz-credential)$/i;

function extractBalancedArray(source: string, key: string): string | null {
  const m = new RegExp(`\\b${key}\\s*:\\s*\\[`).exec(source);
  if (!m) return null;
  let depth = 0;
  const start = m.index + m[0].length - 1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(start + 1, i);
    }
  }
  return null;
}

function parseFontFormats(body: string): SupportedFontFormat[] {
  const formatsMatch = /\bformats\s*:\s*\[([^\]]*)\]/.exec(body);
  if (!formatsMatch?.[1]) return ["woff2"];
  const out: SupportedFontFormat[] = [];
  for (const tok of ["woff2", "woff", "ttf", "otf"] as const) {
    if (new RegExp(`["']${tok}["']`).test(formatsMatch[1])) {
      out.push(tok);
    }
  }
  return out.length > 0 ? out : ["woff2"];
}

function parseFontWeights(body: string): {
  weights: string[];
  hasVariableWeight: boolean;
} {
  const weightsMatch = /\bweights\s*:\s*\[([^\]]*)\]/.exec(body);
  const weights: string[] = [];
  let hasVariableWeight = false;
  if (weightsMatch?.[1]) {
    const rangeRe = /["'](\d{3})\s+(\d{3})["']/g;
    let rm: RegExpExecArray | null;
    while ((rm = rangeRe.exec(weightsMatch[1])) !== null) {
      hasVariableWeight = true;
      const range = `${rm[1]}..${rm[2]}`;
      if (!weights.includes(range)) weights.push(range);
    }
    const stripped = weightsMatch[1].replace(/["']\d{3}\s+\d{3}["']/g, "");
    const tokRe = /\b(\d{3})\b/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokRe.exec(stripped)) !== null) {
      if (!weights.includes(tm[1]!)) weights.push(tm[1]!);
    }
  }
  weights.sort((a, b) => Number(a.split("..")[0]) - Number(b.split("..")[0]));
  return {
    weights: weights.length > 0 ? weights : ["400"],
    hasVariableWeight,
  };
}

function parseFontStyles(body: string): ("normal" | "italic")[] {
  const stylesMatch = /\bstyles\s*:\s*\[([^\]]*)\]/.exec(body);
  const styles: ("normal" | "italic")[] = [];
  if (stylesMatch?.[1]) {
    if (/\bnormal\b/.test(stylesMatch[1])) styles.push("normal");
    if (/\bitalic\b/.test(stylesMatch[1])) styles.push("italic");
  }
  return styles.length > 0 ? styles : ["normal"];
}

function parseFontSubsets(body: string): string[] {
  const subsetsMatch = /\bsubsets\s*:\s*\[([^\]]*)\]/.exec(body);
  if (!subsetsMatch?.[1]) return [];
  const out: string[] = [];
  const strRe = /["']([a-z0-9-]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = strRe.exec(subsetsMatch[1])) !== null) {
    const s = m[1]!.toLowerCase();
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Returns only the exact `unifont` Google Fonts User-Agent variants required
 * for `formats` (avoiding unused `.woff2` fetches when a site declares
 * `formats: ["woff", "ttf"]`, or unused `.woff`/`.ttf` on default `["woff2"]`).
 */
export function userAgentsForGoogleFontFormats(
  formats: readonly SupportedFontFormat[],
): readonly Readonly<{
  label: string;
  userAgent: string;
  purpose: "woff" | "ttf" | "woff2";
}>[] {
  const wanted = new Set<"woff" | "ttf" | "woff2">();
  for (const fmt of formats) {
    if (fmt === "woff") wanted.add("woff");
    else if (fmt === "ttf" || fmt === "otf") wanted.add("ttf");
    else if (fmt === "woff2") wanted.add("woff2");
  }
  if (wanted.size === 0) wanted.add("woff2");
  return UNIFONT_GOOGLE_FONT_USER_AGENTS.filter((ua) => wanted.has(ua.purpose));
}

/**
 * Parses `fonts: [{ provider: fontProviders.google(), name, weights, styles, formats }]`
 * entries from `astro.config.*` in a deterministic, side-effect-free way so
 * acquisition fetches the exact CSS2 URL(s) and format(s) Astro's `unifont` requests.
 */
export function parseGoogleFontSpecsFromConfig(
  configSource: string,
): ParsedGoogleFontSpec[] {
  if (!/\bfontProviders\s*\.\s*google\s*\(/.test(configSource)) return [];
  const specs: ParsedGoogleFontSpec[] = [];
  const seen = new Set<string>();
  const scope = extractBalancedArray(configSource, "fonts") ?? configSource;

  const objectRe = /\{([^{}]*)\}/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objectRe.exec(scope)) !== null) {
    const body = objMatch[1]!;
    if (!/\bfontProviders\s*\.\s*google\s*\(/.test(body)) continue;
    const nameMatch = /\bname\s*:\s*["']([A-Za-z0-9 +_-]{1,64})["']/.exec(body);
    if (!nameMatch?.[1]) continue;
    const name = nameMatch[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const { weights } = parseFontWeights(body);
    const styles = parseFontStyles(body);
    const formats = parseFontFormats(body);
    specs.push({ name, weights, styles, formats });
  }

  // Fallback for nested provider options (`fontProviders.google({...})`).
  if (specs.length === 0) {
    const nameRe = /\bname\s*:\s*["']([A-Za-z0-9 +_-]{1,64})["']/g;
    let m: RegExpExecArray | null;
    while ((m = nameRe.exec(scope)) !== null) {
      const name = m[1]!.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      specs.push({
        name,
        weights: ["400"],
        styles: ["normal"],
        formats: parseFontFormats(scope),
      });
    }
  }
  return specs;
}

/**
 * Formats a `ParsedGoogleFontSpec` into the exact Google Fonts CSS2 URL shape
 * requested by Astro's `unifont` Google provider.
 */
export function buildGoogleFontsCss2Url(spec: ParsedGoogleFontSpec): string {
  const family = encodeURIComponent(spec.name);
  const hasItalic = spec.styles.includes("italic");
  const hasNormal = spec.styles.includes("normal");
  const tuples: string[] = [];
  if (hasItalic && hasNormal) {
    for (const w of spec.weights) tuples.push(`0,${w}`);
    for (const w of spec.weights) tuples.push(`1,${w}`);
    return `${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=${family}:ital,wght@${tuples.join(";")}`;
  }
  if (hasItalic && !hasNormal) {
    for (const w of spec.weights) tuples.push(`1,${w}`);
    return `${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=${family}:ital,wght@${tuples.join(";")}`;
  }
  return `${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=${family}:wght@${spec.weights.join(";")}`;
}

export function buildGoogleFontsCss2UrlsFromConfig(
  configSource: string,
): string[] {
  return parseGoogleFontSpecsFromConfig(configSource).map(
    buildGoogleFontsCss2Url,
  );
}

function toFontsourceSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Parses `fonts: [{ provider: fontProviders.fontsource(), name, weights, styles, subsets }]`
 * entries from `astro.config.*`.
 */
export function parseFontsourceSpecsFromConfig(
  configSource: string,
): ParsedFontsourceSpec[] {
  if (!/\bfontProviders\s*\.\s*fontsource\s*\(/.test(configSource)) return [];
  const specs: ParsedFontsourceSpec[] = [];
  const seen = new Set<string>();
  const scope = extractBalancedArray(configSource, "fonts") ?? configSource;
  const objectRe = /\{([^{}]*)\}/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objectRe.exec(scope)) !== null) {
    const body = objMatch[1]!;
    if (!/\bfontProviders\s*\.\s*fontsource\s*\(/.test(body)) continue;
    const nameMatch = /\bname\s*:\s*["']([A-Za-z0-9 +_-]{1,64})["']/.exec(body);
    if (!nameMatch?.[1]) continue;
    const name = nameMatch[1].trim();
    const slug = toFontsourceSlug(name);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const { weights, hasVariableWeight } = parseFontWeights(body);
    const styles = parseFontStyles(body);
    const subsets = parseFontSubsets(body);
    specs.push({ name, slug, weights, hasVariableWeight, styles, subsets });
  }
  return specs;
}

/**
 * Returns the exact Fontsource metadata URLs requested by Astro's `unifont`
 * Fontsource provider (`v1/fonts`, `v1/fonts/<slug>`, and `v1/variable/<slug>`
 * when variable weight ranges such as `"100 900"` are configured).
 */
export function buildFontsourceMetadataUrls(
  spec: ParsedFontsourceSpec,
): string[] {
  const urls = [
    FONTSOURCE_CATALOG_URL,
    `https://api.fontsource.org/v1/fonts/${spec.slug}`,
  ];
  if (spec.hasVariableWeight) {
    urls.push(`https://api.fontsource.org/v1/variable/${spec.slug}`);
  }
  return urls;
}

function pickFontsourceAxisSlug(axes: readonly string[]): string {
  let hasRegisteredExtra = false;
  for (const axis of axes) {
    if (axis === "wght" || axis === "ital") continue;
    if (!FONTSOURCE_REGISTERED_AXES.has(axis)) return "full";
    hasRegisteredExtra = true;
  }
  return hasRegisteredExtra ? "standard" : "wght";
}

/**
 * Mirrors `unifont`'s Fontsource provider URL derivation from acquired
 * `v1/fonts/<slug>` and `v1/variable/<slug>` metadata JSON so acquisition can
 * fetch the exact `cdn.jsdelivr.net` `.woff2` binaries in the same pass.
 */
export function resolveFontsourceWoff2UrlsFromMetadata(args: Readonly<{
  spec: ParsedFontsourceSpec;
  fontDetailJson: unknown;
  variableAxesJson?: unknown;
}>): string[] {
  const detail = args.fontDetailJson as {
    id?: string;
    defSubset?: string;
    subsets?: string[];
    styles?: string[];
    variants?: Record<
      string,
      Record<string, Record<string, { url?: Record<string, string> }>>
    >;
  } | null;
  if (!detail || typeof detail !== "object") return [];
  const id = typeof detail.id === "string" && /^[a-z0-9-]+$/.test(detail.id)
    ? detail.id
    : args.spec.slug;
  const availableSubsets = Array.isArray(detail.subsets) ? detail.subsets : [];
  const subsets =
    args.spec.subsets.length > 0
      ? args.spec.subsets.filter((s) => availableSubsets.includes(s))
      : typeof detail.defSubset === "string"
        ? [detail.defSubset]
        : [];
  const availableStyles = Array.isArray(detail.styles) ? detail.styles : ["normal"];
  const styles = args.spec.styles.filter((s) => availableStyles.includes(s));
  const urls = new Set<string>();

  if (args.spec.hasVariableWeight && args.variableAxesJson) {
    const varMeta = args.variableAxesJson as {
      axes?: Record<string, { min?: string | number; max?: string | number }>;
    } | null;
    if (varMeta?.axes?.wght) {
      const axisSlug = pickFontsourceAxisSlug(Object.keys(varMeta.axes));
      for (const subset of subsets) {
        for (const style of styles) {
          urls.add(
            `${FONTSOURCE_CDN_ORIGIN}/fontsource/fonts/${id}:vf@latest/${subset}-${axisSlug}-${style}.woff2`,
          );
        }
      }
      return [...urls].sort();
    }
  }

  for (const w of args.spec.weights) {
    if (w.includes("..")) continue;
    const byStyle = detail.variants?.[w];
    if (!byStyle) continue;
    for (const style of styles) {
      const bySubset = byStyle[style];
      if (!bySubset) continue;
      for (const subset of subsets) {
        const urlMap = bySubset[subset]?.url;
        if (urlMap?.woff2 && urlMap.woff2.startsWith("https://")) {
          urls.add(urlMap.woff2);
        }
      }
    }
  }
  return [...urls].sort();
}

/**
 * Classifies an external URL into Morph's 5-category build/runtime taxonomy so
 * optional third-party embeds, authenticated services, and runtime APIs are
 * NEVER conflated with build-required static assets or public font metadata.
 */
export function classifyExternalUrlCategory(rawUrl: string): Readonly<{
  category: ExternalUrlCategory;
  reason: string;
}> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return {
      category: "browser-runtime-api",
      reason: "Invalid URL; not eligible for build-time acquisition.",
    };
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.toLowerCase();

  if (u.username || u.password) {
    return {
      category: "authenticated-or-secret-service",
      reason: "URL embeds credentials and must never be fetched or cached.",
    };
  }
  for (const k of u.searchParams.keys()) {
    if (SECRET_PARAM_RE.test(k)) {
      return {
        category: "authenticated-or-secret-service",
        reason: `URL carries credential/token query parameter "${k}".`,
      };
    }
  }
  if (
    /(?:^|\/)oembed(?:\.json)?\/?$/i.test(pathname) ||
    (host === "vimeo.com" && /^\/api\/v2\/video\/\d+\.json$/.test(pathname))
  ) {
    return {
      category: "optional-third-party-embed",
      reason: "Optional third-party embed metadata (never auto-acquired; degrades gracefully offline).",
    };
  }
  if (
    (host === "fonts.google.com" && pathname.startsWith("/metadata/")) ||
    (host === "api.fontsource.org" &&
      (pathname === "/v1/fonts" ||
        /^\/v1\/(?:fonts|variable)\/[a-z0-9-]+$/.test(pathname)))
  ) {
    return {
      category: "build-required-public-metadata",
      reason: "Public font provider catalog/axes metadata required to resolve self-hosted font binaries.",
    };
  }
  if (
    host === "fonts.googleapis.com" ||
    host === "fonts.gstatic.com" ||
    (host === "cdn.jsdelivr.net" && pathname.startsWith("/fontsource/")) ||
    /\.(?:woff2?|ttf|otf|avif|webp|png|jpe?g|gif|bmp|tiff?)$/i.test(pathname) ||
    host === "images.unsplash.com" ||
    (host === "cdn.pixabay.com" && pathname.includes("/photo/"))
  ) {
    return {
      category: "build-required-static-asset",
      reason: "Static image or webfont binary/stylesheet URL.",
    };
  }
  return {
    category: "browser-runtime-api",
    reason: "Runtime or unclassified external endpoint; not downloaded at build time.",
  };
}

/**
 * Shared literal TanStack Start prebuild font script recognizer aligned with
 * Codex's `start-asset-script.ts`.
 */
export function recognizeStartFontAssetScript(
  files: readonly Readonly<{ path: string; content: string }>[],
): string | undefined {
  const pkg = files.find((f) => f.path === "package.json");
  if (!pkg || files.some((f) => ASTRO_CONFIG_RE.test(f.path))) return undefined;
  let parsed: {
    dependencies?: Record<string, unknown>;
    scripts?: Record<string, unknown>;
  };
  try {
    parsed = JSON.parse(pkg.content) as typeof parsed;
  } catch {
    return undefined;
  }
  if (!parsed?.dependencies?.["@tanstack/react-start"]) return undefined;
  const scripts = parsed.scripts;
  if (typeof scripts?.build !== "string") return undefined;
  const name = /^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$/.exec(
    scripts.build,
  )?.[1];
  if (!name || !Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") {
    return undefined;
  }
  const script = /^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$/.exec(
    scripts[name],
  )?.[1];
  if (
    script &&
    files.some(
      (f) =>
        f.path === script &&
        /\bfetch\s*\(\s*['"]https:\/\/fonts\.googleapis\.com\/css2?\?/.test(
          f.content,
        ),
    )
  ) {
    return script;
  }
  return undefined;
}

/**
 * Single pure demand precheck contract shared across frontend prompts,
 * static planning, and server/Codex orchestration (`external-asset-demand.ts`).
 */
export function mayHaveExternalAssetDemandContract(
  files: readonly Readonly<{ path: string; content: string }>[],
): Readonly<{ mayHaveDemand: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  const astroConfig = files.find((f) => ASTRO_CONFIG_RE.test(f.path));
  const startScript = astroConfig ? undefined : recognizeStartFontAssetScript(files);

  if (astroConfig && REMOTE_IMAGE_CONFIG_RE.test(astroConfig.content)) {
    reasons.push(`${astroConfig.path}: image domains/remotePatterns`);
  }
  if (astroConfig && REMOTE_FONT_CONFIG_RE.test(astroConfig.content)) {
    reasons.push(`${astroConfig.path}: fonts/fontProviders`);
  }
  if (
    astroConfig &&
    files.some(
      (f) =>
        f.content.includes("infer") &&
        /\.(?:astro|tsx|ts|jsx|js|mjs|mdx|md)$/i.test(f.path) &&
        INFER_REMOTE_IMAGE_RE.test(f.content),
    )
  ) {
    reasons.push("source: inferSize/inferRemoteSize");
  }
  if (startScript) {
    reasons.push(`${startScript}: build-time font request`);
  }
  return { mayHaveDemand: reasons.length > 0, reasons };
}
