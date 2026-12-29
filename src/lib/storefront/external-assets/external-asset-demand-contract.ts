/**
 * Shared pure demand contract for build-time external assets (Option A1).
 *
 * Keeps browser prechecks (`editor-source-import.tsx`), static dialog grouping
 * (`external-asset-static-plan.ts`), and server acquisition
 * (`theme-external-assets.service.ts`) aligned on one single source of truth,
 * with zero Node imports and zero site hardcoding.
 *
 * Start build-time font scripts follow Codex's `start-asset-script.ts`
 * contract (`^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$` ->
 * `^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$`).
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

/**
 * Exact User-Agent variants used by Astro's `unifont` Google Fonts provider so
 * offline builds (including Satori `/og.png` rendering which needs `.ttf`, plus
 * browser `@font-face` rules needing `.woff`/`.woff2`) receive every required
 * stylesheet and font binary — avoiding the 3-blob partial-fetch mismatch.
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
}>;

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

/**
 * Parses `fonts: [{ provider: fontProviders.google(), name, weights, styles }]`
 * entries from `astro.config.*` in a deterministic, side-effect-free way so
 * acquisition fetches the exact CSS2 URL(s) Astro's `unifont` requests.
 */
export function parseGoogleFontSpecsFromConfig(
  configSource: string,
): ParsedGoogleFontSpec[] {
  if (!/\bfontProviders\s*\.\s*google\s*\(/.test(configSource)) return [];
  const specs: ParsedGoogleFontSpec[] = [];
  const seen = new Set<string>();
  const scope = extractBalancedArray(configSource, "fonts") ?? configSource;

  // Match each `{ ... }` entry inside `fonts: [...]`.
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

    const weightsMatch = /\bweights\s*:\s*\[([^\]]*)\]/.exec(body);
    const weights: string[] = [];
    if (weightsMatch?.[1]) {
      const tokRe = /\b(\d{3})\b/g;
      let tm: RegExpExecArray | null;
      while ((tm = tokRe.exec(weightsMatch[1])) !== null) {
        if (!weights.includes(tm[1]!)) weights.push(tm[1]!);
      }
      // Handle variable weight range strings like "100 900"
      if (weights.length === 0) {
        const rangeMatch = /["'](\d{3})\s+(\d{3})["']/.exec(weightsMatch[1]);
        if (rangeMatch) weights.push(`${rangeMatch[1]}..${rangeMatch[2]}`);
      }
    }
    weights.sort((a, b) => Number(a.split("..")[0]) - Number(b.split("..")[0]));

    const stylesMatch = /\bstyles\s*:\s*\[([^\]]*)\]/.exec(body);
    const styles: ("normal" | "italic")[] = [];
    if (stylesMatch?.[1]) {
      if (/\bnormal\b/.test(stylesMatch[1])) styles.push("normal");
      if (/\bitalic\b/.test(stylesMatch[1])) styles.push("italic");
    }
    if (styles.length === 0) styles.push("normal");

    specs.push({
      name,
      weights: weights.length > 0 ? weights : ["400"],
      styles,
    });
  }

  // Fallback for configs where `fonts` entries have nested braces (e.g. `provider: fontProviders.google({...})`).
  if (specs.length === 0) {
    const nameRe = /\bname\s*:\s*["']([A-Za-z0-9 +_-]{1,64})["']/g;
    let m: RegExpExecArray | null;
    while ((m = nameRe.exec(scope)) !== null) {
      const name = m[1]!.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      specs.push({ name, weights: ["400"], styles: ["normal"] });
    }
  }
  return specs;
}

/**
 * Formats a `ParsedGoogleFontSpec` into the exact Google Fonts CSS2 URL shape
 * requested by Astro's `unifont` Google provider (e.g.
 * `https://fonts.googleapis.com/css2?family=Google%20Sans%20Code:ital,wght@0,300;...;1,700`).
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
