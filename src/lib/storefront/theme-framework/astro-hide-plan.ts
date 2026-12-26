/**
 * D3 (M3b) Hide on Astro: the one plan of which mounts Core guards, shared by
 * the publish build, the publish check and the Live Preview (category D2
 * design §2.2-2.4; Codex review of the design, finding 7).
 *
 * For every static `.astro` page of the Theme's route registry, every
 * section a mount on it renders is classified on the page's own reading
 * (`classifyAstroHideCapability`); the supported mounts of a page are
 * guarded together (`applyAstroHideGuards`), as Start guards every supported
 * site whether or not its section is hidden now. A page whose guard cannot
 * be applied exactly keeps no site at all, so none of its sections counts
 * as hideable.
 *
 * Deterministic over (source, `ASTRO_HIDE_GUARD_VERSION`): a build that
 * records the version carries exactly these guards, and the publish check
 * re-plans the build's own source revision to know which hidden sections the
 * artifact removes. A page the parser cannot read right now makes the whole
 * plan unavailable (retryable), never a plan without that page's guards.
 *
 * The Live Preview gets the same plan as a generated file
 * (`ASTRO_HIDE_PREVIEW_PLAN_PATH`, `planAstroHidePreviewGuards`).
 */
import {
  classifyAstroHideCapability,
  type AstroHideCapability,
} from "../ast/astro-hide-capability";
import type { HideRefusalReason } from "../ast/theme-hide-capability";
import type { AstroParserBinding } from "../source-language/astro-parser-client";
import { astroSourceDigest } from "../source-language/astro-instance-identity";
import {
  readAstroRoute,
  reachableAstroModules,
  type AstroRouteReading,
} from "../source-language/astro-route-bindings";
import type { AstroProjection } from "../source-language/astro-source-language";
import { normalizeThemeSourcePath } from "../ast/theme-content-binding";
import type { parseAstroTemplate } from "../source-language/astro-parser-client";
import {
  resolveThemeContentCapabilitiesFromFiles,
  type ThemeContentCapabilityResolution,
} from "../theme-content-capability-resolver";
import {
  ASTRO_HIDE_GUARD_VERSION,
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
  applyAstroHideGuards,
  type AstroHideGuardSite,
} from "./astro-hide-guard";
import { themeRoutesFor } from "./theme-routes";

type SourceFile = Readonly<{ path: string; content: string }>;

/** One page's guards: the author file's digest they apply to, and the sites. */
export type AstroHidePagePlan = Readonly<{
  /** The page file, as the registry names it. */
  path: string;
  /** sha256 of the author's page text the sites are offsets into. */
  sha256: string;
  routePath: string;
  /** The parser's frontmatter end for exactly that text. */
  frontmatterEnd: number;
  sites: readonly AstroHideGuardSite[];
}>;

export type AstroHidePlan = Readonly<{
  version: typeof ASTRO_HIDE_GUARD_VERSION;
  pages: readonly AstroHidePagePlan[];
}>;

/** Why one section of one page is not guarded by the plan. */
export type AstroHidePlanRefusal = Readonly<{
  reason: HideRefusalReason;
  detail: string;
}>;

export type AstroHidePlanResult =
  | Readonly<{
      ok: true;
      plan: AstroHidePlan;
      /** The guarded text of each planned page, by path. */
      guarded: ReadonlyMap<string, string>;
      /** Per route path, per section: why it is not guarded. */
      refusals: ReadonlyMap<string, ReadonlyMap<string, AstroHidePlanRefusal>>;
    }>
  /** The parser could not answer now: the same files may plan later. */
  | Readonly<{ ok: false; retryable: true; detail: string }>
  /** These files can never be planned here (no parser for the toolchain). */
  | Readonly<{ ok: false; retryable: false; detail: string }>;

/**
 * How a build service asks for the plan of one source snapshot, built on the
 * toolchain its record names: the plan is read with that toolchain's
 * compiler (`astroParserForToolchainId`), never chosen again.
 */
export type AstroHideBuildPlanner = (
  files: readonly SourceFile[],
  build: Readonly<{ toolchainId: string | null }>,
) => Promise<AstroHidePlanResult>;

/** The static `.astro` pages of a Theme's registry, one per path. */
export function astroHidePlanPages(
  files: readonly SourceFile[],
): readonly Readonly<{ path: string; sourcePath: string }>[] {
  const routes = themeRoutesFor("astro", files);
  if (!routes.ok) return [];
  const pages = routes.registry.routes.filter(
    (route) => route.kind === "route" && !route.isEndpoint,
  );
  const counts = new Map<string, number>();
  for (const page of pages) counts.set(page.path, (counts.get(page.path) ?? 0) + 1);
  return pages
    .filter(
      (page) =>
        !page.dynamic &&
        page.sourcePath.endsWith(".astro") &&
        // A path two files serve is Astro's question, never guarded.
        counts.get(page.path) === 1,
    )
    .map((page) => ({ path: page.path, sourcePath: page.sourcePath }))
    .sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

/** Every section a mount on the page renders, by name. */
function sectionsOn(reading: AstroRouteReading): string[] {
  const names = new Set<string>();
  for (const instance of reading.identityInput.analysis.instances) {
    if (instance.section) names.add(instance.section);
    for (const slot of instance.sourceSlots) names.add(slot);
  }
  return [...names].sort();
}

/**
 * One page's guards on its reading: each section classified, the supported
 * sites applied together. `null` sites means the page's guard could not be
 * applied, with why.
 */
export function planAstroPageHideGuards(args: {
  reading: AstroRouteReading;
  files: readonly SourceFile[];
}):
  | Readonly<{
      ok: true;
      sites: readonly AstroHideGuardSite[];
      code: string;
      frontmatterEnd: number;
      refusals: ReadonlyMap<string, AstroHidePlanRefusal>;
    }>
  | Readonly<{
      ok: false;
      refusals: ReadonlyMap<string, AstroHidePlanRefusal>;
    }> {
  const { reading, files } = args;
  const routeFile = reading.identityInput.routeFile;
  const source = files.find((file) => file.path === routeFile)?.content;
  const refusals = new Map<string, AstroHidePlanRefusal>();
  const sites: AstroHideGuardSite[] = [];
  for (const sectionId of sectionsOn(reading)) {
    const capability: AstroHideCapability = classifyAstroHideCapability({
      reading,
      files,
      sectionId,
    });
    if (capability.kind === "supported") {
      sites.push({
        start: capability.site.start,
        end: capability.site.end,
        slot: sectionId,
      });
    } else {
      refusals.set(sectionId, {
        reason: capability.reason,
        detail: capability.detail,
      });
    }
  }
  const frontmatterEnd = reading.identityInput.template.frontmatter?.[1];
  const refuseAll = (detail: string) => {
    for (const site of sites) {
      refusals.set(site.slot, { reason: "unsupported-shape", detail });
    }
    return { ok: false as const, refusals };
  };
  if (typeof source !== "string") {
    return refuseAll(`${routeFile} is not in the snapshot`);
  }
  if (typeof frontmatterEnd !== "number") {
    return refuseAll(`${routeFile} has no frontmatter to add the guard to`);
  }
  const guarded = applyAstroHideGuards({
    source,
    frontmatterEnd,
    routePath: reading.route.path,
    sites,
  });
  if (!guarded.ok) return refuseAll(guarded.detail);
  return { ok: true, sites, code: guarded.code, frontmatterEnd, refusals };
}

/**
 * The Theme's whole plan on one source snapshot. Pages with no supported
 * site are left out (nothing to guard, nothing to apply).
 */
export async function planAstroHideGuards(args: {
  binding: AstroParserBinding | null | undefined;
  files: readonly SourceFile[];
}): Promise<AstroHidePlanResult> {
  const pages: AstroHidePagePlan[] = [];
  const guarded = new Map<string, string>();
  const refusals = new Map<string, ReadonlyMap<string, AstroHidePlanRefusal>>();
  const planPages = astroHidePlanPages(args.files);
  const contentByPath = new Map<string, string>();
  let uniquePaths = true;
  for (const file of args.files) {
    const path = normalizeThemeSourcePath(file.path);
    if (contentByPath.has(path)) {
      uniquePaths = false;
      break;
    }
    contentByPath.set(path, file.content);
  }
  const routeUses = new Map<string, number>();
  const nonRouteUses = new Map<string, number>();
  const reachableByPage: string[][] = [];
  if (uniquePaths) {
    for (const page of planPages) {
      const routeFile = normalizeThemeSourcePath(page.sourcePath);
      const reachable = contentByPath.has(routeFile)
        ? reachableAstroModules(routeFile, contentByPath)
        : [];
      reachableByPage.push(reachable);
      for (const path of reachable) {
        const source = contentByPath.get(path);
        if (source === undefined) continue;
        const bucket = path === routeFile ? routeUses : nonRouteUses;
        bucket.set(source, (bucket.get(source) ?? 0) + 1);
      }
    }
  }
  const templates = new Map<
    string,
    Awaited<ReturnType<typeof parseAstroTemplate>>
  >();
  const projectionEntries = new Map<string, AstroProjection>();
  const templateCache = {
    get: (source: string) => templates.get(source),
    set: (
      source: string,
      value: Awaited<ReturnType<typeof parseAstroTemplate>>,
    ) => {
      if ((routeUses.get(source) ?? 0) > 1) {
        templates.set(source, value);
      }
    },
  };
  const projectionCache = {
    get: (source: string) => projectionEntries.get(source),
    set: (source: string, value: AstroProjection) => {
      if ((nonRouteUses.get(source) ?? 0) > 1) {
        projectionEntries.set(source, value);
      }
    },
  };
  let capabilitiesCache: ThemeContentCapabilityResolution | undefined;
  const sharedCapabilities = () =>
    (capabilitiesCache ??= resolveThemeContentCapabilitiesFromFiles(args.files));
  for (let index = 0; index < planPages.length; index += 1) {
    const page = planPages[index]!;
    const routeFile = normalizeThemeSourcePath(page.sourcePath);
    const reachable = uniquePaths ? (reachableByPage[index] ?? []) : [];
    let reading: Awaited<ReturnType<typeof readAstroRoute>>;
    try {
      reading = await readAstroRoute({
        binding: args.binding,
        files: args.files,
        route: { path: page.path, sourcePath: page.sourcePath, dynamic: false },
        templateCache,
        projectionCache,
        sharedCapabilities,
      });
    } finally {
      for (const path of reachable) {
        const source = contentByPath.get(path);
        if (source === undefined) continue;
        if (path === routeFile) {
          const left = (routeUses.get(source) ?? 1) - 1;
          if (left <= 0) {
            routeUses.delete(source);
            templates.delete(source);
          } else {
            routeUses.set(source, left);
          }
        } else {
          const left = (nonRouteUses.get(source) ?? 1) - 1;
          if (left <= 0) {
            nonRouteUses.delete(source);
            projectionEntries.delete(source);
          } else {
            nonRouteUses.set(source, left);
          }
        }
      }
    }
    if (!reading.ok) {
      if (reading.class === "temporarily-unconfirmable") {
        return {
          ok: false,
          retryable: true,
          detail: `${page.sourcePath}: ${reading.detail}`,
        };
      }
      // Author syntax or a shape the reading refuses: nothing on the page
      // is guarded, so none of its sections can be hidden.
      refusals.set(
        page.path,
        new Map([
          [
            "*",
            {
              reason:
                reading.class === "author-syntax"
                  ? "source-unconfirmed"
                  : "unsupported-shape",
              detail: reading.detail,
            },
          ],
        ]),
      );
      continue;
    }
    const planned = planAstroPageHideGuards({ reading, files: args.files });
    refusals.set(page.path, planned.refusals);
    if (!planned.ok || planned.sites.length === 0) continue;
    const plannedRouteFile = reading.identityInput.routeFile;
    const source = args.files.find(
      (file) => file.path === plannedRouteFile,
    )!.content;
    pages.push({
      path: plannedRouteFile,
      sha256: await astroSourceDigest(source),
      routePath: page.path,
      frontmatterEnd: planned.frontmatterEnd,
      sites: planned.sites,
    });
    guarded.set(plannedRouteFile, planned.code);
  }
  return {
    ok: true,
    plan: { version: ASTRO_HIDE_GUARD_VERSION, pages },
    guarded,
    refusals,
  };
}

export { ASTRO_HIDE_PREVIEW_PLAN_PATH };

/**
 * One fixed `.astro` page of the preview. Every such page is listed, guarded
 * or not: the plugin adds to each a check that throws when the page's
 * Document hides a section this entry does not guard on exactly this text
 * (`sha256`), so a page Core could not plan, or whose text changed since the
 * plan, fails that response instead of rendering a hidden section.
 * `sha256` and `frontmatterEnd` are null exactly when `sites` is empty.
 */
export type AstroHidePreviewPage = Readonly<{
  path: string;
  routePath: string;
  sha256: string | null;
  frontmatterEnd: number | null;
  sites: readonly AstroHideGuardSite[];
}>;

export type AstroHidePreviewPlan = Readonly<{
  version: typeof ASTRO_HIDE_GUARD_VERSION;
  pages: readonly AstroHidePreviewPage[];
  /**
   * sha256 of every `.astro` file under `src/` in the snapshot the plan was
   * made of, by path: the plan's coverage. An `.astro` file the dev server
   * serves with other text (another tab's sync at the same generation, a
   * page added since) was never judged by the plan, so the locate plugin
   * fails it while any Document the plan lists hides a section (Codex D2
   * diff review, finding 7, third). Empty when the plan could not be made.
   */
  sources: Readonly<Record<string, string>>;
}>;

/** The files a preview plan's coverage names: `.astro` under `src/`. */
const isCoveredAstroSource = (path: string) =>
  path.startsWith("src/") && path.endsWith(".astro");

/** The plan's coverage of one snapshot: each `src/**.astro` file's sha256. */
export async function astroHidePreviewSources(
  files: readonly SourceFile[],
): Promise<Record<string, string>> {
  const sources: Record<string, string> = {};
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    if (isCoveredAstroSource(file.path)) {
      sources[file.path] = await astroSourceDigest(file.content);
    }
  }
  return sources;
}

/**
 * Every static `.astro` page of the registry, a path two files serve
 * included (each is checked; neither is guarded).
 */
function astroHidePreviewPages(
  files: readonly SourceFile[],
): readonly Readonly<{ path: string; sourcePath: string }>[] {
  const routes = themeRoutesFor("astro", files);
  if (!routes.ok) return [];
  return routes.registry.routes
    .filter(
      (route) =>
        route.kind === "route" &&
        !route.isEndpoint &&
        !route.dynamic &&
        route.sourcePath.endsWith(".astro"),
    )
    .map((route) => ({ path: route.path, sourcePath: route.sourcePath }))
    .sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

/**
 * The preview's plan from a Theme plan of the same files, or, with none (the
 * parser unavailable, no binding), every page unguarded: a hidden section
 * then fails its page's response until a plan can be made (fail closed).
 * Synchronous, so the workspace planner can lay out the fail-closed plan
 * when its caller computed none.
 */
export function astroHidePreviewPlanFrom(
  files: readonly SourceFile[],
  result: AstroHidePlanResult | null,
  /** `astroHidePreviewSources(files)`; none covers nothing (fail closed). */
  sources: Readonly<Record<string, string>> = {},
): AstroHidePreviewPlan {
  const planned = new Map(
    result?.ok ? result.plan.pages.map((page) => [page.path, page]) : [],
  );
  return {
    version: ASTRO_HIDE_GUARD_VERSION,
    sources,
    pages: astroHidePreviewPages(files).map((page) => {
      const guarded = planned.get(page.sourcePath);
      return guarded && guarded.routePath === page.path
        ? {
            path: guarded.path,
            routePath: guarded.routePath,
            sha256: guarded.sha256,
            frontmatterEnd: guarded.frontmatterEnd,
            sites: guarded.sites,
          }
        : {
            path: page.sourcePath,
            routePath: page.path,
            sha256: null,
            frontmatterEnd: null,
            sites: [],
          };
    }),
  };
}

/** The preview's plan of one source snapshot, made with the parser. */
export async function planAstroHidePreviewGuards(args: {
  binding: AstroParserBinding | null | undefined;
  files: readonly SourceFile[];
}): Promise<AstroHidePreviewPlan> {
  let result: AstroHidePlanResult | null = null;
  try {
    result = await planAstroHideGuards(args);
  } catch {
    // Anything the plan could not finish is no plan: fail closed.
    result = null;
  }
  return astroHidePreviewPlanFrom(
    args.files,
    result,
    await astroHidePreviewSources(args.files),
  );
}

/** The plan file's text: stable key order, so an unchanged plan is unchanged bytes. */
export function astroHidePreviewPlanText(plan: AstroHidePreviewPlan): string {
  return `${JSON.stringify({
    version: plan.version,
    pages: plan.pages.map((page) => ({
      path: page.path,
      routePath: page.routePath,
      sha256: page.sha256,
      frontmatterEnd: page.frontmatterEnd,
      sites: page.sites.map((site) => ({
        start: site.start,
        end: site.end,
        slot: site.slot,
      })),
    })),
    sources: Object.fromEntries(
      Object.keys(plan.sources)
        .sort()
        .map((path) => [path, plan.sources[path]]),
    ),
  })}\n`;
}

/**
 * Whether the plan hides `sectionId` on the page at `routePath`, or why not.
 * A section the page renders nowhere is `no-call-site`.
 */
export function astroHidePlanVerdict(
  result: Extract<AstroHidePlanResult, { ok: true }>,
  routePath: string,
  sectionId: string,
): Readonly<{ ok: true }> | Readonly<{ ok: false } & AstroHidePlanRefusal> {
  const page = result.plan.pages.find((entry) => entry.routePath === routePath);
  if (page?.sites.some((site) => site.slot === sectionId)) return { ok: true };
  const pageRefusals = result.refusals.get(routePath);
  const refusal = pageRefusals?.get(sectionId) ?? pageRefusals?.get("*");
  if (refusal) return { ok: false, ...refusal };
  return {
    ok: false,
    reason: "no-call-site",
    detail: pageRefusals
      ? `nothing on ${routePath} renders ${sectionId}`
      : `${routePath} is not a fixed .astro page of this Theme`,
  };
}
