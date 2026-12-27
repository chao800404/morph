import { assertNoPlatformRoutes } from "../storefront-path";
import { spaShellConflict, validSpaRoutes } from "./theme-static-page-reader";
import { independentPublicHtml, nativeOfflineShell, nativeStartPages, nativeStartSpa } from "../theme-framework/native-start-ssg";
import { NATIVE_START_COMPILER_ID } from "../theme-framework/tanstack-start-native-build";
import {
  astroNonCollectionDynamicTemplates,
  astroStaticPagePaths,
} from "./astro-static-page-paths";
import { NATIVE_ASTRO_COMPILER_ID } from "../theme-framework/astro-native-build";
import type { StorefrontThemeBuildInput } from "../dto/storefront-theme-build.dto";
import { resolveSsgPageEligibility } from "../ssg-eligibility";
import { THEME_FRAMEWORK_ROUTES } from "../theme-framework/theme-routes";
import { resolveStorefrontRenderPolicy } from "../../validations/storefront-render-policy";
import type { CanonicalThemeStaticPage } from "./theme-build-artifact-store.types";
import {
  PRERENDER_CLIENT_DIRECTORY,
  prerenderedHtmlArtifactPath,
  isStaticPageRoute,
  themePrerenderOptions,
} from "./theme-prerender";

/**
 * The pages a build serves as static HTML, frozen into its canonical
 * manifest.
 *
 * Computed by the artifact store from the build's own immutable input — the
 * materialized source revision and the sealed content snapshot — and the
 * hashes the store itself took of the uploaded bytes. A runner's manifest
 * says nothing here. A release names one build, so the list a request reads
 * is always the active release's.
 *
 * Every page the sealed content asks to be static must be eligible
 * (`ssg-eligibility.ts`) and have its HTML in the build; otherwise the build
 * fails. An SSG claim is never dropped back to SSR silently.
 */
type StaticPageInput = {
  buildInput: StorefrontThemeBuildInput;
  nativeAstroStatic?: boolean;
  clientAssetsDirectory: string | undefined;
  files: ReadonlyArray<Readonly<{ path: string; sha256: string }>>;
  nativeHtml?: ReadonlyArray<
    Readonly<{ path: string; source: "public" | "spa-shell" | "prerender" }>
  >;
};

export function registerThemeStaticPages(args: StaticPageInput): CanonicalThemeStaticPage[] {
  const pages = collectThemeStaticPages(args);
  assertNoPlatformRoutes({ files: args.files, runtime: { staticPages: pages } });
  return pages;
}

function collectThemeStaticPages(args: StaticPageInput): CanonicalThemeStaticPage[] {
  const { buildInput } = args;
  const snapshot = buildInput.contentSnapshot;
  if (args.nativeAstroStatic) return registerAstroPages(args);
  if (!snapshot) return [];

  const framework = buildInput.framework ?? "tanstack-start";
  if (framework !== "tanstack-start") return [];
  if (buildInput.buildMode === "native") {
    if (buildInput.compilerId !== NATIVE_START_COMPILER_ID) return [];
    const spa = nativeStartSpa(buildInput.files);
    const paths = spa?.paths ?? nativeStartPages(buildInput.files);
    const offline = spa ? null : nativeOfflineShell(buildInput.files);
    if (!spa && !offline && !paths.length) return [];
    if (
      !snapshot.publicationId ||
      snapshot.storefrontId !== buildInput.storefrontId ||
      snapshot.themeId !== buildInput.themeId ||
      args.clientAssetsDirectory !== PRERENDER_CLIENT_DIRECTORY
    ) {
      throw new Error(
        "SSG_PAGE_NOT_ELIGIBLE: Missing sealed native build identity.",
      );
    }
    const routes = THEME_FRAMEWORK_ROUTES[framework](buildInput.files);
    if (offline) {
      const destinations = routes.routes.filter(route =>
        (route.path.replace(/\/+$/, "") || "/").toLowerCase() === offline.path.toLowerCase());
      if (destinations.length !== 1 || destinations[0]?.path !== offline.path ||
          !isStaticPageRoute(destinations[0])) {
        throw new Error("SPA_HTML_CONFLICT: No unique fixed offline page.");
      }
    }
    const expected = new Set(paths.map(prerenderedHtmlArtifactPath));
    const hashes = new Map<string, string>();
    const publicPaths = new Set(
      [...buildInput.files, ...(buildInput.binaryFiles ?? [])].map((file) =>
        file.path.toLowerCase(),
      ),
    );
    const aliases = new Map(
      paths.map((path) => [
        (PRERENDER_CLIENT_DIRECTORY + path).toLowerCase(),
        path,
      ]),
    );
    const nativeHtmlSource = new Map(
      (args.nativeHtml ?? []).map((entry) => [entry.path, entry.source]),
    );
    const pathSet = new Set(routes.routes.map(route =>
      route.path.replace(/\/+$/, "").normalize("NFC").toLowerCase() || "/"));
    let shell: CanonicalThemeStaticPage | undefined;
    const publicHtml = new Set<string>();
    const urlForHtmlArtifact = (artifactPath: string): string => {
      const rel = artifactPath.slice(PRERENDER_CLIENT_DIRECTORY.length + 1);
      if (/^index\.html?$/i.test(rel)) return "/";
      if (/\/index\.html?$/i.test(rel)) {
        return `/${rel.replace(/\/index\.html?$/i, "")}`;
      }
      const url = `/${rel}`;
      const clean = `/${rel.replace(/\.html?$/i, "")}`;
      return pathSet.has(clean.toLowerCase()) ? `${clean} (asset ${url})` : url;
    };
    for (const file of args.files) {
      const shadowedRoute = aliases.get(file.path.toLowerCase());
      if (shadowedRoute) {
        throw new Error(
          `SSG_PAGE_NOT_ELIGIBLE: Asset ${file.path} shadows static URL ${shadowedRoute}`,
        );
      }
      if (
        !file.path.startsWith(PRERENDER_CLIENT_DIRECTORY + "/") ||
        !/\.html?$/i.test(file.path)
      )
        continue;
      const source = nativeHtmlSource.get(file.path);
      const conflictUrl = urlForHtmlArtifact(file.path);
      if (file.path === (spa ?? offline)?.artifactPath) {
        const url = file.path.slice(PRERENDER_CLIENT_DIRECTORY.length);
        const conflict = spaShellConflict(
          file.path,
          [...pathSet].filter(path => path !== offline?.path.toLowerCase()),
          args.files.map((item) => item.path),
        );
        if (conflict) throw new Error(conflict);
        if (
          !routes.valid ||
          shell ||
          source !== "spa-shell" ||
          nativeHtmlSource.size !== args.nativeHtml?.length ||
          !/^[a-f0-9]{64}$/.test(file.sha256) ||
          publicPaths.has("public" + url.toLowerCase())
        ) {
          throw new Error(
            `SPA_HTML_CONFLICT: ${file.path} conflicts at URL ${url}`,
          );
        }
        const spaRoutes = offline ? [] : routes.routes
          .filter(isStaticPageRoute)
          .map((route) => route.path.replace(/\/+$/, "") || "/")
          .filter((route) => !paths.includes(route))
          .sort();
        if (!validSpaRoutes(spaRoutes)) {
          throw new Error(
            `SPA_HTML_CONFLICT: ${file.path} has ambiguous page destinations for URL ${url}`,
          );
        }
        shell = {
          path: url,
          artifactPath: file.path,
          sha256: file.sha256,
          spaRoutes,
        };
        continue;
      }
      if (source === "public" && independentPublicHtml(file.path, pathSet) &&
          !publicHtml.has(file.path) && !expected.has(file.path)) {
        publicHtml.add(file.path);
        continue;
      }
      if (source && source !== "prerender") {
        throw new Error(
          `SSG_PAGE_NOT_ELIGIBLE: Conflicting ${source} HTML file ${file.path} for URL ${conflictUrl}`,
        );
      }
      if (
        !expected.has(file.path) ||
        hashes.has(file.path) ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        publicPaths.has(
          file.path.toLowerCase().replace(/^runtime\/client\//, "public/"),
        )
      ) {
        const classification = source ?? (/\/_shell\.html?$/i.test(file.path) ? "spa-shell" : "HTML");
        throw new Error(
          `SSG_PAGE_NOT_ELIGIBLE: Conflicting ${classification} file ${file.path} for URL ${conflictUrl}`,
        );
      }
      hashes.set(file.path, file.sha256);
    }
    for (const [artifactPath, source] of nativeHtmlSource) {
      if (source === "spa-shell" && shell?.artifactPath === artifactPath) continue;
      if (source === "public" && publicHtml.has(artifactPath)) continue;
      if (source !== "prerender" || !expected.has(artifactPath)) {
        throw new Error(
          `SSG_PAGE_NOT_ELIGIBLE: Conflicting ${source} HTML file ${artifactPath} for URL ${urlForHtmlArtifact(artifactPath)}`,
        );
      }
    }
    const requiredShell = spa ?? offline;
    if (requiredShell && !shell) throw new Error(`INCOMPLETE_SPA_ARTIFACT: Missing ${requiredShell.artifactPath}`);
    const pages = [...paths].sort().map((path) => {
      if (
        !routes.valid ||
        routes.routes.filter(
          (route) => route.path === path && isStaticPageRoute(route),
        ).length !== 1
      ) {
        throw new Error(
          `SSG_PAGE_NOT_ELIGIBLE: No unique fixed page for ${path}`,
        );
      }
      const artifactPath = prerenderedHtmlArtifactPath(path);
      const sha256 = hashes.get(artifactPath);
      if (!sha256)
        throw new Error(`INCOMPLETE_SSG_ARTIFACT: Missing HTML for ${path}`);
      return { path, artifactPath, sha256 };
    });
    return shell ? [...pages,shell] : pages;
  }
  const registry = THEME_FRAMEWORK_ROUTES[framework](buildInput.files);
  if (!registry.valid) {
    if (claimsStaticHtml(snapshot)) {
      throw new Error(
        "SSG_PAGE_NOT_ELIGIBLE: The build's routes cannot be read, so no page can be verified for static HTML.",
      );
    }
    return [];
  }

  const claimed = themePrerenderOptions(snapshot, registry, true)?.pages ?? [];
  if (claimed.length === 0) return [];

  if (args.clientAssetsDirectory !== PRERENDER_CLIENT_DIRECTORY) {
    throw new Error(
      `SSG_PAGE_NOT_ELIGIBLE: Static HTML is only served from "${PRERENDER_CLIENT_DIRECTORY}".`,
    );
  }

  const hashes = new Map(args.files.map((file) => [file.path, file.sha256]));
  const pages: CanonicalThemeStaticPage[] = [];
  for (const { path } of claimed) {
    const eligibility = resolveSsgPageEligibility({
      framework,
      buildMode: buildInput.buildMode,
      files: buildInput.files,
      routePath: path,
    });
    if (!eligibility.eligible) {
      throw new Error(
        `SSG_PAGE_NOT_ELIGIBLE: ${path}: ${eligibility.code}: ${eligibility.detail}`,
      );
    }
    const artifactPath = prerenderedHtmlArtifactPath(path);
    const sha256 = hashes.get(artifactPath);
    if (!sha256) {
      throw new Error(`INCOMPLETE_SSG_ARTIFACT: Missing HTML for ${path}`);
    }
    pages.push({ path, artifactPath, sha256 });
  }
  return pages.sort((left, right) => left.path.localeCompare(right.path));
}

function registerAstroPages({
  buildInput,
  clientAssetsDirectory,
  files,
}: Parameters<typeof registerThemeStaticPages>[0]): CanonicalThemeStaticPage[] {
  const snapshot = buildInput.contentSnapshot;
  if (
    buildInput.framework !== "astro" ||
    buildInput.compilerId !== NATIVE_ASTRO_COMPILER_ID ||
    clientAssetsDirectory !== PRERENDER_CLIENT_DIRECTORY ||
    !snapshot?.publicationId ||
    snapshot.storefrontId !== buildInput.storefrontId ||
    snapshot.themeId !== buildInput.themeId
  ) {
    throw new Error(
      "ASTRO_STATIC_INPUT_INVALID: Expected a sealed Astro site.",
    );
  }
  const sealed = astroStaticPagePaths(
    buildInput.files,
    snapshot.collections ?? {},
  );
  // A named-param template that is not a collection route has the pages its
  // build emitted, which no input names. They are read from the files being
  // stored, never from the runner's manifest: each `<path>/index.html` that
  // is not a static or collection page is a candidate, and it is registered
  // only as a page of such a template (`astroStaticPagePaths`). Any other
  // HTML is still refused below.
  const sealedArtifacts = new Set(sealed.map(prerenderedHtmlArtifactPath));
  // This check is the boundary: a build's own record of its pages is not
  // consulted here and would authorize nothing. A Theme with such a template
  // is always judged with what was emitted, none included, so one with no
  // page at all is refused.
  const paths = astroNonCollectionDynamicTemplates(buildInput.files).length
    ? astroStaticPagePaths(
        buildInput.files,
        snapshot.collections ?? {},
        files.flatMap(({ path }) =>
          path.startsWith(clientAssetsDirectory + "/") &&
          path.endsWith("/index.html") &&
          !sealedArtifacts.has(path)
            ? [path.slice(clientAssetsDirectory.length, -"/index.html".length)]
            : [],
        ),
      )
    : sealed;
  const expected = new Set(paths.map(prerenderedHtmlArtifactPath));
  const pageAliases = new Set(
    paths.map((path) => (clientAssetsDirectory + path).toLowerCase()),
  );
  const hashes = new Map<string, string>();
  const seen = new Set<string>();
  for (const { path } of [
    ...buildInput.files,
    ...(buildInput.binaryFiles ?? []),
  ]) {
    if (path.startsWith("public/") && /\.html?$/i.test(path)) {
      throw new Error("ASTRO_STATIC_PUBLIC_HTML: " + path);
    }
  }
  for (const { path, sha256 } of files) {
    const key = path.normalize("NFC").toLowerCase();
    if (
      !path.startsWith(clientAssetsDirectory + "/") ||
      seen.has(key) ||
      pageAliases.has(key) ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      /[\\%?#\x00-\x1f\x7f]/.test(path) ||
      path
        .split("/")
        .some(
          (part) =>
            !part ||
            part.startsWith(".") ||
            /^(?:node_modules|wrangler(?:\..*)?|_headers|_redirects|_worker\.js|_routes\.json)$/i.test(
              part,
            ),
        ) ||
      /\.map$/i.test(path) ||
      (/\.html?$/i.test(path) && !expected.has(path))
    ) {
      throw new Error("ASTRO_STATIC_ARTIFACT_INVALID: " + path);
    }
    seen.add(key);
    hashes.set(path, sha256);
  }
  return paths.sort().map((path) => {
    const artifactPath = prerenderedHtmlArtifactPath(path);
    const sha256 = hashes.get(artifactPath);
    if (!sha256) throw new Error("ASTRO_STATIC_HTML_MISSING: " + artifactPath);
    return { path, artifactPath, sha256 };
  });
}

function claimsStaticHtml(
  snapshot: NonNullable<StorefrontThemeBuildInput["contentSnapshot"]>,
): boolean {
  return snapshot.documents.some(({ document }) => {
    if (document.websiteRenderPolicy?.mode === "ssg") return true;
    const resolved = resolveStorefrontRenderPolicy({ page: document.renderPolicy });
    return !resolved.success || resolved.policy.mode === "ssg";
  });
}

export {
  normalizedPagePath,
  readRegisteredStaticPages,
  type RegisteredStaticPagesRead,
} from "./theme-static-page-reader";
