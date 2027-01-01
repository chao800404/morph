import { sealStaffPaths } from "../staff-paths";
import {
  assertNoPersistedPlatformRoutes,
  assertNoPlatformRoutes,
} from "../storefront-path";
import {
  findRemovedMappedRoutes,
  mappedRouteRemovedMessage,
  PUBLISH_MAPPED_ROUTE_REMOVED,
} from "../service/mapped-route-publish-check";
import { readRegisteredStaticPages } from "../compiler/theme-static-page-reader";
import {
  requiresStaticAstroVerification,
  type verifyStaticAstroRelease,
} from "../service/astro-static-release";
import { env } from "cloudflare:workers";
import {
  PUBLISH_HIDDEN_SECTION_UNSUPPORTED,
  SECTION_SOURCE_UNCONFIRMED,
  SELECTION_SOURCE_CONFLICT,
  TEMPLATE_DRAFT_CONFLICT,
  TEMPLATE_DRAFT_GENERATION_MISMATCH,
  THEME_FRAMEWORK_UNAVAILABLE,
  sectionSourceRefusalMessage,
} from "@/lib/storefront/theme-write-errors";
import { getDb } from "@/db";
import { withReleaseNote } from "@/lib/storefront/release-note";
import {
  storefronts,
  storefrontThemes,
  storefrontThemeTemplates,
  storefrontThemeTemplateRevisions,
  storefrontThemeRevisions,
  storefrontThemeBuilds,
  storefrontThemeFiles,
  storefrontReleases,
  storefrontContentPublicationItems,
  storefrontPages,
  storefrontPageRevisions,
} from "@/db/storefront.schema";
import {
  SOURCE_ANALYSIS_ROUTE_STRUCTURE,
  isSourceAnalysisRouteStructure,
  type StorefrontThemeEditorDTO,
} from "@/lib/storefront/dto/storefront-theme.dto";
import {
  routePageInThemeSource,
  themeRoutesFor,
} from "@/lib/storefront/theme-framework/theme-routes";
import {
  astroParserForFiles,
  astroParserForToolchainId,
  parseAstroTemplate,
} from "@/lib/storefront/source-language/astro-parser-client";
import {
  readAstroElements,
  type AstroElement,
} from "@/lib/storefront/ast/astro-element-source";
import {
  readComponentUses,
  withTextExpressions,
  type AstroComponentUse,
} from "@/lib/storefront/ast/text-origin";
import { projectAstroTemplate } from "@/lib/storefront/source-language/astro-source-language";
import { THEME_TOOLCHAIN_HINT_PATHS } from "@/lib/storefront/theme-framework/theme-toolchain-selection";
import { THEME_LOCKFILE_PATHS } from "@/lib/storefront/theme-framework/theme-package-files";
import { astroDynamicPageAt } from "@/lib/storefront/compiler/astro-dynamic-page";
import { analyzeAstroCollectionEntry } from "@/lib/storefront/ast/collection-entry-provenance";
import type { CollectionRouteReading } from "@/lib/storefront/collections/collection-route-reading";
import { astroSourceDigest } from "@/lib/storefront/source-language/astro-instance-identity";
import {
  astroBindingRefusal,
  astroRouteBindingsView,
  astroServerIslandRanges,
  readAstroRoute,
  refusedAstroRouteBindingsView,
  type AstroBindingRefusal,
  type AstroRouteBindingsView,
  type AstroRouteHideVerdict,
  type AstroRouteHideView,
  type AstroRouteReading,
} from "@/lib/storefront/source-language/astro-route-bindings";
import { verifyAstroSectionWriteIdentity } from "@/lib/storefront/source-language/astro-instance-identity";
import { parseAstroInstanceIdentity } from "@/lib/storefront/theme-framework/astro-preview-locate";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { storefrontThemeBuildDal } from "./storefront-theme-build.dal";
import { serializeThemeBuildContentDocuments } from "../compiler/theme-compiler-hasher";
import {
  COLLECTIONS_DECLARATION_PATH,
  parseCollectionsDeclaration,
} from "../collections/collection-declaration";
import {
  assertCollectionPublishLimits,
  projectCollectionEntries,
  serializeThemeBuildCollections,
} from "../collections/collection-projection";
import { storefrontPageDocumentSchema } from "@/lib/validations/storefront-page";
import { updateStorefrontThemeRenderPolicyInputSchema } from "@/lib/validations/storefront-theme";
import type { z } from "zod";
import { normalizeDocumentRowIds } from "@/lib/storefront/editor/normalize-row-ids";
import { sameContent } from "@/lib/storefront/editor/pending-content-write";
import { ASTRO_DEFERRED_TYPES } from "@/lib/storefront/editor/astro-inspector-write";
import {
  readComponentSourcePaths,
  resolveThemeContentCapabilities,
} from "@/lib/storefront/theme-content-capability-resolver";
import {
  analyzeB1Route,
  findB1WriteProvenanceFailure,
  type B1Claim,
  type B1Instance,
} from "@/lib/storefront/ast/theme-content-provenance";
import { normalizeThemeSourcePath } from "@/lib/storefront/ast/theme-content-binding";
import {
  buildThemeRouteRegistry,
  isThemePageRoute,
  staticThemePageRoutesAt,
} from "@/lib/storefront/compiler/theme-route-registry";
import {
  isPublishAlreadyLive,
  readDeployedThemeBuildId,
  readDeployedThemeWorkerPolicyVersion,
  isDeployedUnderCurrentPolicy,
} from "@/lib/storefront/service/theme-worker-deployment-state";
import { readDeployedSiteSecretVersions } from "@/lib/storefront/service/site-secret-deployment-state";
import { isNativeWranglerContractArtifact } from "@/lib/storefront/service/theme-worker-deployment-plan";
import { nativeProductionAdmission } from "@/lib/storefront/theme-framework/native-start-proof";
import {
  sourceSectionIdentity,
  deriveThemeLayoutSections,
  deriveThemeRouteSections,
  type ThemeRouteSectionResult,
} from "@/lib/storefront/compiler/theme-route-sections";
import { templateSectionWriteBase } from "../content/template-section-write-base";
import { carryStoredRowValues } from "../content/carry-stored-row-values";
import {
  assertPublishHiddenSections,
  assertSectionHideSupported,
  findAstroPublishHiddenSectionProblems,
  findPublishHiddenSectionProblems,
  partitionPublishHiddenItems,
  sectionHideRefusal,
} from "../content/section-hide-check";
import {
  astroHidePlanVerdict,
  planAstroHideGuards,
  planAstroPageHideGuards,
} from "../theme-framework/astro-hide-plan";
import { hideRefusalMessage } from "../ast/theme-hide-capability";
import {
  buildAstroHideGuardVersion,
  buildHideGuardVersion,
} from "../compiler/theme-morph-sdk";
import { workerGuardPublishProblem } from "../compiler/theme-worker-guard-version";
import { toolchainPublishProblem } from "../theme-framework/theme-toolchains";
import {
  contentTargetForRoutePath,
  normalizeRoutePath,
  routeTemplatePathForRequest,
  templateTypeForRoutePath,
} from "@/lib/storefront/theme-template-routes";
import { assetDal } from "@/lib/asset/dal/asset.dal";
import {
  filterSectionContentProps,
  sectionContentFieldKeys,
} from "@/lib/storefront/content/section-content-manifest";
import { INVALID_CONTENT_FIELD_ERROR } from "@/lib/storefront/theme-content-capabilities";
import { extractThemeDocumentComponentRefs } from "@/lib/storefront/theme-content-capability-shadow";
import {
  collectMediaAssetIds,
  verifyMediaReferences,
} from "@/lib/storefront/theme-media-verification";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  max,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import {
  recordedThemePreviewRuntime,
  THEME_PREVIEW_RUNTIMES,
  themeFrameworkAllowsPreviewRuntime,
  type ThemePreviewRuntime,
} from "@/lib/storefront/theme-preview-runtime";
import { starterPlanFilesRequiringStartPreview } from "@/lib/storefront/starter-upgrade-start-preview";
import { storefrontThemeFileDal } from "./storefront-theme-file.dal";

const revisionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function routePathForTemplateType(type: string): string | null {
  if (type === "index") return "/";
  const segment =
    type === "product"
      ? "products"
      : type === "collection"
        ? "collections"
        : type === "page"
          ? "pages"
          : type === "blog"
            ? "blogs"
            : null;
  return segment ? `/${segment}/` : null;
}

type ThemeRouteRegistry = ReturnType<typeof buildThemeRouteRegistry>;

/** The route a template's stored document is read through by default. */
function findDefaultTemplateRoute(registry: ThemeRouteRegistry, type: string) {
  const expectedPath = routePathForTemplateType(type);
  if (!expectedPath) return null;
  return (
    registry.routes.find(
      (candidate) =>
        // A page, by the one page rule: a pathless layout at "/" sorts
        // before `index.tsx` and is not what renders the template.
        isThemePageRoute(candidate, registry.routes) &&
        (expectedPath === "/"
          ? candidate.path === "/"
          : candidate.path.startsWith(expectedPath)),
    ) ?? null
  );
}

/**
 * The registry route a route template is bound to: the page at its path, by
 * the one page rule (`isStaticThemePageRoute`), never a layout, a pathless
 * layout or a handler-only route that happens to sit at the same path.
 */
function findBoundTemplateRoute(
  registry: ThemeRouteRegistry,
  routePath: string,
) {
  return staticThemePageRoutesAt(registry.routes, routePath)[0] ?? null;
}

function deriveTemplateRouteStructure(args: {
  type: string;
  /** Set for a document one route owns; that route, not a guess by type. */
  routePath?: string | null;
  files: readonly { path: string; content: string }[];
}): ThemeRouteSectionResult | null {
  if (args.type === "layout") return deriveThemeLayoutSections(args.files);
  const registry = buildThemeRouteRegistry(args.files);
  if (!registry.valid) return null;
  const route = args.routePath
    ? findBoundTemplateRoute(registry, args.routePath)
    : findDefaultTemplateRoute(registry, args.type);
  if (!route) return null;
  return deriveThemeRouteSections(args.files, route.sourcePath);
}

/**
 * Why Design may not write this Theme's sections at all, or null when it may.
 *
 * Every Design write is judged against the Theme's source, and Morph reads
 * only TanStack Start's: `src/routes/`, `content(slot)`, the B1 call sites.
 * An Astro Theme's pages are `.astro` files, which nothing here parses yet
 * (L1.5b). Judged as Start source, such a Theme would have no route files,
 * and so fall into the legacy path that lets the stored Document stand in
 * for the source; a Theme that also carries Start's files would be judged
 * against files that framework never renders. So any recorded framework but
 * Start is refused here, before the files are looked at. NULL is a Theme
 * from before frameworks were recorded, which is Start (storefront.schema.ts).
 */
export function designWritesUnavailableReason(
  framework: string | null | undefined,
): string | null {
  if (framework === null || framework === undefined) return null;
  if (framework === "tanstack-start") return null;
  return `Design cannot change ${framework} Themes yet. Edit the source in Code mode.`;
}

/**
 * The Design writes judged per operation and framework (M2 C5), replacing
 * #346's blanket refusal for exactly these two on an Astro Theme:
 *
 * - `section-values`: Astro only through Core's own proof on the snapshot it
 *   writes against: parse → Astro B1 profile → instance identity and
 *   component digest → field allowlist → the same Document CAS as Start
 *   (`resolveAstroSectionWrite`).
 * - `route-document-create`: an empty row for a page the Astro registry
 *   lists (kind route, not an endpoint, not dynamic). Writes no content,
 *   so it needs no parser.
 *
 * Every other operation (reorder, rename, add, bind, delete, text
 * promotion, page files) still asks `designWritesUnavailableReason`, which
 * refuses Astro. `via` names the path a permitted write takes.
 */
export type DesignWriteOperation = "section-values" | "route-document-create";

export function designWriteCapability(
  framework: string | null | undefined,
  // Named at every call so the operations stay explicit; both answer alike.
  _operation: DesignWriteOperation,
):
  | Readonly<{ ok: true; via: "start" | "astro" }>
  | Readonly<{ ok: false; reason: string }> {
  if (framework === "astro") return { ok: true, via: "astro" };
  const unavailable = designWritesUnavailableReason(framework);
  return unavailable
    ? { ok: false, reason: unavailable }
    : { ok: true, via: "start" };
}

export const LEGACY_LAYOUT_DESIGN_WRITE_REASON =
  "This layout does not read Design content. Upgrade the Starter to edit it here, or edit it in Code mode.";

/**
 * Whether the Theme's routes are wrapped by a shell that never reads the
 * layout Document: no `content(...)` slot, as in Starter v11 and v15.
 *
 * The renderer merges the layout Document only through the shell's slots
 * (`renderSafeThemeRoute`), so anything written there — a value, a hidden
 * flag, an order, a name — is stored and never shown. Such writes are
 * refused, not accepted as a fake success; the Starter upgrade replaces an
 * untouched copy of these shells with one that renders slots. A Theme with no
 * route files has no source opinion and is left to the stored Document.
 */
function layoutIgnoresDocument(
  files: readonly { path: string; content: string }[],
  derived: ThemeRouteSectionResult = deriveThemeLayoutSections(files),
): boolean {
  return (
    !derived.hasContentImport &&
    derived.sections.length === 0 &&
    files.some((file) => file.path.startsWith("src/routes/"))
  );
}

type SectionSourceComponent =
  /** The source confirms which component renders the section. */
  | Readonly<{
      kind: "confirmed";
      componentRef: string;
      componentSourcePath: string;
      /** The route or layout file whose `content(slot)` renders it. */
      callSitePath: string;
    }>
  /**
   * The source has no say: a Theme from before route-owned structure. Only
   * here may the ref the Document stored stand in for the source.
   */
  | Readonly<{ kind: "legacy" }>
  /**
   * The source owns this structure and cannot vouch for the section.
   * `notRendered`: the source is fine but renders no such section.
   */
  | Readonly<{ kind: "unconfirmed"; reason: string; notRendered?: true }>;

/**
 * The component the saved source renders for one section.
 *
 * A content write is checked against this component's declared fields, never
 * against the ref the Document happens to store: the stored ref is whatever
 * the section rendered when it was last saved, and a section that has since
 * moved onto a page-owned copy, or been rebound in Code mode, would otherwise
 * be validated against a component it no longer renders.
 *
 * Fail closed. Once a route (or the layout) decides its structure through
 * `content(...)`, a section it cannot confirm is refused — diagnostics, an
 * undeclared slot, a named route that is not there or not this template's —
 * rather than checked against a component that may no longer render at all.
 * The stored ref is used only where the source has no opinion: a Theme with no
 * route files, or a route that never adopted `content(...)`. A layout that
 * never adopted it is refused instead (`layoutIgnoresDocument`).
 *
 * `routePath` names the route the editor is showing, because one template can
 * sit behind several routes and the default pick is only a guess. It selects
 * among routes the saved source declares; it never names a file to read.
 */
export function resolveSectionSourceComponent(args: {
  /** The Theme's recorded framework; see `designWritesUnavailableReason`. */
  framework: string | null;
  templateType: string;
  /** Set for a document one route owns. */
  templateRoutePath?: string | null;
  sectionId: string;
  files: readonly { path: string; content: string }[];
  routePath?: string;
}): SectionSourceComponent {
  const fromSections = (
    derived: ReturnType<typeof deriveThemeRouteSections>,
    owner: string,
  ): SectionSourceComponent => {
    const ownsStructure =
      derived.hasContentImport || derived.sections.length > 0;
    if (!ownsStructure) return { kind: "legacy" };
    if (derived.diagnostics.length > 0) {
      return {
        kind: "unconfirmed",
        reason: `${owner} has errors: ${derived.diagnostics[0]}`,
      };
    }
    const section = derived.sections.find(
      (candidate) => candidate.slotId === args.sectionId,
    );
    if (!section) {
      return {
        kind: "unconfirmed",
        reason: `${owner} does not render section "${args.sectionId}".`,
        notRendered: true,
      };
    }
    if (section.missingComponentSourcePath) {
      return {
        kind: "unconfirmed",
        reason: `Section "${args.sectionId}" renders ${section.missingComponentSourcePath}, which is not in the Theme.`,
      };
    }
    return {
      kind: "confirmed",
      componentRef: section.componentRef,
      componentSourcePath: section.componentSourcePath,
      callSitePath: section.routeSourcePath,
    };
  };

  const unavailable = designWritesUnavailableReason(args.framework);
  if (unavailable) return { kind: "unconfirmed", reason: unavailable };

  if (args.templateType === "layout") {
    const derived = deriveThemeLayoutSections(args.files);
    // A stated limitation, not a Design edit: judged by this Theme's layout
    // source alone, never its Starter version, such a shell's shared sections
    // are not Design-editable through the Document until the layout reads
    // `content(...)` (the Starter upgrade, or an edit in Code mode). Source
    // default edits proven on the canvas are a separate path and stay open.
    if (layoutIgnoresDocument(args.files, derived)) {
      return { kind: "unconfirmed", reason: LEGACY_LAYOUT_DESIGN_WRITE_REASON };
    }
    return fromSections(derived, "The layout");
  }

  const hasRouteFiles = args.files.some((file) =>
    file.path.startsWith("src/routes/"),
  );
  if (!hasRouteFiles) return { kind: "legacy" };
  const registry = buildThemeRouteRegistry(args.files);
  if (!registry.valid) {
    return {
      kind: "unconfirmed",
      reason: "The Theme routes have errors. Fix them in Code mode first.",
    };
  }
  let route: ThemeRouteRegistry["routes"][number] | null;
  if (args.templateRoutePath) {
    // The document names its route; a write from any other route is aimed at
    // a document it does not own.
    if (
      args.routePath !== undefined &&
      routeTemplatePathForRequest(args.routePath) !== args.templateRoutePath
    ) {
      return {
        kind: "unconfirmed",
        reason: `This document holds content for ${args.templateRoutePath}, not ${args.routePath}. Refresh the editor.`,
      };
    }
    route = findBoundTemplateRoute(registry, args.templateRoutePath);
    if (!route) {
      return {
        kind: "unconfirmed",
        reason: `Route ${args.templateRoutePath} is no longer in the Theme.`,
      };
    }
  } else if (args.routePath !== undefined) {
    // The page at the path (a pattern included), never a pathless layout
    // sorted before it: `_marketing.tsx` sits at "/" beside `index.tsx`.
    route =
      registry.routes.find(
        (candidate) =>
          candidate.path === args.routePath &&
          isThemePageRoute(candidate, registry.routes),
      ) ?? null;
    if (!route || templateTypeForRoutePath(route.path) !== args.templateType) {
      return {
        kind: "unconfirmed",
        reason: `Route "${args.routePath}" is not a route of this template. Refresh the editor.`,
      };
    }
  } else {
    route = findDefaultTemplateRoute(registry, args.templateType);
    if (!route) {
      return {
        kind: "unconfirmed",
        reason: "No route renders this template.",
      };
    }
  }
  return fromSections(
    deriveThemeRouteSections(args.files, route.sourcePath),
    route.sourcePath,
  );
}

/**
 * The Theme, only if it belongs to this storefront and neither is deleted:
 * the ownership check every editor read starts from (`findEditorContext`,
 * `readRouteBindings`). Null otherwise.
 */
async function readOwnedTheme(storefrontId: string, themeId: string) {
  const db = await getDb();
  const [context] = await db
    .select({
      storefrontId: storefronts.id,
      storefrontName: storefronts.name,
      storefrontDomain: storefronts.domain,
      storefrontStatus: storefronts.status,
      activeReleaseId: storefronts.activeReleaseId,
      themeId: storefrontThemes.id,
      themeName: storefrontThemes.name,
      themeStatus: storefrontThemes.status,
      themeReleaseGeneration: storefrontThemes.releaseGeneration,
      themeFramework: storefrontThemes.framework,
      themePreviewRuntime: storefrontThemes.previewRuntime,
      themeSourceGeneration: storefrontThemes.sourceGeneration,
    })
    .from(storefrontThemes)
    .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
    .where(
      and(
        eq(storefronts.id, storefrontId),
        eq(storefrontThemes.id, themeId),
        isNull(storefronts.deletedAt),
        isNull(storefrontThemes.deletedAt),
        // Deleted in Settings: kept as a backup, and not to be worked on.
        ne(storefrontThemes.status, "archived"),
      ),
    )
    .limit(1);
  return context ?? null;
}

/** The Theme's source generation now, under the same ownership join; null when gone. */
async function readThemeSourceGeneration(
  storefrontId: string,
  themeId: string,
): Promise<number | null> {
  const row = await env.DATABASE.prepare(
    `SELECT th.source_generation AS generation
       FROM storefront_themes th
       INNER JOIN storefronts s ON s.id = th.storefront_id
      WHERE th.id = ?1 AND s.id = ?2
        AND th.deleted_at IS NULL AND s.deleted_at IS NULL
      LIMIT 1`,
  )
    .bind(themeId, storefrontId)
    .first<{ generation: number }>();
  return row ? row.generation : null;
}

/**
 * Whether the saved source still has the page a route document is asked
 * for. Decided by `routePageInThemeSource`, the rule a publish of the
 * route's document and the editor's address also go by; only the wording of
 * a refusal is this function's (an Astro refusal names a dynamic page as
 * such, as `astroPageAt` does).
 */
function routePageInSource(
  framework: string | null | undefined,
  via: "start" | "astro",
  files: readonly { path: string; content: string }[],
  routePath: string,
): Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }> {
  const page = routePageInThemeSource(framework, files, routePath);
  if (page.ok) return { ok: true };
  if (via === "astro") {
    const astro = astroPageAt(files, routePath);
    if (!astro.ok) return { ok: false, reason: astro.reason };
  }
  return {
    ok: false,
    reason: `${routePath} is not a page in the saved Theme source.`,
  };
}

/**
 * The page an Astro Theme's registry lists at `routePath`: a route, not an
 * endpoint, not dynamic (the registry's `dynamic` alone decides, Q6).
 */
function astroPageAt(
  files: readonly { path: string; content: string }[],
  routePath: string,
):
  | Readonly<{ ok: true; record: ThemeRouteRegistry["routes"][number] }>
  | Readonly<{
      ok: false;
      code: "route-missing" | "dynamic-route";
      reason: string;
    }> {
  const routes = themeRoutesFor("astro", files);
  const record = routes.ok
    ? routes.registry.routes.find(
        (candidate) =>
          candidate.kind === "route" &&
          !candidate.isEndpoint &&
          candidate.path === routePath,
      )
    : undefined;
  if (!record) {
    return {
      ok: false,
      code: "route-missing",
      reason: `${routePath} is not a page in the saved Theme source.`,
    };
  }
  if (record.dynamic) {
    return {
      ok: false,
      code: "dynamic-route",
      reason: `${routePath} has route parameters, so it has no content document of its own.`,
    };
  }
  return { ok: true, record };
}

/**
 * The source files of an Astro Theme that map to `routePath` when more than
 * one does (`about.astro` and `about/index.astro`, or `about.astro` and
 * `about.md`), else null. Which of them Astro serves is Astro's question,
 * not one Core answers, so content for such a path is neither read nor
 * written (refused as `ambiguous-route`, not retryable).
 */
function astroRouteAmbiguity(
  files: readonly { path: string; content: string }[],
  routePath: string,
): string[] | null {
  const routes = themeRoutesFor("astro", files);
  if (!routes.ok) return null;
  const sourcePaths = routes.registry.routes
    .filter(
      (candidate) => candidate.kind === "route" && candidate.path === routePath,
    )
    .map((candidate) => candidate.sourcePath);
  return sourcePaths.length > 1 ? sourcePaths : null;
}

const astroAmbiguousRouteDetail = (
  routePath: string,
  sourcePaths: readonly string[],
) =>
  `${routePath} is served by more than one file (${sourcePaths.join(", ")}); keep one of them`;

/**
 * N1: the `index` template of an Astro Theme, created empty when it has
 * none, under the same ownership check as a route document and only while
 * the saved source has a home page. Content is still proven when written.
 * Idempotent: an existing `index` template is returned as it is, and of two
 * racing creators the unique (theme, type, name) index lets one insert land
 * and the other reads it back.
 */
async function ensureAstroHomeTemplate(data: {
  storefrontId: string;
  themeId: string;
}): Promise<
  | Readonly<{
      ok: true;
      createdByThisCall: boolean;
      template: Readonly<{
        id: string;
        routePath: string;
        draftGeneration: number;
        draftRevisionId: string | null;
      }>;
    }>
  | Readonly<{ ok: false; reason: string }>
> {
  const owned = await readOwnedTheme(data.storefrontId, data.themeId);
  if (!owned) return { ok: false, reason: "Theme not found." };
  if (owned.themeFramework !== "astro") {
    return { ok: false, reason: "/ stores its content in the index template." };
  }
  const page = astroPageAt(
    await listThemeSourceFiles(data.storefrontId, data.themeId),
    "/",
  );
  if (!page.ok) return { ok: false, reason: page.reason };
  const db = await getDb();
  const readExisting = async () => {
    const [row] = await db
      .select({
        id: storefrontThemeTemplates.id,
        draftGeneration: storefrontThemeTemplates.draftGeneration,
        draftRevisionId: storefrontThemeTemplates.draftRevisionId,
      })
      .from(storefrontThemeTemplates)
      .where(
        and(
          eq(storefrontThemeTemplates.themeId, data.themeId),
          eq(storefrontThemeTemplates.type, "index"),
          isNull(storefrontThemeTemplates.deletedAt),
        ),
      )
      .orderBy(asc(storefrontThemeTemplates.createdAt))
      .limit(1);
    return row
      ? {
          ok: true as const,
          createdByThisCall: false,
          template: {
            id: row.id,
            routePath: "/",
            draftGeneration: row.draftGeneration ?? 1,
            draftRevisionId: row.draftRevisionId,
          },
        }
      : null;
  };
  const existing = await readExisting();
  if (existing) return existing;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  try {
    await db.insert(storefrontThemeTemplates).values({
      id,
      themeId: data.themeId,
      type: "index",
      // The name the Starter gives its home template.
      name: "Default",
      document: { version: 1, sections: [] },
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    const created = await readExisting();
    if (created) return created;
    throw error;
  }
  return {
    ok: true,
    createdByThisCall: true,
    template: { id, routePath: "/", draftGeneration: 1, draftRevisionId: null },
  };
}

/**
 * The fields one B1 instance proves come from `sectionId`, by stored field:
 * a claim, or null where two claims of one field disagree on their
 * condition (refused below as unproven). Start and Astro alike.
 */
export function b1ClaimsForSection(
  instance: B1Instance,
  sectionId: string,
): ReadonlyMap<string, Extract<B1Claim, { kind: "claim" }> | null> {
  const claimsByStoredField = new Map<
    string,
    Extract<B1Claim, { kind: "claim" }> | null
  >();
  for (const claim of Object.values(instance.claims)) {
    if (claim.kind !== "claim" || claim.slot !== sectionId) {
      continue;
    }
    const previous = claimsByStoredField.get(claim.field);
    if (previous === undefined) {
      claimsByStoredField.set(claim.field, claim);
    } else if (
      previous === null ||
      JSON.stringify(previous.conditional) !== JSON.stringify(claim.conditional)
    ) {
      claimsByStoredField.set(claim.field, null);
    }
  }
  return claimsByStoredField;
}

/** What an author is told, by the plan's failure class (section 6.2). */
function astroSectionRefusal(refusal: AstroBindingRefusal): Error {
  const text =
    refusal.class === "temporarily-unconfirmable"
      ? `Design cannot confirm this section right now (${refusal.detail}). The source is not at fault: try again, or reload the preview.`
      : refusal.class === "author-syntax"
        ? `This page has a syntax error (${refusal.detail}). Fix it in Code mode.`
        : refusal.class === "controlled-by-code"
          ? `This section's content is controlled by code (${refusal.detail}).`
          : `Design does not support this yet (${refusal.detail}). Edit it in Code mode.`;
  return new Error(
    sectionSourceRefusalMessage(
      refusal.class === "temporarily-unconfirmable",
      refusal.reason,
      text,
    ),
  );
}

/**
 * A write that names another page (`route-mismatch`) or another section
 * (`section-mismatch`) than Core proves the target to be: an editor defect
 * or tampering, never a stale preview, so `SECTION_SOURCE_UNCONFIRMED`
 * (not retryable). The same payload would be refused the same way again.
 */
function astroRequestMismatchRefusal(
  reason: "route-mismatch" | "section-mismatch",
  detail: string,
): Error {
  return new Error(
    sectionSourceRefusalMessage(
      false,
      reason,
      `This edit names another ${reason === "route-mismatch" ? "page" : "section"} than the one it would change (${detail}). Refresh the editor.`,
    ),
  );
}

/**
 * Everything an Astro section write takes from the source, proven by Core
 * on the one snapshot this write reads (M2 C5; design v2 section 6 step 8,
 * section 8):
 *
 * 1. the page the template holds content for: `/` for the `index`
 *    template, its own path for a route template; any other template kind
 *    is not written on Astro yet;
 * 2. that page in the saved source's Astro registry (not an endpoint, not
 *    dynamic);
 * 3. the page and every `.astro` module it reaches parsed by the pinned
 *    compiler with no diagnostics, projected, and analysed with the Astro
 *    B1 profile (`readAstroRoute`);
 * 4. the request's instance identity and component digest verified against
 *    that very parse and analysis (`verifyAstroSectionWriteIdentity`): the
 *    route file's sha256, the boundary rule, the range, exactly one B1
 *    instance, its component by Core's own import resolution, the
 *    component file's sha256, and the instance's section being the one the
 *    write names;
 * 5. that instance the only one rendering the section, with no analysis
 *    diagnostics, for its field claims (else none: every field is refused
 *    as unproven, as for Start).
 *
 * The caller has checked `expectedSourceGeneration` before this reads the
 * files, checks it again after, and writes in one batch whose CAS repeats
 * it, with the draft generation. So the snapshot proven here is the one
 * the Document is written against: a source save in between changes the
 * generation and the write is refused (`SELECTION_SOURCE_CONFLICT`), never
 * applied against a proof of other source. Refusals throw the coded
 * section-source error (C7) and write nothing.
 */
async function resolveAstroSectionWrite(args: {
  storefrontId: string;
  themeId: string;
  template: StorefrontThemeEditorDTO["templates"][number];
  sectionId: string;
  routePath?: string;
  identity?: string;
  componentDigest?: string;
}): Promise<{
  baseDocument: StorefrontPageDocument;
  targetSection: StorefrontPageDocument["sections"][number] | undefined;
  componentRef: string;
  claims: ReadonlyMap<string, Extract<B1Claim, { kind: "claim" }> | null>;
}> {
  const refuse = (
    klass: AstroBindingRefusal["class"],
    reason: string,
    detail: string,
  ) => astroSectionRefusal(astroBindingRefusal(klass, reason, detail));
  // An editor older than the v2 identity: refused before any source is read
  // or the parser is asked (design v2 section 7, old bridge or old editor).
  if (!parseAstroInstanceIdentity(args.identity)) {
    throw refuse(
      "temporarily-unconfirmable",
      "preview-identity-legacy",
      "the write carries no v2 instance identity; reload the preview",
    );
  }
  const { files, reading } = await readAstroSectionPage(args);
  const verified = await verifyAstroSectionWriteIdentity({
    // A missing digest is compared as "" and refused (source-stale).
    input: {
      identity: args.identity!,
      componentDigest: args.componentDigest ?? "",
    },
    sectionId: args.sectionId,
    snapshot: { files },
    route: reading.identityInput,
  });
  if (!verified.ok) {
    if (verified.reason === "section-mismatch") {
      throw astroRequestMismatchRefusal(verified.reason, verified.detail);
    }
    throw refuse(verified.class, verified.reason, verified.detail);
  }

  const { analysis } = reading.identityInput;
  const instance = verified.instance;
  // Only write page inputs re-proven on this owned revision. The delayed
  // response and its rendered values never authorize a write.
  if (
    !instance.pageInput &&
    astroServerIslandRanges(reading.identityInput.projection.template).has(
      `${instance.start}:${instance.end}`,
    )
  ) {
    throw refuse(
      "controlled-by-code",
      "server-island",
      "it is a Server Island (server:defer), which Astro renders on its own request after the page; edit it in Code mode",
    );
  }
  const rendering = analysis.instances.filter(
    (candidate) => candidate.section === args.sectionId,
  );
  const claims =
    rendering.length === 1 &&
    rendering[0] === instance &&
    analysis.diagnostics.length === 0
      ? b1ClaimsForSection(
          instance.pageInput
            ? { ...instance, claims: instance.pageInput.claims }
            : instance,
          args.sectionId,
        )
      : new Map<string, Extract<B1Claim, { kind: "claim" }> | null>();
  return {
    ...astroSectionWriteBase({
      files,
      template: args.template,
      sectionId: args.sectionId,
      instance,
    }),
    claims,
  };
}

/**
 * The page an Astro template holds content for, read on the snapshot a write
 * reads: the template's page (the layout and other kinds have none), the
 * request's route checked against it, and the parser's reading.
 */
async function readAstroSectionPage(args: {
  storefrontId: string;
  themeId: string;
  template: StorefrontThemeEditorDTO["templates"][number];
  routePath?: string;
}): Promise<{
  files: Awaited<ReturnType<typeof listThemeSourceFiles>>;
  reading: Extract<Awaited<ReturnType<typeof readAstroRoute>>, { ok: true }>;
  pagePath: string;
}> {
  const refuse = (
    klass: AstroBindingRefusal["class"],
    reason: string,
    detail: string,
  ) => astroSectionRefusal(astroBindingRefusal(klass, reason, detail));
  const pagePath = args.template.routePath
    ? routeTemplatePathForRequest(args.template.routePath)
    : args.template.type === "index"
      ? "/"
      : null;
  if (!pagePath) {
    throw refuse(
      "capability-limit",
      "template-kind-unsupported",
      `the ${args.template.type} template of an Astro Theme`,
    );
  }
  if (
    args.routePath !== undefined &&
    routeTemplatePathForRequest(args.routePath) !== pagePath
  ) {
    // The template decides the page; a request naming another one is an
    // editor defect that retrying the same payload cannot fix.
    throw astroRequestMismatchRefusal(
      "route-mismatch",
      `this document holds content for ${pagePath}, not ${args.routePath}`,
    );
  }
  const files = await listThemeSourceFiles(args.storefrontId, args.themeId);
  const ambiguous = astroRouteAmbiguity(files, pagePath);
  if (ambiguous) {
    throw refuse(
      "capability-limit",
      "ambiguous-route",
      astroAmbiguousRouteDetail(pagePath, ambiguous),
    );
  }
  const page = astroPageAt(files, pagePath);
  if (!page.ok) throw refuse("capability-limit", page.code, page.reason);
  const reading = await readAstroRoute({
    binding: astroParserForFiles(env, files),
    files,
    route: {
      path: page.record.path,
      sourcePath: page.record.sourcePath,
      dynamic: page.record.dynamic,
    },
  });
  if (!reading.ok) throw astroSectionRefusal(reading);
  return { files, reading, pagePath };
}

type AstroRouteInstance = Extract<
  Awaited<ReturnType<typeof readAstroRoute>>,
  { ok: true }
>["identityInput"]["analysis"]["instances"][number];

/**
 * The Document a write to `instance`'s section starts from: the stored row,
 * which must have been stored for the component that renders it now, or a
 * new row for its first write.
 */
function astroSectionWriteBase(args: {
  files: Awaited<ReturnType<typeof listThemeSourceFiles>>;
  template: StorefrontThemeEditorDTO["templates"][number];
  sectionId: string;
  instance: AstroRouteInstance;
}): {
  baseDocument: StorefrontPageDocument;
  targetSection: StorefrontPageDocument["sections"][number] | undefined;
  componentRef: string;
} {
  const { files, instance } = args;
  const refuse = (
    klass: AstroBindingRefusal["class"],
    reason: string,
    detail: string,
  ) => astroSectionRefusal(astroBindingRefusal(klass, reason, detail));
  if (!instance.componentPath) {
    throw refuse(
      "capability-limit",
      "source-unconfirmed",
      `the component that renders "${args.sectionId}" is not a file of this Theme`,
    );
  }
  const stored = sourceSectionIdentity({
    files,
    componentSourcePath: instance.componentPath,
    componentExport: instance.componentExport,
    componentName: instance.componentName,
  });

  // The section's stored row, or a new one for its first write: the ref and
  // type Core derived for the instance, never the Document's or the
  // client's. Nothing else of the Document changes.
  const document = args.template.document;
  const storedRow = document.sections.find(
    (section) => section.id === args.sectionId,
  );
  // A stored row under this id written for another component (a Starter
  // row on a Theme recorded as Astro, a row with no ref) keeps a type and
  // props nothing here proved. Re-pointing it at this instance would spread
  // those props into a component that never declared them, so it is
  // refused, never converted (M1); Code mode stays available.
  if (storedRow && storedRow.componentRef !== stored.componentRef) {
    throw refuse(
      "capability-limit",
      "section-row-mismatch",
      `the document's section "${args.sectionId}" was stored for ${
        storedRow.componentRef
          ? `component ${storedRow.componentRef}`
          : "no component"
      }, not ${stored.componentRef}, which renders it now`,
    );
  }
  const baseDocument: StorefrontPageDocument = storedRow
    ? document
    : {
        ...document,
        sections: [
          ...document.sections,
          {
            id: args.sectionId,
            type: stored.sectionType,
            componentRef: stored.componentRef,
            enabled: true,
            props: {},
          },
        ],
      };
  return {
    baseDocument,
    targetSection: baseDocument.sections.find(
      (section) => section.id === args.sectionId,
    ),
    componentRef: stored.componentRef,
  };
}

/**
 * D3 (M3b) Hide and Show on an Astro page (category D2 design §2.5), on the
 * snapshot this write reads; the source and draft generation CAS of the
 * write are unchanged.
 *
 * - Hide (a shown section becoming hidden): the Theme's one Hide plan must
 *   guard the section's mount on this page (`planAstroHideGuards` and
 *   `astroHidePlanVerdict`, the plan publish, the Live Preview and a source
 *   write apply), else `SECTION_HIDE_UNSUPPORTED` with the classifier's
 *   reason; the plan not answering is retryable. The instance is Core's own, the section's
 *   one mount, so no frame identity is needed; one sent is verified as a
 *   field write's is. The stored row must have been stored for the
 *   component that mount renders (`section-row-mismatch`).
 * - Show: the "Show again" rule (`assertShownSectionMatchesSource`).
 *
 * Visibility only: a write that also sets or resets a field is refused.
 */
async function resolveAstroSectionVisibility(args: {
  storefrontId: string;
  themeId: string;
  template: StorefrontThemeEditorDTO["templates"][number];
  sectionId: string;
  enabled: boolean;
  routePath?: string;
  identity?: string;
  componentDigest?: string;
}): Promise<{
  baseDocument: StorefrontPageDocument;
  targetSection: StorefrontPageDocument["sections"][number] | undefined;
  componentRef: string | null;
}> {
  const document = args.template.document;
  const storedRow = document.sections.find(
    (section) => section.id === args.sectionId,
  );
  if (args.enabled || storedRow?.enabled === false) {
    // Showing, or keeping a hidden section hidden: never judged as a Hide.
    if (args.enabled) {
      await assertShownSectionMatchesSource({
        storefrontId: args.storefrontId,
        themeId: args.themeId,
        framework: "astro",
        templateType: args.template.type,
        templateRoutePath: args.template.routePath ?? null,
        sectionId: args.sectionId,
        storedComponentRef: storedRow?.componentRef,
      });
    }
    return {
      baseDocument: document,
      targetSection: storedRow,
      componentRef: storedRow?.componentRef ?? null,
    };
  }

  const { files, reading, pagePath } = await readAstroSectionPage(args);
  if (args.identity !== undefined) {
    const verified = await verifyAstroSectionWriteIdentity({
      input: {
        identity: args.identity,
        componentDigest: args.componentDigest ?? "",
      },
      sectionId: args.sectionId,
      snapshot: { files },
      route: reading.identityInput,
    });
    if (!verified.ok) {
      if (verified.reason === "section-mismatch") {
        throw astroRequestMismatchRefusal(verified.reason, verified.detail);
      }
      throw astroSectionRefusal(
        astroBindingRefusal(verified.class, verified.reason, verified.detail),
      );
    }
  }
  // The Theme's one Hide plan on this snapshot, judged as publish judges it
  // (`findAstroPublishHiddenSectionProblems`) and as a source write judges
  // it (`findAstroHiddenSectionsUnguarded`): every page and every reader,
  // not only this page.
  const planned = await planAstroHideGuards({
    binding: astroParserForFiles(env, files),
    files,
  });
  if (!planned.ok) {
    throw astroSectionRefusal(
      astroBindingRefusal(
        "temporarily-unconfirmable",
        "hide-plan-unavailable",
        planned.detail,
      ),
    );
  }
  const verdict = astroHidePlanVerdict(planned, pagePath, args.sectionId);
  if (!verdict.ok) {
    throw sectionHideRefusal(
      verdict.reason,
      `${hideRefusalMessage(verdict.reason)} (${verdict.detail})`,
    );
  }
  const site = planned.plan.pages
    .find((page) => page.routePath === pagePath)
    ?.sites.find((candidate) => candidate.slot === args.sectionId);
  if (!site) {
    throw sectionHideRefusal(
      "source-unconfirmed",
      `${hideRefusalMessage("source-unconfirmed")} (no guarded mount of ${args.sectionId} on ${pagePath})`,
    );
  }
  // The plan guards exactly one mount of the section: the instance whose
  // element is the guarded site.
  const instance = reading.identityInput.analysis.instances.find(
    (candidate) =>
      (candidate.section === args.sectionId ||
        candidate.sourceSlots.includes(args.sectionId)) &&
      candidate.start === site.start &&
      candidate.end === site.end,
  );
  if (!instance) {
    throw sectionHideRefusal(
      "source-unconfirmed",
      `${hideRefusalMessage("source-unconfirmed")} (the guarded mount of ${args.sectionId} is not an instance of the page's reading)`,
    );
  }
  return astroSectionWriteBase({
    files,
    template: args.template,
    sectionId: args.sectionId,
    instance,
  });
}

/**
 * "Show again" (M3 stage 1): refuses to show a stored section whose
 * `componentRef` is known to name another component than the one the saved
 * source renders for its slot now. Showing hands the section's stored props
 * to whatever renders the slot, so props written for another component would
 * reach a component that never declared them. The same rule as the Astro
 * field write's `section-row-mismatch` (`resolveAstroSectionWrite`), raised
 * in the same form.
 *
 * Two refs are the same component when they are equal or name the same
 * source file (directly, or through the manifest's `components`).
 *
 * Where it can be determined:
 * - Start (and a Theme recording no framework): the source's own answer for
 *   the slot (`resolveSectionSourceComponent`, the route the template's
 *   default or bound route; the layout for the layout).
 * - Astro: the parser's reading of the template's page, every instance of
 *   the slot (no preview identity is needed: Show writes no field, so only
 *   which component renders the slot matters).
 *
 * Allowed without a comparison, as a plain Document section, where nothing
 * renders the stored props from a source slot: the section names no ref;
 * the source has no say (a legacy Theme with no route files, a layout shell
 * that never reads the Document); the source declares no such slot; or Morph
 * has no mapping from this kind of document to a source page (an Astro
 * template that is not a page, such as its layout).
 *
 * Refused (`SECTION_SOURCE_UNCONFIRMED`, or `SECTION_SOURCE_UNCONFIRMABLE`
 * when retrying may help) where a mapping exists but the source cannot
 * answer: route errors, an ambiguous or unreadable page, a framework Design
 * does not read. Nothing is written either way.
 */
export async function assertShownSectionMatchesSource(args: {
  storefrontId: string;
  themeId: string;
  framework: string | null;
  templateType: string;
  templateRoutePath: string | null;
  sectionId: string;
  storedComponentRef: unknown;
}): Promise<void> {
  if (typeof args.storedComponentRef !== "string" || !args.storedComponentRef) {
    return;
  }
  const storedRef = args.storedComponentRef;
  const files = await listThemeSourceFiles(args.storefrontId, args.themeId);
  const manifest = readComponentSourcePaths(
    files.find(
      (file) => normalizeThemeSourcePath(file.path) === "morph.theme.json",
    )?.content ?? null,
  );
  const sourcePathOf = (ref: string) =>
    normalizeThemeSourcePath(
      ref.startsWith("src/") ? ref : (manifest.get(ref) ?? ""),
    ) || null;
  const assertSame = (renderedRef: string, renderedPath: string | null) => {
    const storedPath = sourcePathOf(storedRef);
    if (
      renderedRef === storedRef ||
      (storedPath !== null &&
        storedPath ===
          (renderedPath
            ? normalizeThemeSourcePath(renderedPath)
            : sourcePathOf(renderedRef)))
    ) {
      return;
    }
    throw new Error(
      sectionSourceRefusalMessage(
        false,
        "section-row-mismatch",
        `Morph cannot show this section again: it was stored for component ${storedRef}, not ${renderedRef}, which renders it now. Edit it in Code mode.`,
      ),
    );
  };

  if (args.framework === "astro") {
    const pagePath = args.templateRoutePath
      ? routeTemplatePathForRequest(args.templateRoutePath)
      : args.templateType === "index"
        ? "/"
        : null;
    if (!pagePath) return;
    const ambiguous = astroRouteAmbiguity(files, pagePath);
    if (ambiguous) {
      throw new Error(
        sectionSourceRefusalMessage(
          false,
          "ambiguous-route",
          `Morph cannot tell which component shows this section: ${astroAmbiguousRouteDetail(pagePath, ambiguous)}.`,
        ),
      );
    }
    const page = astroPageAt(files, pagePath);
    if (!page.ok) {
      if (page.code === "route-missing") return;
      throw new Error(
        sectionSourceRefusalMessage(false, page.code, page.reason),
      );
    }
    const reading = await readAstroRoute({
      binding: astroParserForFiles(env, files),
      files,
      route: {
        path: page.record.path,
        sourcePath: page.record.sourcePath,
        dynamic: page.record.dynamic,
      },
    });
    if (!reading.ok) throw astroSectionRefusal(reading);
    const { analysis } = reading.identityInput;
    const rendering = analysis.instances.filter(
      (instance) => instance.section === args.sectionId,
    );
    if (rendering.length === 0) return;
    if (analysis.diagnostics.length > 0) {
      throw new Error(
        sectionSourceRefusalMessage(
          false,
          "source-unconfirmed",
          "Morph cannot tell which component shows this section: the page has diagnostics. Fix it in Code mode.",
        ),
      );
    }
    for (const instance of rendering) {
      if (!instance.componentPath) {
        throw new Error(
          sectionSourceRefusalMessage(
            false,
            "source-unconfirmed",
            "Morph cannot tell which component shows this section. Edit it in Code mode.",
          ),
        );
      }
      const identity = sourceSectionIdentity({
        files,
        componentSourcePath: instance.componentPath,
        componentExport: instance.componentExport,
        componentName: instance.componentName,
      });
      assertSame(identity.componentRef, instance.componentPath);
    }
    return;
  }

  if (args.templateType === "layout" && layoutIgnoresDocument(files)) return;
  // A template no route serves renders nowhere, so nothing reads its props.
  if (args.templateType !== "layout" && !args.templateRoutePath) {
    const registry = buildThemeRouteRegistry(files);
    if (
      registry.valid &&
      files.some((file) => file.path.startsWith("src/routes/")) &&
      !findDefaultTemplateRoute(registry, args.templateType)
    ) {
      return;
    }
  }
  const source = resolveSectionSourceComponent({
    framework: args.framework,
    templateType: args.templateType,
    templateRoutePath: args.templateRoutePath,
    sectionId: args.sectionId,
    files,
  });
  if (source.kind === "legacy") return;
  if (source.kind === "unconfirmed") {
    if (source.notRendered) return;
    throw new Error(
      sectionSourceRefusalMessage(
        false,
        "source-unconfirmed",
        `Morph cannot tell which component shows this section: ${source.reason}`,
      ),
    );
  }
  assertSame(source.componentRef, source.componentSourcePath);
}

/**
 * Where one section of a template is rendered, on every route that serves
 * the template (M3 Hide). A template can sit behind several routes, and a
 * hide is only safe when each of them can omit the section, so a hide is
 * judged on all of them, never on the one the editor happens to show.
 *
 * Each entry is a call site to classify; `null` for a source with no say
 * (a legacy shell); `"not-rendered"` for a route that does not render the
 * section, which nothing can then show; or why the source cannot confirm it.
 * A template no route serves gives no entry: nothing renders it.
 */
export type TemplateHideCallSite =
  string | null | "not-rendered" | Readonly<{ unconfirmed: string }>;

export function templateHideCallSites(args: {
  framework: string | null;
  templateType: string;
  templateRoutePath?: string | null;
  sectionId: string;
  files: readonly { path: string; content: string }[];
}): TemplateHideCallSite[] {
  const site = (resolved: SectionSourceComponent): TemplateHideCallSite =>
    resolved.kind === "confirmed"
      ? resolved.callSitePath
      : resolved.kind === "legacy"
        ? null
        : resolved.notRendered
          ? "not-rendered"
          : { unconfirmed: resolved.reason };
  const resolve = (routePath?: string) =>
    site(
      resolveSectionSourceComponent({
        framework: args.framework,
        templateType: args.templateType,
        templateRoutePath: args.templateRoutePath ?? null,
        sectionId: args.sectionId,
        files: args.files,
        ...(routePath !== undefined ? { routePath } : {}),
      }),
    );
  if (
    args.templateType === "layout" ||
    designWritesUnavailableReason(args.framework) !== null ||
    !args.files.some((file) => file.path.startsWith("src/routes/"))
  ) {
    return [resolve()];
  }
  const registry = buildThemeRouteRegistry(args.files);
  if (!registry.valid) return [resolve()];
  if (args.templateRoutePath) {
    return findBoundTemplateRoute(registry, args.templateRoutePath)
      ? [resolve()]
      : [];
  }
  return registry.routes
    .filter(
      (route) =>
        route.kind === "route" &&
        templateTypeForRoutePath(route.path) === args.templateType,
    )
    .map((route) => resolve(route.path));
}

async function listThemeSourceFiles(storefrontId: string, themeId: string) {
  const db = await getDb();
  return db
    .select({
      path: storefrontThemeFiles.path,
      content: storefrontThemeFiles.content,
    })
    .from(storefrontThemeFiles)
    .where(
      and(
        eq(storefrontThemeFiles.storefrontId, storefrontId),
        eq(storefrontThemeFiles.themeId, themeId),
        isNull(storefrontThemeFiles.deletedAt),
        eq(storefrontThemeFiles.encoding, "utf8"),
      ),
    )
    .orderBy(asc(storefrontThemeFiles.path));
}

function prepareTemplateDraftCASGuard(args: {
  storefrontId: string;
  themeId: string;
  templateId: string;
  expectedDraftGeneration: number;
  expectedDraftRevisionId?: string | null;
  expectedSourceGeneration?: number;
  requireUnreferencedDraft?: boolean;
}) {
  return env.DATABASE.prepare(
    `
    SELECT CASE WHEN EXISTS (
      SELECT 1
      FROM storefront_theme_templates t
      INNER JOIN storefront_themes th ON th.id = t.theme_id
      INNER JOIN storefronts s ON s.id = th.storefront_id
      WHERE s.id = ?1
        AND th.id = ?2
        AND t.id = ?3
        AND t.draft_generation = ?4
        AND (t.draft_revision_id = ?5 OR (t.draft_revision_id IS NULL AND ?5 = ''))
        AND (?6 IS NULL OR th.source_generation = ?6)
        AND (?7 = 0 OR NOT EXISTS (SELECT 1 FROM storefront_content_publication_items i WHERE i.revision_id = ?5 AND i.deleted_at IS NULL))
        AND s.deleted_at IS NULL
        AND th.deleted_at IS NULL
        AND t.deleted_at IS NULL
    ) THEN 1 ELSE json('') END AS ok
  `,
  ).bind(
    args.storefrontId,
    args.themeId,
    args.templateId,
    args.expectedDraftGeneration,
    args.expectedDraftRevisionId ?? "",
    args.expectedSourceGeneration ?? null,
    args.requireUnreferencedDraft ? 1 : 0,
  );
}

type TemplateDocumentWriteArgs = {
  storefrontId: string;
  themeId: string;
  templateId: string;
  document: StorefrontPageDocument;
  sourceGeneration: number;
  draftRevisionId: string | null;
  publishedRevisionId: string | null;
  expectedDraftGeneration: number;
  createdBy: string;
  /** Distinguish a visual baseline refusal from an ordinary draft conflict. */
  selectionSourceBaseline?: boolean;
};

/**
 * The statements that write one template document, and what they produce.
 *
 * An active uncommitted draft is updated in place; anything else branches a new
 * revision. Both are guarded by the same compare-and-set over the draft
 * generation, the draft revision and the source generation, so a write that
 * raced another loses rather than overwriting it. The guard is returned apart
 * from the writes so a caller combining this with other writes in one batch
 * can check every precondition before changing anything.
 */
export async function prepareTemplateDocumentWrite(
  args: TemplateDocumentWriteArgs,
  now = new Date().toISOString(),
) {
  const db = await getDb();
  const nextGeneration = args.expectedDraftGeneration + 1;

  // If an uncommitted draft revision is currently active, update it in place
  if (
    args.draftRevisionId &&
    args.draftRevisionId !== args.publishedRevisionId
  ) {
    const [activeDraft] = await db
      .select({
        id: storefrontThemeTemplateRevisions.id,
        version: storefrontThemeTemplateRevisions.version,
      })
      .from(storefrontThemeTemplateRevisions)
      .where(
        and(
          eq(storefrontThemeTemplateRevisions.id, args.draftRevisionId),
          eq(storefrontThemeTemplateRevisions.templateId, args.templateId),
        ),
      )
      .limit(1);

    if (
      activeDraft &&
      !(await storefrontContentPublicationDal.isRevisionReferenced(
        activeDraft.id,
      ))
    ) {
      return {
        guard: prepareTemplateDraftCASGuard({
          storefrontId: args.storefrontId,
          themeId: args.themeId,
          templateId: args.templateId,
          expectedDraftGeneration: args.expectedDraftGeneration,
          expectedDraftRevisionId: activeDraft.id,
          expectedSourceGeneration: args.sourceGeneration,
          requireUnreferencedDraft: true,
        }),
        mutations: [
          env.DATABASE.prepare(
            `
            UPDATE storefront_theme_template_revisions
            SET document = ?1
            WHERE id = ?2 AND template_id = ?3
          `,
          ).bind(
            JSON.stringify(args.document),
            activeDraft.id,
            args.templateId,
          ),
          env.DATABASE.prepare(
            `
            UPDATE storefront_theme_templates
            SET draft_generation = ?1, updated_at = ?2
            WHERE id = ?3 AND theme_id = ?4 AND deleted_at IS NULL
          `,
          ).bind(nextGeneration, now, args.templateId, args.themeId),
        ],
        result: {
          document: args.document,
          version: activeDraft.version,
          draftRevisionId: activeDraft.id,
          draftGeneration: nextGeneration,
        },
      };
    }
  }

  // Branch a new draft revision
  const [versionRow] = await db
    .select({ value: max(storefrontThemeTemplateRevisions.version) })
    .from(storefrontThemeTemplateRevisions)
    .where(eq(storefrontThemeTemplateRevisions.templateId, args.templateId));
  const revisionId = crypto.randomUUID();
  const version = Number(versionRow?.value ?? 0) + 1;

  return {
    guard: prepareTemplateDraftCASGuard({
      storefrontId: args.storefrontId,
      themeId: args.themeId,
      templateId: args.templateId,
      expectedDraftGeneration: args.expectedDraftGeneration,
      expectedDraftRevisionId: args.draftRevisionId,
      expectedSourceGeneration: args.sourceGeneration,
    }),
    mutations: [
      env.DATABASE.prepare(
        `
        INSERT INTO storefront_theme_template_revisions (
          id, template_id, version, document, created_by, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      `,
      ).bind(
        revisionId,
        args.templateId,
        version,
        JSON.stringify(args.document),
        args.createdBy,
        now,
      ),
      env.DATABASE.prepare(
        `
        UPDATE storefront_theme_templates
        SET draft_revision_id = ?1, draft_generation = ?2, updated_at = ?3
        WHERE id = ?4 AND theme_id = ?5 AND deleted_at IS NULL
      `,
      ).bind(revisionId, nextGeneration, now, args.templateId, args.themeId),
    ],
    result: {
      document: args.document,
      version,
      draftRevisionId: revisionId,
      draftGeneration: nextGeneration,
    },
  };
}

/**
 * Writes one template document, with the draft-revision rules every such write
 * shares — see `prepareTemplateDocumentWrite`.
 *
 * Extracted because a second caller arrived — renaming a section — and the
 * alternative was a hundred and fifty lines of optimistic concurrency living in
 * two places, where only one of them would receive the next correction.
 */
export async function writeTemplateDocument(args: TemplateDocumentWriteArgs) {
  const write = await prepareTemplateDocumentWrite(args);
  try {
    await env.DATABASE.batch([write.guard, ...write.mutations]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("malformed JSON") || message.includes("constraint")) {
      if (args.selectionSourceBaseline) {
        const current = await env.DATABASE.prepare(
          "SELECT source_generation AS generation FROM storefront_themes WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL",
        )
          .bind(args.themeId, args.storefrontId)
          .first<{ generation: number }>();
        if (current && current.generation !== args.sourceGeneration) {
          throw new Error(SELECTION_SOURCE_CONFLICT);
        }
      }
      throw new Error(
        `${TEMPLATE_DRAFT_GENERATION_MISMATCH}: Template was modified concurrently.`,
      );
    }
    throw error;
  }
  return write.result;
}

/** Draft persistence must not produce a policy-labelled but wrongly rendered release. */
function assertRenderingModeReady(document: StorefrontPageDocument) {
  if (
    (document.renderPolicy &&
      document.renderPolicy.mode !== "inherit" &&
      document.renderPolicy.mode !== "ssr") ||
    (document.websiteRenderPolicy &&
      document.websiteRenderPolicy.mode !== "ssr")
  ) {
    throw new Error(
      "PUBLISH_RENDER_POLICY_NOT_READY: The selected rendering mode is not connected to the build and runtime yet.",
    );
  }
}

/**
 * The shared layout's draft a publish of `templateId` would also seal, or
 * null when the layout has nothing pending (or is the template itself).
 *
 * The one place that decides it: `publishTemplate` seals exactly this, and
 * `findPublishScope` reports exactly this to the publish confirmation, so
 * what the author is shown and what goes live cannot be worked out twice.
 */
async function readPendingSharedLayout(themeId: string, templateId: string) {
  const db = await getDb();
  // The shell wraps every page and has no URL of its own, so it can never be
  // the template a publish targets. Left behind, its edits would sit in a
  // draft forever while the dashboard reported the site as published.
  const [shell] = await db
    .select({
      id: storefrontThemeTemplates.id,
      draftRevisionId: storefrontThemeTemplates.draftRevisionId,
      publishedRevisionId: storefrontThemeTemplates.publishedRevisionId,
      draftGeneration: storefrontThemeTemplates.draftGeneration,
      document: storefrontThemeTemplateRevisions.document,
    })
    .from(storefrontThemeTemplates)
    .innerJoin(
      storefrontThemeTemplateRevisions,
      eq(
        storefrontThemeTemplateRevisions.id,
        storefrontThemeTemplates.draftRevisionId,
      ),
    )
    .where(
      and(
        eq(storefrontThemeTemplates.themeId, themeId),
        eq(storefrontThemeTemplates.type, "layout"),
        isNull(storefrontThemeTemplates.deletedAt),
      ),
    )
    .limit(1);
  return shell &&
    shell.id !== templateId &&
    shell.draftRevisionId &&
    shell.draftRevisionId !== shell.publishedRevisionId
    ? {
        id: shell.id,
        revisionId: shell.draftRevisionId,
        /**
         * What the layout's row names as published before this publish, so a
         * failed deploy can put it back (`restoreFailedPublish`).
         */
        publishedRevisionId: shell.publishedRevisionId,
        /**
         * The draft generation this document was read at. An unpublished
         * draft is edited in place, so a publish that seals this document
         * repeats it in its batch (`publishTemplate`).
         */
        draftGeneration: shell.draftGeneration,
        document: shell.document,
      }
    : null;
}

/**
 * Raised when the shared layout a publish would seal is not the one the
 * author confirmed: it became pending, changed, or was published elsewhere
 * after the confirmation read it.
 */
export const PUBLISH_SCOPE_CHANGED = "PUBLISH_SCOPE_CHANGED";

/**
 * D3 Hide: each section of a page's view judged by the Theme's whole Hide
 * plan on `files`, reusing the route's own reading (`planAstroPageHideGuards`)
 * so the page and unrelated pages are not parsed again. A hint for the
 * editor's eye; the write plans again on its own snapshot.
 */
async function astroRouteHideView(args: {
  files: readonly Readonly<{ path: string; content: string }>[];
  reading: AstroRouteReading;
  sectionIds: readonly string[];
}): Promise<AstroRouteHideView> {
  if (args.sectionIds.length === 0) return { status: "planned", sections: {} };
  const planned = planAstroPageHideGuards({
    reading: args.reading,
    files: args.files,
  });
  const sections: Record<string, AstroRouteHideVerdict> = {};
  for (const sectionId of new Set(args.sectionIds)) {
    if (planned.ok && planned.sites.some((site) => site.slot === sectionId)) {
      sections[sectionId] = { supported: true };
      continue;
    }
    const refusal = planned.refusals.get(sectionId) ?? {
      reason: "no-call-site" as const,
      detail: `nothing on ${args.reading.route.path} renders ${sectionId}`,
    };
    sections[sectionId] = {
      supported: false,
      reason: refusal.reason,
      message: hideRefusalMessage(refusal.reason),
      detail: refusal.detail,
    };
  }
  return { status: "planned", sections };
}

/** The release a publish is about to switch to, as `stage` is given it. */
export type PublishStageTarget = Readonly<{
  /** Not in D1 yet. */
  releaseId: string;
  themeBuildId: string;
  sourceRevisionId: string;
  contentPublicationId: string | null;
  /** What the live release records of its own deployment. */
  previousDeployed: Readonly<{
    themeBuildId: string | null;
    policyVersion: number | null;
    siteSecretVersions: Readonly<Record<string, number>> | null;
  }>;
}>;

export const storefrontThemeDal = {
  /**
   * What a publish of this page would seal besides the page: the shared
   * layout's pending draft, or nothing. Read by the publish confirmation,
   * under the same ownership join `publishTemplate` starts from; null when
   * the storefront, theme or template is not there.
   *
   * `layout` is the layout row as read, for the editor's own publish
   * preparation (which may write a layout revision before the publish) and
   * for a layout that has never been published: it has no draft yet, the
   * publish writes its first one and seals it, so it goes live too.
   */
  async findPublishScope(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
  }): Promise<{
    sharedLayout: { templateId: string; revisionId: string } | null;
    layout: {
      templateId: string;
      draftRevisionId: string | null;
      firstPublish: boolean;
    } | null;
  } | null> {
    const db = await getDb();
    const [template] = await db
      .select({ id: storefrontThemeTemplates.id })
      .from(storefrontThemeTemplates)
      .innerJoin(
        storefrontThemes,
        eq(storefrontThemeTemplates.themeId, storefrontThemes.id),
      )
      .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
      .where(
        and(
          eq(storefronts.id, data.storefrontId),
          eq(storefrontThemes.id, data.themeId),
          eq(storefrontThemeTemplates.id, data.templateId),
          isNull(storefronts.deletedAt),
          isNull(storefrontThemes.deletedAt),
          isNull(storefrontThemeTemplates.deletedAt),
        ),
      )
      .limit(1);
    if (!template) return null;
    const pending = await readPendingSharedLayout(
      data.themeId,
      data.templateId,
    );
    const [layout] = await db
      .select({
        id: storefrontThemeTemplates.id,
        draftRevisionId: storefrontThemeTemplates.draftRevisionId,
        publishedRevisionId: storefrontThemeTemplates.publishedRevisionId,
      })
      .from(storefrontThemeTemplates)
      .where(
        and(
          eq(storefrontThemeTemplates.themeId, data.themeId),
          eq(storefrontThemeTemplates.type, "layout"),
          isNull(storefrontThemeTemplates.deletedAt),
        ),
      )
      .limit(1);
    return {
      sharedLayout: pending
        ? { templateId: pending.id, revisionId: pending.revisionId }
        : null,
      layout:
        layout && layout.id !== data.templateId
          ? {
              templateId: layout.id,
              draftRevisionId: layout.draftRevisionId ?? null,
              firstPublish:
                !layout.draftRevisionId && !layout.publishedRevisionId,
            }
          : null,
    };
  },

  /** Reuses the content revision writer and both source/draft concurrency guards. */
  async updateRenderPolicy(
    data: z.infer<typeof updateStorefrontThemeRenderPolicyInputSchema> & {
      createdBy: string;
    },
  ) {
    // Validate even for internal callers; no executable options or ignored fields.
    const input = {
      ...data,
      setting: updateStorefrontThemeRenderPolicyInputSchema.shape.setting.parse(
        data.setting,
      ),
    };
    const context = await this.findEditorContext(
      input.storefrontId,
      input.themeId,
    );
    const template = context?.templates.find(
      (item) => item.id === input.templateId,
    );
    if (!context || !template) return null;
    // A Document-level Design write: refused on a framework Design cannot
    // judge (C5: on Astro only section props and route Documents are open).
    const unavailable = designWritesUnavailableReason(context.theme.framework);
    if (unavailable) {
      throw new Error(`${THEME_FRAMEWORK_UNAVAILABLE}: ${unavailable}`);
    }
    if ((input.setting.scope === "website") !== (template.type === "layout")) {
      throw new Error(
        "RENDER_POLICY_SCOPE_MISMATCH: Website defaults belong to the layout document; page overrides belong to page documents.",
      );
    }
    const document = storefrontPageDocumentSchema.parse({
      ...template.document,
      ...(input.setting.scope === "website"
        ? { websiteRenderPolicy: input.setting.policy }
        : { renderPolicy: input.setting.policy }),
    });
    return writeTemplateDocument({
      storefrontId: input.storefrontId,
      themeId: input.themeId,
      templateId: input.templateId,
      document,
      sourceGeneration: input.expectedSourceGeneration,
      expectedDraftGeneration: input.expectedDraftGeneration,
      draftRevisionId: template.draftRevisionId,
      publishedRevisionId: template.publishedRevisionId,
      createdBy: data.createdBy,
    });
  },
  /** Explicit publish preparation, never a write performed by reading context.
   * Reuses the Document writer and its source/draft CAS. No client-supplied
   * document, pointer replacement, or implicit rebase onto an existing draft.
   */
  async prepareInitialTemplateDraft(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    expectedDraftGeneration: number;
    expectedSourceGeneration: number;
    expectedDraftRevisionId?: string;
    retainNormalizedDraft?: boolean;
    createdBy: string;
  }) {
    const context = await this.findEditorContext(
      data.storefrontId,
      data.themeId,
    );
    const template = context?.templates.find(
      (item) => item.id === data.templateId,
    );
    if (!template) return null;
    const preparingExisting = data.expectedDraftRevisionId !== undefined;
    if (
      template.draftGeneration !== data.expectedDraftGeneration ||
      (preparingExisting
        ? template.draftRevisionId !== data.expectedDraftRevisionId
        : Boolean(template.draftRevisionId || template.publishedRevisionId))
    ) {
      throw new Error(
        `${TEMPLATE_DRAFT_GENERATION_MISMATCH}: Template was modified concurrently.`,
      );
    }
    let document = template.document;
    if (preparingExisting) {
      const db = await getDb();
      const [revision] = await db
        .select({
          document: storefrontThemeTemplateRevisions.document,
          version: storefrontThemeTemplateRevisions.version,
        })
        .from(storefrontThemeTemplateRevisions)
        .where(
          and(
            eq(
              storefrontThemeTemplateRevisions.id,
              data.expectedDraftRevisionId!,
            ),
            eq(storefrontThemeTemplateRevisions.templateId, template.id),
          ),
        )
        .limit(1);
      if (!revision) {
        throw new Error(
          `${TEMPLATE_DRAFT_GENERATION_MISMATCH}: Draft revision is missing.`,
        );
      }
      // An untouched shared layout is left as it is. Its draft is its
      // published revision, which every publication that pins it has made
      // immutable, so the writer below would fork it into a new revision with
      // the same document — and a layout whose draft differs from its
      // published revision is the pending layout edit a seal and a publish
      // ship with the page (`pendingShell`). After a rollback that revision is
      // the one the rollback took off the storefront, and the fork put it back
      // on every page. Not pending, the layout is carried instead
      // (`resolveCarriedRevisions`: the revision the live release serves), and
      // a carried revision needs no preparation: sealing checks the writer's
      // form only for the page and a pending layout. The layout is never a
      // publish target, so nothing else asks for it to be prepared.
      //
      // Nothing is written, so the conditions the writer's guard would have
      // checked are checked here, with the same refusal: the draft generation
      // and revision above, and the source generation now.
      const carriedLayout =
        template.type === "layout" &&
        template.draftRevisionId === template.publishedRevisionId;
      let unchanged = false;
      if (!carriedLayout) {
        const stored = typeof revision.document === "string"
          ? JSON.parse(revision.document)
          : revision.document;
        document = normalizeDocumentRowIds(
          storefrontPageDocumentSchema.parse(stored),
          template.id,
        ).value;
        // Skip only an identical fork of an immutable seal. Unsealed drafts
        // must still advance the writer's generation before publication.
        unchanged =
          data.retainNormalizedDraft === true &&
          JSON.stringify(stored) === JSON.stringify(document) &&
          (await storefrontContentPublicationDal.isRevisionReferenced(
            data.expectedDraftRevisionId!,
          ));
      }
      if (carriedLayout || unchanged) {
        const theme = await env.DATABASE.prepare(
          "SELECT source_generation AS generation FROM storefront_themes WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL",
        )
          .bind(data.themeId, data.storefrontId)
          .first<{ generation: number }>();
        if (!theme || theme.generation !== data.expectedSourceGeneration) {
          throw new Error(
            `${TEMPLATE_DRAFT_GENERATION_MISMATCH}: Template was modified concurrently.`,
          );
        }
        return {
          document,
          version: revision.version,
          draftRevisionId: data.expectedDraftRevisionId!,
          draftGeneration: template.draftGeneration,
        };
      }
    }
    return writeTemplateDocument({
      ...data,
      sourceGeneration: data.expectedSourceGeneration,
      document,
      draftRevisionId: preparingExisting ? template.draftRevisionId : null,
      publishedRevisionId: preparingExisting
        ? template.publishedRevisionId
        : null,
    });
  },

  /**
   * Records the Live Preview runtime a Theme of this storefront is previewed
   * with (R-0, R1), or clears it (`null`) so the Theme inherits the
   * deployment's again. Null when the storefront has no such Theme; refused,
   * and nothing written, for `start` on a Theme of another framework.
   *
   * Compare-and-set on the column itself: written only while the Theme still
   * records `expectedPreviewRuntime`, the value the author last saw (`null`
   * for none, which also matches a stored value that names no runtime, as
   * every read takes that for none). Otherwise nothing is written and the
   * value it does record comes back as a conflict. It is not Theme source,
   * so it neither takes nor moves `sourceGeneration`.
   *
   * Leaving `start` (option B, the apply-then-switch order) is refused as
   * `PREVIEW_RUNTIME_START_REQUIRED` while the stored files include one that
   * `starterPlanFilesRequiringStartPreview` names, and the write is
   * conditioned on the source generation that judgement read; a source that
   * moved since is judged again and, when nothing in it needs Start, answered
   * as `PREVIEW_RUNTIME_SOURCE_CHANGED`. The Starter writes hold the other
   * order: they commit only while the Theme records `start`
   * (`prepareThemePreviewRuntimeGuard`).
   */
  async setPreviewRuntime(input: {
    storefrontId: string;
    themeId: string;
    previewRuntime: ThemePreviewRuntime | null;
    expectedPreviewRuntime: ThemePreviewRuntime | null;
  }): Promise<
    | Readonly<{ ok: true; previewRuntime: ThemePreviewRuntime | null }>
    | Readonly<{ ok: false; error: "PREVIEW_RUNTIME_UNSUPPORTED" }>
    | Readonly<{
        ok: false;
        error: "PREVIEW_RUNTIME_CONFLICT";
        previewRuntime: ThemePreviewRuntime | null;
      }>
    /**
     * Leaving start while the Theme holds files only the full Start preview
     * can run (`paths`); nothing written.
     */
    | Readonly<{
        ok: false;
        error: "PREVIEW_RUNTIME_START_REQUIRED";
        paths: readonly string[];
      }>
    /**
     * The source changed after the switch judged it, and nothing in it needs
     * Start; nothing written, so the author can judge it again.
     */
    | Readonly<{
        ok: false;
        error: "PREVIEW_RUNTIME_SOURCE_CHANGED";
        sourceGeneration: number;
      }>
    | null
  > {
    const db = await getDb();
    const owned = and(
      eq(storefrontThemes.id, input.themeId),
      eq(storefrontThemes.storefrontId, input.storefrontId),
      isNull(storefrontThemes.deletedAt),
    );
    const readOwned = async () => {
      const [theme] = await db
        .select({
          framework: storefrontThemes.framework,
          previewRuntime: storefrontThemes.previewRuntime,
        })
        .from(storefrontThemes)
        .innerJoin(
          storefronts,
          eq(storefrontThemes.storefrontId, storefronts.id),
        )
        .where(and(owned, isNull(storefronts.deletedAt)))
        .limit(1);
      return theme ?? null;
    };
    const theme = await readOwned();
    if (!theme) return null;
    if (
      input.previewRuntime !== null &&
      !themeFrameworkAllowsPreviewRuntime(theme.framework, input.previewRuntime)
    ) {
      return { ok: false, error: "PREVIEW_RUNTIME_UNSUPPORTED" };
    }
    const stillExpected =
      input.expectedPreviewRuntime === null
        ? or(
            isNull(storefrontThemes.previewRuntime),
            notInArray(storefrontThemes.previewRuntime, [
              ...THEME_PREVIEW_RUNTIMES,
            ]),
          )
        : eq(storefrontThemes.previewRuntime, input.expectedPreviewRuntime);
    // Leaving `start` (for client, or for none: the deployment's default is
    // no confirmation of start) is judged on the files the Theme holds: one
    // that needs the full Start preview keeps the Theme on start. Judged on
    // the stored files, not on the Starter version, since the restore command
    // puts such a module back without moving the version. A framework that is
    // never previewed on start has nothing to judge.
    const judgesSource =
      input.previewRuntime !== "start" &&
      themeFrameworkAllowsPreviewRuntime(theme.framework, "start");
    const judgeSource = async () => {
      const snapshot = await storefrontThemeFileDal.getSourceSnapshot(
        input.storefrontId,
        input.themeId,
      );
      if (!snapshot) return null;
      return {
        sourceGeneration: snapshot.sourceGeneration,
        paths: starterPlanFilesRequiringStartPreview(snapshot.files),
      };
    };
    let judgedGeneration: number | null = null;
    if (judgesSource) {
      const judged = await judgeSource();
      if (!judged) return null;
      if (judged.paths.length > 0) {
        return {
          ok: false,
          error: "PREVIEW_RUNTIME_START_REQUIRED",
          paths: judged.paths,
        };
      }
      judgedGeneration = judged.sourceGeneration;
    }
    // One statement: the runtime the author saw and, when the files were
    // judged, the generation they were judged at. A file written after that
    // judgement moves the generation, so it cannot slip past it. The switch
    // still takes no generation from the author and moves none.
    const [written] = await db
      .update(storefrontThemes)
      .set({
        previewRuntime: input.previewRuntime,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          owned,
          stillExpected,
          judgedGeneration === null
            ? undefined
            : eq(storefrontThemes.sourceGeneration, judgedGeneration),
        ),
      )
      .returning({ previewRuntime: storefrontThemes.previewRuntime });
    if (written) {
      return {
        ok: true,
        previewRuntime: recordedThemePreviewRuntime(written.previewRuntime),
      };
    }
    const current = await readOwned();
    if (!current) return null;
    const recorded = recordedThemePreviewRuntime(current.previewRuntime);
    if (judgesSource && recorded === input.expectedPreviewRuntime) {
      // The runtime is still what the author saw, so the source moved under
      // the judgement. Judged once more to say which: a module that needs
      // Start now (the write that overtook the switch is kept, the switch
      // is not), or another change, reported rather than written over.
      const again = await judgeSource();
      if (!again) return null;
      if (again.paths.length > 0) {
        return {
          ok: false,
          error: "PREVIEW_RUNTIME_START_REQUIRED",
          paths: again.paths,
        };
      }
      return {
        ok: false,
        error: "PREVIEW_RUNTIME_SOURCE_CHANGED",
        sourceGeneration: again.sourceGeneration,
      };
    }
    return {
      ok: false,
      error: "PREVIEW_RUNTIME_CONFLICT",
      previewRuntime: recorded,
    };
  },

  /**
   * Records a site as an Astro project (`storefront_themes.framework`), the
   * one product write of that column. Whether it may be called at all is the
   * server function's to say (`astroThemesEnabled`); this is the write.
   *
   * One way only: from recording no framework (NULL) to `astro`. Nothing
   * recorded is ever converted, so there is no way back and `tanstack-start`
   * is never written here; anything else asked for is refused as
   * `THEME_FRAMEWORK_UNSUPPORTED` before the database is read.
   *
   * One statement, a compare-and-set on the column itself: written only
   * while the Theme is this storefront's, neither is deleted, and it still
   * records no framework. `preview_runtime` is cleared in the same statement,
   * because an Astro site never records `start`
   * (`themeFrameworkAllowsPreviewRuntime`). A miss is read back: null when
   * the storefront has no such Theme, otherwise `THEME_FRAMEWORK_CONFLICT`
   * with what it records.
   *
   * It is not Theme source: it neither takes nor moves `sourceGeneration`,
   * makes no revision and touches no template. Builds already made keep the
   * framework frozen into their own records.
   */
  /** The framework the Theme records, null for none; null when it is gone. */
  async readFramework(
    storefrontId: string,
    themeId: string,
  ): Promise<{ framework: string | null } | null> {
    const theme = await readOwnedTheme(storefrontId, themeId);
    return theme ? { framework: theme.themeFramework } : null;
  },

  async setFramework(input: {
    storefrontId: string;
    themeId: string;
    framework: "astro";
    expectedFramework: null;
  }): Promise<
    | Readonly<{ ok: true; framework: "astro" }>
    | Readonly<{ ok: false; error: "THEME_FRAMEWORK_UNSUPPORTED" }>
    | Readonly<{
        ok: false;
        error: "THEME_FRAMEWORK_CONFLICT";
        framework: string | null;
      }>
    | null
  > {
    // Checked at runtime too: the types do not survive a caller that casts.
    if (input.framework !== "astro" || input.expectedFramework !== null) {
      return { ok: false, error: "THEME_FRAMEWORK_UNSUPPORTED" };
    }
    const db = await getDb();
    const owned = and(
      eq(storefrontThemes.id, input.themeId),
      eq(storefrontThemes.storefrontId, input.storefrontId),
      isNull(storefrontThemes.deletedAt),
      inArray(
        storefrontThemes.storefrontId,
        db
          .select({ id: storefronts.id })
          .from(storefronts)
          .where(
            and(
              eq(storefronts.id, input.storefrontId),
              isNull(storefronts.deletedAt),
            ),
          ),
      ),
    );
    const [written] = await db
      .update(storefrontThemes)
      .set({
        framework: "astro",
        previewRuntime: null,
        updatedAt: new Date().toISOString(),
      })
      .where(and(owned, isNull(storefrontThemes.framework)))
      .returning({ framework: storefrontThemes.framework });
    if (written) return { ok: true, framework: "astro" };
    const [current] = await db
      .select({ framework: storefrontThemes.framework })
      .from(storefrontThemes)
      .where(owned)
      .limit(1);
    if (!current) return null;
    return {
      ok: false,
      error: "THEME_FRAMEWORK_CONFLICT",
      framework: current.framework,
    };
  },

  async findEditorContext(
    storefrontId: string,
    themeId: string,
    options?: Readonly<{
      sourceFiles?: ReadonlyArray<Readonly<{ path: string; content: string }>>;
    }>,
  ): Promise<StorefrontThemeEditorDTO | null> {
    const db = await getDb();
    const context = await readOwnedTheme(storefrontId, themeId);

    if (!context) return null;

    const [activeReleaseRows, templateRows, themeSourceFiles] =
      await Promise.all([
        context.activeReleaseId
          ? db
              .select({
                id: storefrontReleases.id,
                metadata: storefrontReleases.metadata,
                sourceRevisionId: storefrontReleases.sourceRevisionId,
                themeBuildId: storefrontReleases.themeBuildId,
                // Carried so the editor can tell whether this release's artifact
                // still describes the current source. Publishing refuses to reuse
                // a release built from older source, and without this the editor
                // could not know that before asking.
                sourceGeneration: storefrontThemeRevisions.sourceGeneration,
                buildContentPublicationId:
                  storefrontThemeBuilds.contentPublicationId,
                buildContentDependency: storefrontThemeBuilds.contentDependency,
                contentPublicationId: storefrontReleases.contentPublicationId,
              })
              .from(storefrontReleases)
              .innerJoin(
                storefrontThemeRevisions,
                eq(
                  storefrontReleases.sourceRevisionId,
                  storefrontThemeRevisions.id,
                ),
              )
              .leftJoin(
                storefrontThemeBuilds,
                eq(storefrontReleases.themeBuildId, storefrontThemeBuilds.id),
              )
              .where(
                and(
                  eq(storefrontReleases.id, context.activeReleaseId),
                  eq(storefrontReleases.storefrontId, storefrontId),
                  eq(storefrontReleases.themeId, themeId),
                  eq(storefrontReleases.status, "available"),
                  isNull(storefrontReleases.deletedAt),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
        db
          .select({
            id: storefrontThemeTemplates.id,
            type: storefrontThemeTemplates.type,
            name: storefrontThemeTemplates.name,
            routePath: storefrontThemeTemplates.routePath,
            document: storefrontThemeTemplates.document,
            draftRevisionId: storefrontThemeTemplates.draftRevisionId,
            publishedRevisionId: storefrontThemeTemplates.publishedRevisionId,
            draftGeneration: storefrontThemeTemplates.draftGeneration,
          })
          .from(storefrontThemeTemplates)
          .where(
            and(
              eq(storefrontThemeTemplates.themeId, themeId),
              isNull(storefrontThemeTemplates.deletedAt),
            ),
          )
          .orderBy(
            asc(storefrontThemeTemplates.type),
            asc(storefrontThemeTemplates.name),
          ),
        // An Astro page's structure is read from its own binding view
        // (`readRouteBindings`), never from Start's source reader.
        context.themeFramework === "astro"
          ? Promise.resolve([])
          : options?.sourceFiles !== undefined
            ? Promise.resolve(options.sourceFiles)
            : listThemeSourceFiles(storefrontId, themeId),
      ]);
    const [activeRelease] = activeReleaseRows;

    const draftRevisionIds = [
      ...new Set(
        templateRows.flatMap((template) =>
          template.draftRevisionId &&
          revisionIdPattern.test(template.draftRevisionId)
            ? [template.draftRevisionId]
            : [],
        ),
      ),
    ];
    const draftRevisionChunks: string[][] = [];
    for (let i = 0; i < draftRevisionIds.length; i += 50) {
      draftRevisionChunks.push(draftRevisionIds.slice(i, i + 50));
    }

    // The revision the live release serves for each template, which is what
    // a publish compares the draft with (`publishTemplate`'s
    // `liveServesDraft`). The row's published revision is not it after a
    // rollback, which moves only the live pointer.
    const [liveRevisionItems, fetchedRevisionChunks] = await Promise.all([
      activeRelease?.contentPublicationId
        ? db
            .select({
              contentId: storefrontContentPublicationItems.contentId,
              revisionId: storefrontContentPublicationItems.revisionId,
            })
            .from(storefrontContentPublicationItems)
            .where(
              and(
                eq(
                  storefrontContentPublicationItems.publicationId,
                  activeRelease.contentPublicationId,
                ),
                eq(storefrontContentPublicationItems.itemType, "template"),
                isNull(storefrontContentPublicationItems.deletedAt),
              ),
            )
        : Promise.resolve([]),
      Promise.all(
        draftRevisionChunks.map((chunk) =>
          db
            .select({
              id: storefrontThemeTemplateRevisions.id,
              templateId: storefrontThemeTemplateRevisions.templateId,
              document: storefrontThemeTemplateRevisions.document,
              version: storefrontThemeTemplateRevisions.version,
            })
            .from(storefrontThemeTemplateRevisions)
            .where(inArray(storefrontThemeTemplateRevisions.id, chunk)),
        ),
      ),
    ]);

    const liveRevisions = new Map(
      liveRevisionItems.map((item) => [item.contentId, item.revisionId] as const),
    );
    const revisionsByTemplateAndId = new Map<
      string,
      { document: (typeof templateRows)[number]["document"]; version: number }
    >();
    for (const chunkRows of fetchedRevisionChunks) {
      for (const rev of chunkRows) {
        revisionsByTemplateAndId.set(`${rev.templateId}:${rev.id}`, {
          document: rev.document,
          version: rev.version,
        });
      }
    }

    const templates = templateRows.map((template) => {
      let document = template.document;
      let version = 1;
      if (
        template.draftRevisionId &&
        revisionIdPattern.test(template.draftRevisionId)
      ) {
        const revision = revisionsByTemplateAndId.get(
          `${template.id}:${template.draftRevisionId}`,
        );
        if (revision) {
          document = revision.document;
          version = revision.version;
        }
      }
      return {
        id: template.id,
        type: template.type as StorefrontThemeEditorDTO["templates"][number]["type"],
        name: template.name,
        routePath: template.routePath ?? null,
        // Rows are given their identity here, in memory, and nothing is
        // written. Repairing data as a side effect of reading it would write
        // on every page load, race with whatever else is open, and give the
        // author no generation to have been holding.
        //
        // Doing it at the one place documents are read is what makes the
        // guarantee hard to lose: the editor renders rows that already have
        // ids, and every mutator below builds its edit on a normalized base
        // without having to remember to ask. The repair reaches the database
        // when the author's first real edit is saved, in the same batch and
        // for the same generation as the edit itself.
        // Binding analysis is a view of source, not a content allowlist.
        // Preview reads and every content writer share this stored base;
        // filtering here would persist the projection on the next edit.
        document: normalizeDocumentRowIds(
          storefrontPageDocumentSchema.parse(
            typeof document === "string" ? JSON.parse(document) : document,
          ),
          template.id,
        ).value,
        // An Astro page's structure is its binding view, read on its own
        // (`readRouteBindings`): never the parser here, and never Start's
        // reading of files that framework does not render.
        routeStructure:
          context.themeFramework === "astro"
            ? SOURCE_ANALYSIS_ROUTE_STRUCTURE
            : deriveTemplateRouteStructure({
                type: template.type,
                routePath: template.routePath,
                files: themeSourceFiles,
              }),
        draftRevisionId: template.draftRevisionId,
        publishedRevisionId: template.publishedRevisionId,
        liveRevisionId: liveRevisions.get(template.id) ?? null,
        draftGeneration: template.draftGeneration ?? 1,
        version,
      };
    });

    return {
      storefront: {
        id: context.storefrontId,
        name: context.storefrontName,
        domain: context.storefrontDomain,
        status: context.storefrontStatus,
        activeReleaseId: context.activeReleaseId,
      },
      theme: {
        id: context.themeId,
        name: context.themeName,
        status: context.themeStatus,
        releaseGeneration: context.themeReleaseGeneration ?? 1,
        framework: context.themeFramework ?? null,
        previewRuntime: recordedThemePreviewRuntime(
          context.themePreviewRuntime,
        ),
        // A release whose revision carries no generation cannot be shown to
        // still match the current source, so it is reported as absent rather
        // than as a reusable artifact. Publishing then builds, which is the
        // safe direction: the alternative ships an artifact of unknown vintage.
        activeRelease:
          activeRelease && activeRelease.sourceGeneration !== null
            ? {
                id: activeRelease.id,
                sourceRevisionId: activeRelease.sourceRevisionId,
                themeBuildId: activeRelease.themeBuildId,
                // Activation can survive an interrupted Worker upload. Allow
                // the normal publish path to retry without manufacturing edits.
                ...(readDeployedThemeBuildId(activeRelease.metadata) !== activeRelease.themeBuildId &&
                activeRelease.metadata?.activatedReleaseBuildId !== activeRelease.themeBuildId
                  ? { deploymentUnconfirmed: true as const }
                  : {}),
                sourceGeneration: activeRelease.sourceGeneration,
                // Its artifact holds the content it was sealed with (or may:
                // unknown counts), so other content cannot go out on it.
                buildBoundToContent:
                  activeRelease.buildContentPublicationId !== null &&
                  activeRelease.buildContentDependency !== "independent",
              }
            : null,
      },
      templates,
    };
  },

  /**
   * The plain elements of `.astro` source the editor holds, read by the
   * parser this Theme's own toolchain is compiled with. Reads the Theme's
   * root files only (they choose the toolchain) and writes nothing.
   */
  async readAstroElements(data: {
    storefrontId: string;
    themeId: string;
    source: string;
  }): Promise<
    | Readonly<{ status: "not-found" }>
    | Readonly<{ status: "refused"; reason: string; temporary: boolean }>
    | Readonly<{
        status: "read";
        elements: AstroElement[];
        uses: AstroComponentUse[];
      }>
  > {
    const owned = await readOwnedTheme(data.storefrontId, data.themeId);
    if (!owned) return { status: "not-found" };
    if (owned.themeFramework !== "astro") {
      return {
        status: "refused",
        reason: "Elements are read for Astro Themes only.",
        temporary: false,
      };
    }
    const db = await getDb();
    const toolchainFiles = await db
      .select({
        path: storefrontThemeFiles.path,
        content: storefrontThemeFiles.content,
      })
      .from(storefrontThemeFiles)
      .where(
        and(
          eq(storefrontThemeFiles.storefrontId, data.storefrontId),
          eq(storefrontThemeFiles.themeId, data.themeId),
          isNull(storefrontThemeFiles.deletedAt),
          eq(storefrontThemeFiles.encoding, "utf8"),
          inArray(storefrontThemeFiles.path, [
            ...THEME_LOCKFILE_PATHS,
            ...THEME_TOOLCHAIN_HINT_PATHS,
          ]),
        ),
      );
    const parsed = await parseAstroTemplate(
      astroParserForFiles(env, toolchainFiles),
      data.source,
    );
    if (parsed.status !== "confirmed") {
      return {
        status: "refused",
        reason:
          parsed.class === "author-syntax"
            ? "This file has a syntax error. Fix it in Code."
            : "This file could not be read for Design. Edit it in Code.",
        temporary: parsed.class === "temporarily-unconfirmable",
      };
    }
    const projection = projectAstroTemplate(data.source, parsed.result);
    if (!projection.ok) {
      return {
        status: "refused",
        reason: "Design cannot read this file. Edit it in Code.",
        temporary: false,
      };
    }
    return {
      status: "read",
      elements: withTextExpressions(readAstroElements(projection), projection),
      uses: readComponentUses(projection),
    };
  },

  /**
   * The read-only binding view of one page of an Astro Theme (M2 plan v2
   * C3, §5.1): what Core confirms from the saved source about which
   * component instances render which Document sections and fields. Writes
   * nothing and grants nothing: a write reads the source again and checks
   * every step itself.
   *
   * Ownership is the editor context's own (`readOwnedTheme`). The source
   * generation is read before the files and again after the analysis; a
   * view is returned only when both reads agree with each other and with
   * `expectedSourceGeneration`, otherwise a `source-stale` refusal carrying
   * the generation now stored, never a half-old view.
   *
   * - `not-found`: no such Theme in this storefront (or deleted).
   * - `unsupported`: not an Astro Theme, or no page at `routePath` in the
   *   saved source (an endpoint is not a page).
   * - `view`: the view, `confirmed` or refused with its class and reason.
   */
  async readRouteBindings(data: {
    storefrontId: string;
    themeId: string;
    routePath: string;
    expectedSourceGeneration: number;
  }): Promise<
    | Readonly<{ status: "not-found" }>
    | Readonly<{ status: "unsupported"; reason: string }>
    | Readonly<{ status: "view"; view: AstroRouteBindingsView }>
  > {
    const owned = await readOwnedTheme(data.storefrontId, data.themeId);
    if (!owned) return { status: "not-found" };
    if (owned.themeFramework !== "astro") {
      return {
        status: "unsupported",
        reason: "Route bindings are read for Astro Themes only.",
      };
    }
    const routePath = normalizeRoutePath(data.routePath);
    const before = owned.themeSourceGeneration;
    const stale = (generation: number, detail: string) => ({
      status: "view" as const,
      view: refusedAstroRouteBindingsView({
        routePath,
        routeFile: null,
        sourceGeneration: generation,
        routeSourceDigest: null,
        refusal: astroBindingRefusal(
          "temporarily-unconfirmable",
          "source-stale",
          detail,
        ),
      }),
    });
    if (before !== data.expectedSourceGeneration) {
      return stale(
        before,
        `the saved source is at generation ${before}, not ${data.expectedSourceGeneration}`,
      );
    }
    const files = await listThemeSourceFiles(data.storefrontId, data.themeId);
    const routes = themeRoutesFor(owned.themeFramework, files);
    const record = routes.ok
      ? routes.registry.routes.find(
          (candidate) =>
            candidate.kind === "route" &&
            !candidate.isEndpoint &&
            candidate.path === routePath,
        )
      : undefined;
    // Two files at one path: refused like the write, before any parse.
    const ambiguous = astroRouteAmbiguity(files, routePath);
    const reading =
      record && !ambiguous
        ? await readAstroRoute({
            binding: astroParserForFiles(env, files),
            files,
            route: {
              path: record.path,
              sourcePath: record.sourcePath,
              dynamic: record.dynamic,
            },
          })
        : null;
    const after = await readThemeSourceGeneration(
      data.storefrontId,
      data.themeId,
    );
    if (after === null) return { status: "not-found" };
    if (after !== before) {
      return stale(
        after,
        `the saved source changed from generation ${before} to ${after} while it was read`,
      );
    }
    if (ambiguous) {
      return {
        status: "view",
        view: refusedAstroRouteBindingsView({
          routePath,
          routeFile: null,
          sourceGeneration: before,
          routeSourceDigest: null,
          refusal: astroBindingRefusal(
            "capability-limit",
            "ambiguous-route",
            astroAmbiguousRouteDetail(routePath, ambiguous),
          ),
        }),
      };
    }
    if (!record || !reading) {
      return {
        status: "unsupported",
        reason: `${routePath} is not a page in the saved Theme source.`,
      };
    }
    if (!reading.ok) {
      const routeSource = files.find(
        (file) => file.path === record.sourcePath,
      )?.content;
      return {
        status: "view",
        view: refusedAstroRouteBindingsView({
          routePath,
          routeFile: record.sourcePath,
          sourceGeneration: before,
          routeSourceDigest:
            routeSource === undefined
              ? null
              : await astroSourceDigest(routeSource),
          refusal: reading,
        }),
      };
    }
    const view = await astroRouteBindingsView({
      routePath,
      sourceGeneration: before,
      files,
      reading,
    });
    if (view.status.kind !== "confirmed") return { status: "view", view };
    // D3 Hide: the eye's hint, from the one plan the write judges by, on
    // the same files this view read (their generation was read before and
    // after them). Never a grant: the write plans again.
    return {
      status: "view",
      view: {
        ...view,
        hide: await astroRouteHideView({
          files,
          reading,
          sectionIds: view.instances.flatMap((instance) =>
            instance.section ? [instance.section] : [],
          ),
        }),
      },
    };
  },

  /**
   * What one Astro page's saved source says of its collection and JSON
   * sources (collections v1 PR 3): the page file at a concrete address, a
   * dynamic page's parameters there, and the `collection-field` and
   * `json-import` provenance of its template
   * (`analyzeAstroCollectionEntry`). Read-only and no grant: the collection
   * service decides from it, and reads it again for every write.
   *
   * As `readRouteBindings`: ownership is the editor context's own, and the
   * source generation is read before the files and again after the parse; a
   * reading is answered only when both agree with each other and with
   * `expectedSourceGeneration`.
   *
   * The address is a static `.astro` page's path, or an address of exactly
   * one dynamic `.astro` page (`astroDynamicPageAt`). Only the page's own
   * file is parsed: the analysis follows nothing into another module.
   */
  async readRouteCollectionEntry(data: {
    storefrontId: string;
    themeId: string;
    routePath: string;
    expectedSourceGeneration: number;
  }): Promise<CollectionRouteReading> {
    const owned = await readOwnedTheme(data.storefrontId, data.themeId);
    if (!owned) return { status: "not-found" };
    if (owned.themeFramework !== "astro") {
      return {
        status: "unsupported",
        reason: "Only Astro pages can read collection data.",
      };
    }
    const before = owned.themeSourceGeneration;
    if (before !== data.expectedSourceGeneration) {
      return { status: "stale", sourceGeneration: before };
    }
    const files = await listThemeSourceFiles(data.storefrontId, data.themeId);
    const routes = themeRoutesFor(owned.themeFramework, files);
    const notPage = {
      status: "unsupported" as const,
      reason: `${data.routePath} is not an .astro page in the stored Theme source.`,
    };
    if (!routes.ok || !routes.registry.valid) return notPage;
    const fixed = staticThemePageRoutesAt(
      routes.registry.routes,
      normalizeRoutePath(data.routePath),
    );
    const dynamic =
      fixed.length === 0
        ? astroDynamicPageAt(routes.registry.routes, data.routePath)
        : null;
    const record = fixed.length === 1 ? fixed[0]! : (dynamic?.route ?? null);
    if (!record || record.isEndpoint || !record.sourcePath.endsWith(".astro")) {
      return notPage;
    }
    const source = files.find((file) => file.path === record.sourcePath);
    if (!source) return notPage;
    const outcome = await parseAstroTemplate(
      astroParserForFiles(env, files),
      source.content,
    );
    const projection =
      outcome.status === "confirmed"
        ? projectAstroTemplate(source.content, outcome.result)
        : null;
    const after = await readThemeSourceGeneration(
      data.storefrontId,
      data.themeId,
    );
    if (after === null) return { status: "not-found" };
    if (after !== before) return { status: "stale", sourceGeneration: after };
    if (outcome.status !== "confirmed") {
      console.warn(
        `[collection-entry] parser refused ${record.sourcePath} (${outcome.reason}): ${outcome.detail}`,
      );
      return {
        status: "unconfirmable",
        reason: outcome.reason,
        detail: "the .astro parser could not confirm this page",
      };
    }
    if (!projection?.ok) {
      return {
        status: "unconfirmable",
        reason: projection?.reason ?? "parser-invalid-response",
        detail: "this page's template could not be read",
      };
    }
    return {
      status: "read",
      sourceGeneration: before,
      routeFile: record.sourcePath,
      params: dynamic?.params ?? {},
      analysis: analyzeAstroCollectionEntry({
        files,
        routeFile: record.sourcePath,
        projection,
        params: Object.keys(dynamic?.params ?? {}),
      }),
    };
  },

  /**
   * Read-only component-ref samples for the manifest migration audit.
   *
   * Draft documents are read from the same editor context the UI uses. History
   * is intentionally a separate sample: template/page revisions are not
   * source-version paired, so this measures current compatibility without
   * pretending to reconstruct the source that existed when each revision was
   * authored.
   */
  async listComponentRefsForCapabilityAudit(
    storefrontId: string,
    themeId: string,
  ) {
    const context = await this.findEditorContext(storefrontId, themeId);
    if (!context) return null;

    const db = await getDb();
    const [templateHistory, pageDrafts, pageHistory] = await Promise.all([
      db
        .select({ document: storefrontThemeTemplateRevisions.document })
        .from(storefrontThemeTemplateRevisions)
        .innerJoin(
          storefrontThemeTemplates,
          eq(
            storefrontThemeTemplateRevisions.templateId,
            storefrontThemeTemplates.id,
          ),
        )
        .innerJoin(
          storefrontThemes,
          eq(storefrontThemeTemplates.themeId, storefrontThemes.id),
        )
        .where(
          and(
            eq(storefrontThemeTemplates.themeId, themeId),
            eq(storefrontThemes.storefrontId, storefrontId),
            isNull(storefrontThemeTemplates.deletedAt),
            isNull(storefrontThemes.deletedAt),
          ),
        ),
      db
        .select({ document: storefrontPageRevisions.document })
        .from(storefrontPages)
        .innerJoin(
          storefrontPageRevisions,
          and(
            eq(storefrontPageRevisions.id, storefrontPages.draftRevisionId),
            eq(storefrontPageRevisions.pageId, storefrontPages.id),
          ),
        )
        .where(
          and(
            eq(storefrontPages.storefrontId, storefrontId),
            isNull(storefrontPages.deletedAt),
          ),
        ),
      db
        .select({ document: storefrontPageRevisions.document })
        .from(storefrontPageRevisions)
        .innerJoin(
          storefrontPages,
          eq(storefrontPageRevisions.pageId, storefrontPages.id),
        )
        .where(
          and(
            eq(storefrontPages.storefrontId, storefrontId),
            isNull(storefrontPages.deletedAt),
          ),
        ),
    ]);

    return {
      draftRefs: [
        ...context.templates.flatMap((template) =>
          extractThemeDocumentComponentRefs(template.document),
        ),
        ...pageDrafts.flatMap((row) =>
          extractThemeDocumentComponentRefs(row.document),
        ),
      ],
      historicalRefs: [
        ...templateHistory.flatMap((row) =>
          extractThemeDocumentComponentRefs(row.document),
        ),
        ...pageHistory.flatMap((row) =>
          extractThemeDocumentComponentRefs(row.document),
        ),
      ],
    };
  },

  async reorderSections(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    sectionIds: string[];
    expectedDraftGeneration: number;
    createdBy: string;
  }) {
    const context = await this.findEditorContext(
      data.storefrontId,
      data.themeId,
    );
    const template = context?.templates.find(
      (item) => item.id === data.templateId,
    );
    if (!context || !template) return null;
    // Refused, as every section write is, on a framework Design cannot judge.
    if (designWritesUnavailableReason(context.theme.framework)) return null;
    // A shell that never reads the layout Document would never show the order.
    if (
      template.type === "layout" &&
      layoutIgnoresDocument(
        await listThemeSourceFiles(data.storefrontId, data.themeId),
      )
    ) {
      return null;
    }

    // The editor cannot choose a position for content it cannot bind. Refuse
    // the whole reorder, without writing, rather than moving or losing it.
    // Structure left to source analysis is never reordered here (Astro is
    // refused above); held to that rather than read as "no structure".
    if (isSourceAnalysisRouteStructure(template.routeStructure)) return null;
    const structure = template.routeStructure;
    const routeOwnsOrder =
      structure &&
      (structure.hasContentImport || structure.sections.length > 0);
    if (structure?.diagnostics.length) return null;
    if (routeOwnsOrder) {
      const boundIds = new Set(
        structure.sections.map((section) => section.slotId),
      );
      if (
        template.document.sections.some((section) => !boundIds.has(section.id))
      ) {
        return null;
      }
    }

    const currentIds = routeOwnsOrder
      ? structure.sections.map((section) => section.slotId)
      : template.document.sections.map((section) => section.id);
    if (
      currentIds.length !== data.sectionIds.length ||
      new Set(currentIds).size !== new Set(data.sectionIds).size ||
      data.sectionIds.some((id) => !currentIds.includes(id))
    )
      return null;

    const sourceGeneration = await env.DATABASE.prepare(
      `SELECT source_generation AS sourceGeneration
         FROM storefront_themes
        WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL
        LIMIT 1`,
    )
      .bind(data.themeId, data.storefrontId)
      .first<{ sourceGeneration: number }>();
    if (!sourceGeneration) return null;

    const sectionById = new Map(
      template.document.sections.map((section) => [section.id, section]),
    );
    const document = storefrontPageDocumentSchema.parse({
      ...template.document,
      // Unedited route slots are still virtual. Ordering them must not
      // fabricate content; only rearrange the stored slots that remain.
      sections: data.sectionIds.flatMap((id) => {
        const section = sectionById.get(id);
        return section ? [section] : [];
      }),
    });

    return writeTemplateDocument({
      storefrontId: data.storefrontId,
      themeId: data.themeId,
      templateId: data.templateId,
      document,
      sourceGeneration: sourceGeneration.sourceGeneration,
      draftRevisionId: template.draftRevisionId,
      publishedRevisionId: template.publishedRevisionId,
      expectedDraftGeneration: data.expectedDraftGeneration,
      createdBy: data.createdBy,
    });
  },

  /**
   * Renames one section placement.
   *
   * Beside `props`, never inside it: `props` is the component's content, is
   * spread into the component and travels to every visitor, and a component is
   * free to declare a content field of its own called `name`. This is the
   * editor's label for one placement, and the storefront never reads it —
   * which is also why it needs none of the content-field validation a props
   * write does. Clearing it restores the derived name rather than storing an
   * empty one.
   *
   * Per placement, so the same component on three pages carries three names. A
   * layout section is one entry for the whole site and therefore one name.
   */
  async renameSection(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    sectionId: string;
    name: string | null;
    expectedDraftGeneration: number;
    createdBy: string;
  }) {
    const context = await this.findEditorContext(
      data.storefrontId,
      data.themeId,
    );
    const template = context?.templates.find(
      (item) => item.id === data.templateId,
    );
    if (!context || !template) return null;
    if (designWritesUnavailableReason(context.theme.framework)) return null;
    // The editor lists no row for a section of a shell that never reads the
    // layout Document, so a name stored there would never be seen.
    if (
      template.type === "layout" &&
      layoutIgnoresDocument(
        await listThemeSourceFiles(data.storefrontId, data.themeId),
      )
    ) {
      return null;
    }
    const baseDocument = templateSectionWriteBase(template, data.sectionId);
    if (!baseDocument.sections.some((s) => s.id === data.sectionId)) {
      return null;
    }

    const sourceGeneration = await env.DATABASE.prepare(
      `SELECT source_generation AS sourceGeneration
         FROM storefront_themes
        WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL
        LIMIT 1`,
    )
      .bind(data.themeId, data.storefrontId)
      .first<{ sourceGeneration: number }>();
    if (!sourceGeneration) return null;

    const trimmed = data.name?.trim() ?? "";
    const document = storefrontPageDocumentSchema.parse({
      ...baseDocument,
      sections: baseDocument.sections.map((section) => {
        if (section.id !== data.sectionId) return section;
        const { name: _previous, ...rest } = section;
        return trimmed ? { ...rest, name: trimmed } : rest;
      }),
    });

    return writeTemplateDocument({
      storefrontId: data.storefrontId,
      themeId: data.themeId,
      templateId: data.templateId,
      document,
      sourceGeneration: sourceGeneration.sourceGeneration,
      draftRevisionId: template.draftRevisionId,
      publishedRevisionId: template.publishedRevisionId,
      expectedDraftGeneration: data.expectedDraftGeneration,
      createdBy: data.createdBy,
    });
  },

  /**
   * The document a static source route owns, created on first use.
   *
   * Only for a route no template type covers, that the saved source declares,
   * and whose path has no parameters — `contentTargetForRoutePath` decides, the
   * same rule the runtime serves by, so a document is never created where no
   * visitor could be served it. Created empty: a document is values only, the
   * route's source is its structure, and the first real write fills it.
   * Left empty — the write it was created for was refused — it previews and
   * publishes exactly as no document (the shell alone) and, having no draft
   * revision, is not an unpublished change (#218; pinned in the content
   * runtime, preview snapshot and unpublished-changes tests).
   *
   * Idempotent. Two editors opening the same route race to create it; the
   * partial unique index on (theme, route_path) lets exactly one insert land,
   * and the other reads back the one that did.
   *
   * `createdByThisCall` is true only when this call's insert created the
   * row: never for a row found existing, nor for the one a lost race reads
   * back. The editor writes with no copy of a route document only onto one
   * it created itself; generation 1 alone does not say so.
   */
  async ensureRouteTemplate(data: {
    storefrontId: string;
    themeId: string;
    routePath: string;
  }): Promise<
    | Readonly<{
        ok: true;
        createdByThisCall: boolean;
        template: Readonly<{
          id: string;
          routePath: string;
          draftGeneration: number;
          draftRevisionId: string | null;
        }>;
      }>
    | Readonly<{ ok: false; reason: string }>
  > {
    const target = contentTargetForRoutePath(data.routePath);
    // N1: an Astro Theme's home page stores its content in the `index`
    // template, which no other product path creates for it.
    if (
      target.kind === "template" &&
      target.type === "index" &&
      normalizeRoutePath(data.routePath) === "/"
    ) {
      const owned = await readOwnedTheme(data.storefrontId, data.themeId);
      if (owned?.themeFramework === "astro") {
        return ensureAstroHomeTemplate(data);
      }
    }
    if (target.kind === "template") {
      return {
        ok: false,
        reason: `${data.routePath} stores its content in the ${target.type} template.`,
      };
    }
    if (target.kind === "unsupported") {
      return { ok: false, reason: target.reason };
    }

    const db = await getDb();
    const [theme] = await db
      .select({
        id: storefrontThemes.id,
        framework: storefrontThemes.framework,
      })
      .from(storefrontThemes)
      .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
      .where(
        and(
          eq(storefrontThemes.id, data.themeId),
          eq(storefronts.id, data.storefrontId),
          isNull(storefrontThemes.deletedAt),
          isNull(storefronts.deletedAt),
        ),
      )
      .limit(1);
    if (!theme) return { ok: false, reason: "Theme not found." };
    // A route document is checked against the routes of the framework the
    // Theme records: Start's route files, or an Astro Theme's pages (C5;
    // no parser: the row is empty, and content is proven when written).
    // Any other framework is refused.
    const capability = designWriteCapability(
      theme.framework,
      "route-document-create",
    );
    if (!capability.ok) return { ok: false, reason: capability.reason };

    const files = await listThemeSourceFiles(data.storefrontId, data.themeId);
    const page = routePageInSource(
      theme.framework,
      capability.via,
      files,
      target.routePath,
    );
    if (!page.ok) return page;

    const readExisting = async () => {
      const [row] = await db
        .select({
          id: storefrontThemeTemplates.id,
          draftGeneration: storefrontThemeTemplates.draftGeneration,
          draftRevisionId: storefrontThemeTemplates.draftRevisionId,
        })
        .from(storefrontThemeTemplates)
        .where(
          and(
            eq(storefrontThemeTemplates.themeId, data.themeId),
            eq(storefrontThemeTemplates.routePath, target.routePath),
            isNull(storefrontThemeTemplates.deletedAt),
          ),
        )
        .limit(1);
      return row
        ? {
            ok: true as const,
            // Found, not inserted by this call (also after a lost race).
            createdByThisCall: false,
            template: {
              id: row.id,
              routePath: target.routePath,
              draftGeneration: row.draftGeneration ?? 1,
              draftRevisionId: row.draftRevisionId,
            },
          }
        : null;
    };

    const existing = await readExisting();
    if (existing) return existing;

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    try {
      await db.insert(storefrontThemeTemplates).values({
        id,
        themeId: data.themeId,
        type: "page",
        // Unique per (theme, type, name) as well; the path is the one name
        // that cannot collide with another route's document.
        name: target.routePath,
        routePath: target.routePath,
        document: { version: 1, sections: [] },
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // Lost the race to another editor: theirs is the document.
      const created = await readExisting();
      if (created) return created;
      throw error;
    }
    return {
      ok: true,
      createdByThisCall: true,
      template: {
        id,
        routePath: target.routePath,
        draftGeneration: 1,
        draftRevisionId: null,
      },
    };
  },

  async updateSectionProps(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    sectionId: string;
    props: Record<string, unknown>;
    expectedDraftGeneration: number;
    expectedSourceGeneration: number;
    createdBy: string;
    /** The route the editor is showing; see `resolveSectionSourceComponent`. */
    routePath?: string;
    /** Declared fields whose stored value is removed; the code default renders. */
    resetProps?: readonly string[];
    /**
     * Astro only (M2 P5): the v2 boundary id of the instance the selection
     * named, and the sha256 of its component file the selection was
     * confirmed against. Claims from a page that runs author code: Core
     * verifies both on the snapshot this write reads. Unused for Start.
     */
    identity?: string;
    componentDigest?: string;
  }) {
    const context = await this.findEditorContext(
      data.storefrontId,
      data.themeId,
    );
    const template = context?.templates.find(
      (item) => item.id === data.templateId,
    );
    if (!context || !template) return null;

    // This is the selection's generation, not whatever a refetch last saw.
    // The final document batch repeats this precondition atomically, so a
    // source edit after this read cannot race through the preliminary check.
    const selectedSource = await env.DATABASE.prepare(
      "SELECT source_generation AS generation FROM storefront_themes WHERE id = ?1 AND storefront_id = ?2 AND deleted_at IS NULL",
    )
      .bind(data.themeId, data.storefrontId)
      .first<{ generation: number }>();
    if (!selectedSource) return null;
    if (
      !Number.isSafeInteger(data.expectedSourceGeneration) ||
      data.expectedSourceGeneration < 1 ||
      selectedSource.generation !== data.expectedSourceGeneration
    ) {
      throw new Error(SELECTION_SOURCE_CONFLICT);
    }

    let baseDocument: StorefrontPageDocument;
    let targetSection: StorefrontPageDocument["sections"][number] | undefined;
    let sectionComponentRef: string | null;
    let b1ProofRequired: boolean;
    let astroSectionWrite = false;
    let b1Claims: ReadonlyMap<
      string,
      Extract<B1Claim, { kind: "claim" }> | null
    > = new Map();

    const capability = designWriteCapability(
      context.theme.framework,
      "section-values",
    );
    // M3 Hide: a hide is judged by the classifier of the framework this
    // write's own capability check reads from the owned Theme: Start's
    // (`theme-hide-capability.ts`) or, D3, Astro's Hide plan
    // (`resolveAstroSectionVisibility`). Any other is refused before
    // anything is read or written. Showing a section is not judged here.
    if (
      data.props.enabled === false &&
      !(
        capability.ok &&
        (capability.via === "start" || capability.via === "astro")
      )
    ) {
      throw sectionHideRefusal(
        "framework-not-supported",
        hideRefusalMessage("framework-not-supported"),
      );
    }
    if (capability.ok && capability.via === "astro") {
      // C5: an Astro section is written only through Core's own proof on
      // the snapshot this write reads (`resolveAstroSectionWrite`); the B1
      // field check, the capability allowlist and the CAS below are the
      // same as Start's.
      // D3: showing or hiding is its own write, judged on the Hide plan
      // (`resolveAstroSectionVisibility`); one that also sets or resets a
      // field says two things and is refused.
      if (Object.prototype.hasOwnProperty.call(data.props, "enabled")) {
        if (
          typeof data.props.enabled !== "boolean" ||
          Object.keys(data.props).length !== 1 ||
          (data.resetProps?.length ?? 0) > 0
        ) {
          throw new Error(
            sectionSourceRefusalMessage(
              false,
              "section-visibility-mixed",
              "Design shows or hides a section of an Astro page on its own, not together with a field change.",
            ),
          );
        }
        const astro = await resolveAstroSectionVisibility({
          storefrontId: data.storefrontId,
          themeId: data.themeId,
          template,
          sectionId: data.sectionId,
          enabled: data.props.enabled,
          routePath: data.routePath,
          identity: data.identity,
          componentDigest: data.componentDigest,
        });
        baseDocument = astro.baseDocument;
        targetSection = astro.targetSection;
        sectionComponentRef = astro.componentRef;
        // No field is written: nothing to claim, every field key refused.
        b1ProofRequired = true;
        astroSectionWrite = true;
      } else {
        const astro = await resolveAstroSectionWrite({
          storefrontId: data.storefrontId,
          themeId: data.themeId,
          template,
          sectionId: data.sectionId,
          routePath: data.routePath,
          identity: data.identity,
          componentDigest: data.componentDigest,
        });
        baseDocument = astro.baseDocument;
        targetSection = astro.targetSection;
        sectionComponentRef = astro.componentRef;
        b1ProofRequired = true;
        astroSectionWrite = true;
        b1Claims = astro.claims;
      }
    } else {
      baseDocument = templateSectionWriteBase(template, data.sectionId);
      targetSection = baseDocument.sections.find(
        (section) => section.id === data.sectionId,
      );
      if (!targetSection) return null;

      const themeSourceFiles = await listThemeSourceFiles(
        data.storefrontId,
        data.themeId,
      );
      const sourceComponent = resolveSectionSourceComponent({
        framework: context.theme.framework,
        templateType: template.type,
        templateRoutePath: template.routePath ?? null,
        sectionId: data.sectionId,
        files: themeSourceFiles,
        routePath: data.routePath,
      });
      if (sourceComponent.kind === "unconfirmed") {
        throw new Error(
          `${SECTION_SOURCE_UNCONFIRMED}: ${sourceComponent.reason}`,
        );
      }
      sectionComponentRef =
        sourceComponent.kind === "confirmed"
          ? sourceComponent.componentRef
          : (targetSection.componentRef ?? null);

      // Wherever the source confirms the section, derive the write mapping
      // again from the exact source snapshot used to resolve it. Canvas
      // metadata is only a locator: it cannot authorize or redirect a
      // Document write.
      //
      // This holds for the layout as much as for a route: the call site is
      // then the layout file `deriveThemeLayoutSections` found the section
      // in, which the same B1 analysis already reads to find layout
      // sections. A layout that overrides a stored field after its spread
      // would otherwise accept an edit the rendered page never shows.
      b1ProofRequired = sourceComponent.kind === "confirmed";
      if (sourceComponent.kind === "confirmed") {
        const sourceAnalysis = analyzeB1Route(
          themeSourceFiles.filter(
            (file): file is typeof file & { content: string } =>
              typeof file.content === "string",
          ),
          sourceComponent.callSitePath,
        );
        const normalizedComponentPath = normalizeThemeSourcePath(
          sourceComponent.componentSourcePath,
        );
        const matchingInstances = sourceAnalysis.instances.filter(
          (instance) =>
            instance.section === data.sectionId &&
            instance.componentPath !== null &&
            normalizeThemeSourcePath(instance.componentPath) ===
              normalizedComponentPath,
        );
        // A confirmed source-backed section must also have one exact B1
        // source instance. Missing, duplicate or diagnostically ambiguous
        // provenance leaves an empty proof map, so every capability-allowed
        // write fails closed below; it never falls back to a
        // name-based/legacy guess.
        if (
          matchingInstances.length === 1 &&
          sourceAnalysis.diagnostics.length === 0
        ) {
          b1Claims = b1ClaimsForSection(matchingInstances[0]!, data.sectionId);
        }
      }

      // M3 Hide: a section becomes hidden only where the saved source proves
      // Morph can omit every place that reads it. Judged on the same source
      // snapshot as the proof above, read between the two source-generation
      // checks; the final batch repeats that precondition, so the verdict
      // belongs to the generation that is written. Showing a section, and
      // keeping a hidden one hidden, are never judged here. (An Astro page
      // refuses every visibility write above.)
      // Every route that serves this template is judged, not only the one
      // the editor shows: each of them renders the hidden section.
      if (data.props.enabled === false && targetSection.enabled !== false) {
        const callSites = templateHideCallSites({
          framework: context.theme.framework,
          templateType: template.type,
          templateRoutePath: template.routePath ?? null,
          sectionId: data.sectionId,
          files: themeSourceFiles,
        });
        for (const callSite of callSites) {
          if (callSite === "not-rendered") continue;
          if (callSite !== null && typeof callSite === "object") {
            throw sectionHideRefusal(
              "source-unconfirmed",
              `Morph cannot hide this section yet: ${callSite.unconfirmed}`,
            );
          }
          assertSectionHideSupported({
            files: themeSourceFiles,
            callSitePath: callSite,
            slot: data.sectionId,
            scope: template.type === "layout" ? "layout" : "route",
          });
        }
      }
    }
    if (!targetSection) return null;

    const manifestState = await env.DATABASE.prepare(
      `
      SELECT
        th.source_generation AS sourceGeneration,
        COALESCE(
          f.content,
          json_extract(th.metadata, '$.legacyManifestArchive.manifestContent')
        ) AS manifestContent
      FROM storefront_themes th
      LEFT JOIN storefront_theme_files f
        ON f.storefront_id = th.storefront_id
        AND f.theme_id = th.id
        AND f.path = 'morph.theme.json'
        AND f.deleted_at IS NULL
      WHERE th.id = ?1
        AND th.storefront_id = ?2
        AND th.deleted_at IS NULL
      LIMIT 1
    `,
    )
      .bind(data.themeId, data.storefrontId)
      .first<{ sourceGeneration: number; manifestContent: string | null }>();
    if (!manifestState) return null;
    if (manifestState.sourceGeneration !== data.expectedSourceGeneration) {
      throw new Error(SELECTION_SOURCE_CONFLICT);
    }
    // Components may declare their editable fields in their own source, so the
    // manifest alone no longer answers what this mutation is allowed to write.
    // Only the sources the manifest references are read, never the whole
    // workspace, and the client cannot influence which paths are loaded.
    const themeCapabilityState = await resolveThemeContentCapabilities({
      manifestContent: manifestState.manifestContent,
      additionalSourcePaths: sectionComponentRef?.startsWith("src/")
        ? [sectionComponentRef]
        : [],
      readSource: async (path) => {
        const row = await env.DATABASE.prepare(
          `
          SELECT content
          FROM storefront_theme_files
          WHERE storefront_id = ?1 AND theme_id = ?2 AND path = ?3
            AND deleted_at IS NULL
          LIMIT 1
        `,
        )
          .bind(data.storefrontId, data.themeId, path)
          .first<{ content: string | null }>();
        return row?.content ?? null;
      },
    });
    const themeCapabilities = themeCapabilityState.capabilities;
    // No ref and an unrecognised ref are different questions.
    //
    // A section written before refs existed names nothing, and the section type
    // is how a Theme names its components, so that is a safe answer. A section
    // that names `hero.unregistered-custom` has been answered already: this
    // Theme has no such component, and resolving it to `hero.default` would
    // check the incoming values against a component the document never named.
    // So an unrecognised ref is refused rather than reinterpreted.
    //
    // This used to fall back in both cases, because an unresolved ref makes
    // the filter below answer "nothing is allowed here" and turned a partial
    // edit into an erasure. That erasure came from running the *stored* props
    // through the same filter, which the guard below now prevents — the
    // fallback was treating a symptom, and hid a real mismatch while doing it.
    const resolvedComponentRef =
      sectionComponentRef ??
      themeCapabilityState.sectionComponentRefs[targetSection.type] ??
      null;

    const { enabled: propEnabled, ...restProps } = data.props;
    if (b1ProofRequired) {
      const b1Failure = findB1WriteProvenanceFailure({
        sectionId: data.sectionId,
        allowedFields: sectionContentFieldKeys(
          targetSection.type,
          resolvedComponentRef,
          themeCapabilities,
        ),
        requestedFields: [
          ...Object.keys(restProps),
          ...(data.resetProps ?? []),
        ],
        claimsByStoredField: b1Claims,
        storedProps:
          (targetSection.props as Record<string, unknown> | null) ?? null,
      });
      if (b1Failure) {
        throw new Error(
          `${INVALID_CONTENT_FIELD_ERROR}:${b1Failure.field}:${b1Failure.reason}`,
        );
      }
    }
    // Owner decision Q4: on an Astro section a number, boolean or select is
    // controlled by code. B1 can claim one that arrives through a spread, so
    // Core refuses its write or reset here as well, before anything is read
    // for the write, never relying on the Inspector withholding the input.
    if (astroSectionWrite) {
      const declared = resolvedComponentRef
        ? themeCapabilities[resolvedComponentRef]?.fields
        : undefined;
      for (const key of [
        ...Object.keys(restProps),
        ...(data.resetProps ?? []),
      ]) {
        const type = declared?.[key]?.type;
        if (type && ASTRO_DEFERRED_TYPES.has(type)) {
          throw new Error(
            `${INVALID_CONTENT_FIELD_ERROR}:${key}:deferred-type`,
          );
        }
      }
    }
    // Asset references are resolved against the library before anything is
    // stored: the shape validation upstream only checks that the id parses,
    // not that it names an asset of the right kind, and it takes the URL on
    // the caller's word.
    const assetIds = collectMediaAssetIds(restProps);
    const verifiedProps =
      assetIds.size > 0
        ? verifyMediaReferences({
            props: restProps,
            assetsById: new Map(
              (await assetDal.findByIds([...assetIds])).map((asset) => [
                asset.id,
                {
                  id: asset.id,
                  type: asset.type,
                  url: asset.url,
                  width: asset.width,
                  height: asset.height,
                },
              ]),
            ),
          })
        : restProps;
    // A list's rows keep what they store beside their declared fields, as the
    // section's own undeclared props do below (`carryStoredRowValues`).
    const carriedRows = carryStoredRowValues({
      filtered: filterSectionContentProps(
        targetSection.type,
        verifiedProps,
        resolvedComponentRef,
        themeCapabilities,
      ),
      sent: verifiedProps,
      stored: (targetSection.props as Record<string, unknown> | null) ?? {},
      capability: resolvedComponentRef
        ? themeCapabilities[resolvedComponentRef]
        : null,
    });
    const cleanIncomingProps = carriedRows.props;
    // Existing props are carried through unvalidated and unfiltered.
    //
    // `contentFields` is an authoring allowlist, not the complete runtime prop
    // schema, so a partial content edit must not erase references or other
    // persisted component data. It must also not *reject* the edit: this used
    // to assert the stored props against the current declaration, which meant
    // that changing a declaration — a new maxLength, a changed type — made
    // every section still holding older content permanently uneditable,
    // including the very field that needed correcting. Only the incoming value
    // is validated, by `filterSectionContentProps` above.
    //
    // This used to hold only when the component's capability resolved, and to
    // re-filter the stored props otherwise — which returns `{}` for a ref the
    // manifest does not know. Editing one word of a header then deleted its
    // navigation, its cart link and everything else it held. Validation
    // belongs to what the client sent; what is already stored was validated
    // when it was written.
    const cleanExistingProps =
      (targetSection.props as Record<string, unknown>) ?? {};

    // Removing a value is only offered for what could have been written: a
    // declared field. A key sent both to set and to remove says two things.
    const resetProps = data.resetProps ?? [];
    if (resetProps.length > 0) {
      const fieldKeys = sectionContentFieldKeys(
        targetSection.type,
        resolvedComponentRef,
        themeCapabilities,
      );
      for (const key of resetProps) {
        if (
          !fieldKeys.has(key) ||
          Object.prototype.hasOwnProperty.call(restProps, key)
        ) {
          throw new Error(
            `${INVALID_CONTENT_FIELD_ERROR}:${key}:not-resettable`,
          );
        }
      }
    }
    const nextProps: Record<string, unknown> = {
      ...cleanExistingProps,
      ...cleanIncomingProps,
    };
    for (const key of resetProps) delete nextProps[key];
    // Values the client changed that the filter did not let through: fields
    // the current source does not declare. Nothing is written to them, and
    // the write still succeeds for the rest, so the tab is told which — it may
    // be holding a declaration another tab has since changed or deleted, and
    // would otherwise show the value as saved. A carried value the client did
    // not change is not one: it is how undeclared runtime props round-trip.
    // A list row's undeclared value is the same, reported by its path.
    const droppedProps = [
      ...Object.keys(verifiedProps).filter(
        (key) =>
          !Object.prototype.hasOwnProperty.call(cleanIncomingProps, key) &&
          !sameContent(verifiedProps[key], nextProps[key]),
      ),
      ...carriedRows.dropped,
    ];

    const document = storefrontPageDocumentSchema.parse({
      ...baseDocument,
      sections: baseDocument.sections.map((section) =>
        section.id === data.sectionId
          ? {
              ...section,
              componentRef: resolvedComponentRef ?? section.componentRef,
              enabled:
                typeof propEnabled === "boolean"
                  ? propEnabled
                  : section.enabled !== false,
              props: nextProps,
            }
          : section,
      ),
    });

    const written = await writeTemplateDocument({
      storefrontId: data.storefrontId,
      themeId: data.themeId,
      templateId: data.templateId,
      document,
      sourceGeneration: data.expectedSourceGeneration,
      selectionSourceBaseline: true,
      draftRevisionId: template.draftRevisionId,
      publishedRevisionId: template.publishedRevisionId,
      expectedDraftGeneration: data.expectedDraftGeneration,
      createdBy: data.createdBy,
    });
    return { ...written, droppedProps };
  },

  async publishTemplate(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    sourceRevisionId?: string;
    expectedDraftRevisionId: string;
    expectedDraftGeneration: number;
    expectedReleaseGeneration: number;
    /**
     * The shared layout draft the author was shown this publish would also
     * seal (`findPublishScope`), or null for "this page only". Any other
     * pending layout refuses the publish (`PUBLISH_SCOPE_CHANGED`).
     */
    expectedSharedLayoutRevisionId?: string | null;
    themeBuildId?: string;
    createdBy?: string;
    /** What changed, for recognising this release in the history later. */
    note?: string;
    /**
     * Awaited right before the batch that makes the release live; throwing
     * stops the publish with nothing written. The deployment lease's
     * `beginSwitch`: a publish whose lease was taken over ends here. Required,
     * so no publish path can move the pointer without it.
     */
    beforeSwitch: () => Promise<void>;
    /**
     * Checks the source revision this publish has resolved, before anything
     * is activated; throwing refuses the publish with nothing written.
     *
     * Required, so no publish path can leave it out, and called with the
     * revision chosen here rather than one the caller worked out itself:
     * which revision goes live is decided below, from the request, the newest
     * matching build or the active release, and a caller that repeated that
     * logic would eventually check a different revision from the one
     * published. See `assertPublishPublicFiles`.
     */
    verifySourceRevision: (sourceRevisionId: string) => Promise<void>;
    /**
     * Checks the build this publish is about to activate against what a
     * production deployment refuses before reading anything else of it (its
     * Worker config's compatibility flags: `assertProductionCompatibilityFlags`).
     * Called before the batch below, so a refused build never becomes the
     * active release; throwing refuses the publish with nothing written.
     * Required for the same reason as `verifySourceRevision`.
     */
    staticPublish?: {
      owner: string;
      verify: (
        input: Pick<
          Parameters<typeof verifyStaticAstroRelease>[0],
          "build" | "release"
        >,
      ) => Promise<void>;
    };
    verifyProductionBuild: (build: {
      themeBuildId: string;
      artifactPrefix: string;
      storefrontId?: string;
      themeId?: string;
      sourceRevisionId?: string | null;
      compilerId?: string | null;
      status?: string;
      contentPublicationId?: string | null;
      contentDependency?: string | null;
      manifestJson?: unknown;
    }) => Promise<void>;
    /**
     * The storefront's page subdomains (`storefront_domains` rows with a
     * route: `storefrontDomainDal.listRouteMappings`). A publish whose sealed
     * source no longer has one of those routes is refused with nothing
     * written (`PUBLISH_MAPPED_ROUTE_REMOVED`), judged against the revision
     * resolved here. Required for the same reason as `verifySourceRevision`.
     * Activating an existing release (rollback) does not come through here
     * and is never judged.
     */
    listMappedDomainRoutes: () => Promise<
      readonly { hostname: string; routePath: string }[]
    >;
    /**
     * Whether this server's deployer uploads (`deployerUploadsPlan`), which
     * decides whether "already published" needs the current deployment
     * policy (`isPublishAlreadyLive`). Required so a caller cannot leave it
     * out and silently pick one meaning.
     */
    deploymentPolicyRequired: boolean;
    /**
     * The files of the source revision this publish resolved (text content,
     * or null for a binary file). Required for the same reason as
     * `verifySourceRevision`: the hidden sections being sealed are judged
     * against the revision the build was made from, never the workspace
     * (M3 Hide, `findPublishHiddenSectionProblems`).
     */
    readSourceRevisionFiles: (
      sourceRevisionId: string,
    ) => Promise<readonly { path: string; content: string | null }[]>;
    /**
     * Makes ready everything outside D1 that the new release needs, before D1
     * names it: called once, after every check, and only for a release a
     * Worker serves. Throwing refuses the publish with nothing written. The
     * batch below holds its preconditions again afterwards, so an edit made
     * meanwhile still refuses the publish; what was made ready must be
     * harmless unused.
     */
    stage?: (target: PublishStageTarget) => Promise<void>;
  }) {
    const noteMetadata = withReleaseNote(null, data.note);
    const db = await getDb();
    const [template] = await db
      .select({
        draftRevisionId: storefrontThemeTemplates.draftRevisionId,
        publishedRevisionId: storefrontThemeTemplates.publishedRevisionId,
        draftGeneration: storefrontThemeTemplates.draftGeneration,
        routePath: storefrontThemeTemplates.routePath,
        publishedSourceRevisionId: storefrontThemes.publishedSourceRevisionId,
        releaseGeneration: storefrontThemes.releaseGeneration,
        sourceGeneration: storefrontThemes.sourceGeneration,
        framework: storefrontThemes.framework,
        activeReleaseId: storefronts.activeReleaseId,
      })
      .from(storefrontThemeTemplates)
      .innerJoin(
        storefrontThemes,
        eq(storefrontThemeTemplates.themeId, storefrontThemes.id),
      )
      .innerJoin(storefronts, eq(storefrontThemes.storefrontId, storefronts.id))
      .where(
        and(
          eq(storefronts.id, data.storefrontId),
          eq(storefrontThemes.id, data.themeId),
          eq(storefrontThemeTemplates.id, data.templateId),
          isNull(storefronts.deletedAt),
          isNull(storefrontThemes.deletedAt),
          isNull(storefrontThemeTemplates.deletedAt),
        ),
      )
      .limit(1);

    if (!template) return null;

    const [activeRelease] = template.activeReleaseId
      ? await db
          .select({
            id: storefrontReleases.id,
            sourceRevisionId: storefrontReleases.sourceRevisionId,
            themeBuildId: storefrontReleases.themeBuildId,
            // Read before this publish activates anything, because afterwards
            // the active release is the new one and its deployment record is
            // necessarily empty.
            metadata: storefrontReleases.metadata,
            contentPublicationId: storefrontReleases.contentPublicationId,
            sourceGeneration: storefrontThemeRevisions.sourceGeneration,
          })
          .from(storefrontReleases)
          .innerJoin(
            storefrontThemeRevisions,
            eq(
              storefrontReleases.sourceRevisionId,
              storefrontThemeRevisions.id,
            ),
          )
          .where(
            and(
              eq(storefrontReleases.id, template.activeReleaseId),
              eq(storefrontReleases.storefrontId, data.storefrontId),
              eq(storefrontReleases.themeId, data.themeId),
              eq(storefrontReleases.status, "available"),
              isNull(storefrontReleases.deletedAt),
            ),
          )
          .limit(1)
      : [];
    // A publish that names no build republishes the active release's own
    // build, and only while the Theme's source is the one that build was made
    // from; otherwise it must build. No other build is picked on its behalf:
    // "the newest succeeded build for this source" is an artifact nobody chose
    // for this publish, sealed with content nobody checked against it.
    const sourceRevisionId =
      data.sourceRevisionId ?? activeRelease?.sourceRevisionId;
    const themeBuildId = data.themeBuildId ?? activeRelease?.themeBuildId;
    if (
      !data.sourceRevisionId &&
      (activeRelease?.sourceGeneration == null ||
        activeRelease.sourceGeneration !== template.sourceGeneration)
    ) {
      throw new Error(
        "PUBLISH_BUILD_NOT_READY: Theme source changed after the active release. Build Preview is required before publishing.",
      );
    }
    if (!sourceRevisionId || !themeBuildId) {
      throw new Error(
        "PUBLISH_BUILD_NOT_READY: No succeeded Build Preview is available for this storefront theme.",
      );
    }

    const [build] = await db
      .select({
        sourceRevisionId: storefrontThemeBuilds.sourceRevisionId,
        status: storefrontThemeBuilds.status,
        artifactPrefix: storefrontThemeBuilds.artifactPrefix,
        manifestJson: storefrontThemeBuilds.manifestJson,
        routeManifestJson: storefrontThemeBuilds.routeManifestJson,
        contentPublicationId: storefrontThemeBuilds.contentPublicationId,
        contentDependency: storefrontThemeBuilds.contentDependency,
        compilerId: storefrontThemeBuilds.compilerId,
        compilerVersion: storefrontThemeBuilds.compilerVersion,
        framework: storefrontThemeBuilds.framework,
        toolchainId: storefrontThemeBuilds.toolchainId,
      })
      .from(storefrontThemeBuilds)
      .where(
        and(
          eq(storefrontThemeBuilds.id, themeBuildId),
          eq(storefrontThemeBuilds.storefrontId, data.storefrontId),
          eq(storefrontThemeBuilds.themeId, data.themeId),
          isNull(storefrontThemeBuilds.deletedAt),
        ),
      )
      .limit(1);

    if (!build) {
      throw new Error(
        `PUBLISH_BUILD_NOT_FOUND: Theme build "${themeBuildId}" was not found for this storefront theme.`,
      );
    }
    if (build.status !== "succeeded") {
      throw new Error(
        `PUBLISH_BUILD_NOT_READY: Theme build "${themeBuildId}" is not succeeded (status: ${build.status}).`,
      );
    }
    if (
      build.sourceRevisionId !== sourceRevisionId ||
      !build.artifactPrefix ||
      !build.manifestJson
    ) {
      throw new Error(
        `PUBLISH_BUILD_MISMATCH: Theme build "${themeBuildId}" is not bound to source revision "${sourceRevisionId}" or has no immutable artifact.`,
      );
    }
    // A build made before the current Web Worker guard keeps its frozen
    // record, but is not published as current: Build Preview builds again
    // under the guard (theme-worker-guard-version.ts). Only a new publish is
    // judged: activating an existing release (rollback) and restoring the
    // previous release after a failed publish put back an artifact that was
    // already published, and stay available for one built before the guard.
    const workerGuardProblem = workerGuardPublishProblem(build);
    if (workerGuardProblem) {
      throw new Error(
        `PUBLISH_BUILD_GUARD_STALE: Theme build "${themeBuildId}" cannot be published because ${workerGuardProblem}. Build Preview is required before publishing.`,
      );
    }

    // The same rule for the toolchain: a Start build made on an earlier
    // toolchain carries that toolchain's Start, security fixes missing
    // (theme-toolchains.ts, `toolchainPublishProblem`), and is not sealed
    // into a new release, whether this publish named it or is republishing
    // the active release's own build. Activating an existing release stays
    // possible, as above.
    const toolchainProblem = toolchainPublishProblem(build);
    if (toolchainProblem) {
      throw new Error(
        `PUBLISH_BUILD_TOOLCHAIN_STALE: Theme build "${themeBuildId}" cannot be published because ${toolchainProblem}. Build Preview is required before publishing.`,
      );
    }

    // The revision and its build are settled, and nothing has been written.
    // Read while the revision is being verified, and used only once it is.
    const reading = data.readSourceRevisionFiles(sourceRevisionId);
    reading.catch(() => undefined);
    await data.verifySourceRevision(sourceRevisionId);
    assertNoPlatformRoutes({ routeManifest: build.routeManifestJson });
    assertNoPersistedPlatformRoutes(build.manifestJson);
    const sealedFiles = await reading;
    const staffPaths = sealStaffPaths(sealedFiles, build.manifestJson);
    const releaseMetadata = staffPaths.length
      ? { ...noteMetadata, staffPaths }
      : noteMetadata;

    // A route's own document is sealed only while the source this publish
    // seals still has that page. Deleting a page keeps its document, and an
    // editor address can still name it (by id, or by its stored path): it is
    // refused, never published as a live page nothing serves.
    let sealedSourceTextFiles:
      readonly { path: string; content: string }[] | null = null;
    const readSealedSourceTextFiles = () =>
      (sealedSourceTextFiles ??= sealedFiles.filter(
        (file): file is { path: string; content: string } =>
          typeof file.content === "string",
      ));
    /**
     * Whether `routePath` is a page of the source revision this publish
     * seals, by the one page rule (`routePageInThemeSource`). `judged` is
     * false where there is no route registry to ask: a framework Design
     * does not write, or a legacy Start source with no route files (as
     * `resolveSectionSourceComponent`).
     */
    const pageInSealedSource = async (
      routePath: string,
    ): Promise<
      | Readonly<{ ok: true; judged: boolean }>
      | Readonly<{ ok: false; judged: boolean; reason: string }>
    > => {
      const capability = designWriteCapability(
        template.framework,
        "route-document-create",
      );
      if (!capability.ok) {
        return { ok: false, judged: false, reason: capability.reason };
      }
      const sealedSourceTextFiles = readSealedSourceTextFiles();
      if (
        capability.via === "start" &&
        !sealedSourceTextFiles.some((file) =>
          file.path.startsWith("src/routes/"),
        )
      ) {
        return { ok: true, judged: false };
      }
      const page = routePageInThemeSource(
        template.framework,
        sealedSourceTextFiles,
        routePath,
      );
      return page.ok
        ? { ok: true, judged: true }
        : { ok: false, judged: !page.unknown, reason: page.reason };
    };
    if (template.routePath) {
      const routePath = template.routePath;
      const page = await pageInSealedSource(routePath);
      if (!page.ok) {
        throw new Error(
          `PUBLISH_ROUTE_MISSING: ${routePath} is no longer a page of this Theme, so its content cannot be published (${page.reason}). Restore the page in Code mode, or open a page the Theme has.`,
        );
      }
    }

    // A page subdomain serves one route of the live release and everything
    // under it. A source that no longer has that route would leave the
    // hostname answering 404 for every URL, so it is not published; the
    // author restores the page or takes it off the domain first. Not judged
    // where the source's routes cannot be read (`findRemovedMappedRoutes`).
    const mappedRoutes = await data.listMappedDomainRoutes();
    let mappedRouteStateAfterPublish: "ok" | "unverified" | null = null;
    if (mappedRoutes.length > 0) {
      const { judged, removed } = findRemovedMappedRoutes(
        template.framework,
        readSealedSourceTextFiles(),
        mappedRoutes,
      );
      if (removed.length > 0) {
        throw new Error(
          `${PUBLISH_MAPPED_ROUTE_REMOVED}: ${mappedRouteRemovedMessage(removed)}`,
        );
      }
      mappedRouteStateAfterPublish = judged ? "ok" : "unverified";
    }

    const [revision] = await db
      .select({ document: storefrontThemeTemplateRevisions.document })
      .from(storefrontThemeTemplateRevisions)
      .where(
        and(
          eq(storefrontThemeTemplateRevisions.id, data.expectedDraftRevisionId),
          eq(storefrontThemeTemplateRevisions.templateId, data.templateId),
        ),
      )
      .limit(1);
    if (!revision) return null;

    // The same normalization the editor and every draft write apply, so what
    // gets sealed into a release is complete. A Store whose rows were never
    // repaired — nobody edited it since row identity existed — would otherwise
    // publish a snapshot with unidentified rows, and a release is immutable:
    // the only way to correct it afterwards is another release.
    //
    // Idempotent, so for a document the editor already repaired this changes
    // nothing and derives the same ids it would have derived there.
    const document = normalizeDocumentRowIds(
      storefrontPageDocumentSchema.parse(
        typeof revision.document === "string"
          ? JSON.parse(revision.document)
          : revision.document,
      ),
      data.templateId,
    ).value;

    // Draft persistence is ahead of native build/runtime integration. Never
    // publish a policy-labelled SSG/ISR/CSR release that still executes SSR.
    // Remove each refusal only alongside its end-to-end implementation.
    assertRenderingModeReady(document);

    // The same read `findPublishScope` answers the confirmation from.
    const shell = await readPendingSharedLayout(data.themeId, data.templateId);
    const pendingShell = shell
      ? {
          id: shell.id,
          revisionId: shell.revisionId,
          draftGeneration: shell.draftGeneration,
          document: normalizeDocumentRowIds(
            storefrontPageDocumentSchema.parse(
              typeof shell.document === "string"
                ? JSON.parse(shell.document)
                : shell.document,
            ),
            shell.id,
          ).value,
        }
      : null;

    // The author confirmed a scope; never seal more (or other) than that. A
    // layout that became pending, changed, or went live elsewhere after the
    // confirmation read it refuses the publish with nothing written, the way
    // a draft that moved on does. Omitted only by callers with no
    // confirmation to honour.
    if (
      data.expectedSharedLayoutRevisionId !== undefined &&
      (pendingShell?.revisionId ?? null) !== data.expectedSharedLayoutRevisionId
    ) {
      throw new Error(
        `${PUBLISH_SCOPE_CHANGED}: The shared layout changed after this publish was confirmed.`,
      );
    }

    // A page publish also seals the pending layout: do not let a website
    // default bypass the same check by entering through that side of the batch.
    if (pendingShell) assertRenderingModeReady(pendingShell.document);

    const now = new Date().toISOString();
    // "Already live" means the live release serves this draft, not that the
    // template row once recorded it as published: a rollback moves the live
    // release back without touching template rows, and the draft published
    // before it would be reported live while the storefront serves the
    // release the rollback chose.
    const [liveServesDraft] = activeRelease?.contentPublicationId
      ? await db
          .select({ id: storefrontContentPublicationItems.id })
          .from(storefrontContentPublicationItems)
          .where(
            and(
              eq(
                storefrontContentPublicationItems.publicationId,
                activeRelease.contentPublicationId,
              ),
              eq(storefrontContentPublicationItems.itemType, "template"),
              eq(storefrontContentPublicationItems.contentId, data.templateId),
              eq(
                storefrontContentPublicationItems.revisionId,
                data.expectedDraftRevisionId,
              ),
              isNull(storefrontContentPublicationItems.deletedAt),
            ),
          )
          .limit(1)
      : [];
    const templateUnchanged =
      template.draftRevisionId === template.publishedRevisionId &&
      !pendingShell &&
      Boolean(liveServesDraft);
    const sourceUnchanged =
      template.publishedSourceRevisionId === sourceRevisionId;
    // Whether the Worker actually received this build, not just whether D1
    // says it should have. A publish writes D1 and then deploys; when the
    // deploy failed, everything above still matches on the retry and the
    // publish would report "already published" without ever deploying again,
    // leaving the active pointer naming a build the Worker never got. There is
    // then no way back short of editing the content to force a difference.
    const staticSite = requiresStaticAstroVerification(build);
    const sealedId = build.contentPublicationId;
    const registered = readRegisteredStaticPages(
      build.manifestJson as Parameters<typeof readRegisteredStaticPages>[0],
    );
    const nativePages =
      isNativeWranglerContractArtifact({
        compilerId: build.compilerId ?? "",
      }) &&
      registered.ok &&
      registered.pages.length > 0;
    if (nativePages && (!sealedId || build.contentDependency !== "dependent")) {
      throw new Error(
        "STATIC_PAGES_CONTENT_MISMATCH: Native HTML requires sealed content.",
      );
    }
    if (staticSite) {
      if (
        !data.staticPublish?.owner ||
        !sealedId ||
        template.framework !== "astro" ||
        build.framework !== "astro"
      ) {
        throw new Error(
          "PUBLISH_BUILD_MISMATCH: Missing static publication or deployment lease.",
        );
      }
      // Verify before either the unchanged shortcut or the pointer write.
      await data.staticPublish.verify({
        build: {
          ...build,
          id: themeBuildId,
          storefrontId: data.storefrontId,
          themeId: data.themeId,
        },
        release: {
          storefrontId: data.storefrontId,
          themeId: data.themeId,
          sourceRevisionId,
          themeBuildId,
          contentPublicationId: sealedId,
        },
      });
    }
    const alreadyLive = isPublishAlreadyLive({
      verifiedStaticActivation: staticSite
        ? activeRelease?.contentPublicationId === sealedId &&
          (activeRelease?.metadata as Record<string, unknown> | null)
            ?.activatedReleaseBuildId === themeBuildId
          ? themeBuildId
          : null
        : undefined,
      templateUnchanged,
      sourceUnchanged,
      activeReleaseSourceRevisionId: activeRelease?.sourceRevisionId,
      activeReleaseThemeBuildId: activeRelease?.themeBuildId,
      deployedThemeBuildId: readDeployedThemeBuildId(
        activeRelease?.metadata as Record<string, unknown> | null,
      ),
      deployedPolicyVersion: readDeployedThemeWorkerPolicyVersion(
        activeRelease?.metadata as Record<string, unknown> | null,
      ),
      sourceRevisionId,
      themeBuildId,
      deploymentPolicyRequired: data.deploymentPolicyRequired,
    });
    const resolvePublication = () =>
      storefrontContentPublicationDal.resolveForTheme({
        storefrontId: data.storefrontId,
        themeId: data.themeId,
        templateId: data.templateId,
        templateRevisionId: data.expectedDraftRevisionId,
        alsoPublish: pendingShell
          ? [
              {
                templateId: pendingShell.id,
                revisionId: pendingShell.revisionId,
              },
            ]
          : undefined,
        createdBy: data.createdBy,
      });
    // Nor is it already live while the live release seals other content
    // than this publish would: a Page published from the Dashboard (or any
    // other carried revision) goes live only with the next Theme publish,
    // and answering "already published" here would leave it out for as long
    // as this page, the layout and the build stay as they are.
    let carriedPublication: Awaited<
      ReturnType<typeof resolvePublication>
    > | null = null;
    let carriesNewContent = false;
    if (alreadyLive && activeRelease?.contentPublicationId) {
      carriedPublication = await resolvePublication();
      const liveItems = await db
        .select({
          itemType: storefrontContentPublicationItems.itemType,
          contentId: storefrontContentPublicationItems.contentId,
          revisionId: storefrontContentPublicationItems.revisionId,
        })
        .from(storefrontContentPublicationItems)
        .where(
          and(
            eq(
              storefrontContentPublicationItems.publicationId,
              activeRelease.contentPublicationId,
            ),
            isNull(storefrontContentPublicationItems.deletedAt),
          ),
        );
      const live = new Map(
        liveItems.map((item) => [
          `${item.itemType}:${item.contentId}`,
          item.revisionId,
        ]),
      );
      carriesNewContent =
        live.size !== carriedPublication.items.length ||
        carriedPublication.items.some(
          (item) =>
            live.get(`${item.itemType}:${item.contentId}`) !== item.revisionId,
        );
    }
    // Nor while the live release seals other staff prefixes than this publish
    // would. They are read from the release at request time, so a release
    // sealed before its source declared any (or before a declaration changed
    // or went away) keeps the wrong guard until a new release is sealed; the
    // revision, build and content can all be the live ones.
    const liveStaffPaths = (
      activeRelease?.metadata as Record<string, unknown> | null | undefined
    )?.staffPaths;
    const staffPathsUnchanged =
      JSON.stringify(Array.isArray(liveStaffPaths) ? liveStaffPaths : []) ===
      JSON.stringify(staffPaths);
    const unchanged = alreadyLive && !carriesNewContent && staffPathsUnchanged;
    const releaseId = unchanged
      ? (activeRelease?.id ?? null)
      : crypto.randomUUID();
    const contentPublication = unchanged
      ? null
      : (carriedPublication ?? (await resolvePublication()));

    // Check the exact set being sealed, not just the selected page and pending
    // layout. Published sibling templates and Page revisions also travel with
    // this release and must not smuggle an unimplemented mode into it.
    if (contentPublication) {
      const publicationDocuments =
        await storefrontContentPublicationDal.readDocumentsForDraft({
          themeId: data.themeId,
          publication: contentPublication,
        });
      // Documents only: a collection item has no render policy, and
      // `readDocumentsForDraft` leaves it out.
      for (const { document: publicationDocument } of publicationDocuments) {
        assertRenderingModeReady(publicationDocument);
      }
      // The collection entries this release would publish, projected by the
      // declaration of the source revision being published: the same
      // function and the same revision the build's own seal was projected
      // with (design B2), so the comparison below is like for like. Over the
      // limits, the publish fails here, before anything is written.
      const collectionsDeclarationSource =
        sealedFiles.find((file) => file.path === COLLECTIONS_DECLARATION_PATH)
          ?.content ?? null;
      const publicationCollections = projectCollectionEntries(
        await storefrontContentPublicationDal.readCollectionEntriesForDraft({
          publication: contentPublication,
        }),
        parseCollectionsDeclaration(collectionsDeclarationSource),
      );
      assertCollectionPublishLimits(publicationCollections);
      // A build sealed with content must be published with that content,
      // unless the build proved its artifact holds none of it: then the
      // release's own content is what runtime reads, and any content may go
      // with it. Unknown is held to the seal like dependent. A build sealed
      // with nothing was never given any content to hold.
      if (
        build.contentPublicationId &&
        build.contentDependency !== "independent"
      ) {
        const boundContent =
          await storefrontThemeBuildDal.readBuildContentSnapshot({
            storefrontId: data.storefrontId,
            themeId: data.themeId,
            contentPublicationId: build.contentPublicationId,
            collectionsDeclarationSource,
          });
        // Collection entries count as the documents do: an item added,
        // deleted, unpublished, renamed or edited since the build was sealed
        // is other content than the build holds.
        if (
          !boundContent ||
          serializeThemeBuildContentDocuments(boundContent.documents) !==
            serializeThemeBuildContentDocuments(publicationDocuments) ||
          serializeThemeBuildCollections(boundContent.collections) !==
            serializeThemeBuildCollections(publicationCollections)
        ) {
          throw new Error(
            "PUBLISH_BUILD_CONTENT_MISMATCH: Build is bound to a different content snapshot. Rebuild for the selected content before publishing.",
          );
        }
      }

      // A native Start build is admitted to production (its SDK resolution
      // proof, only registered prerendered HTML) here, before the batch below writes anything,
      // so a refused build never becomes the active release, not even until
      // a failed deployment is rolled back. After the content check, so a
      // stale build is still told it is stale. The same check runs where the
      // production deployment is planned, which also covers rollback: a
      // historical native build without a proof is refused by both with the
      // same code, whether or not its Worker is already deployed (render
      // plan v2 step 1).
      if (
        isNativeWranglerContractArtifact({
          compilerId: build.compilerId ?? "",
        })
      ) {
        const refused = nativeProductionAdmission(
          build.manifestJson as Parameters<typeof nativeProductionAdmission>[0],
        );
        if (refused) throw new Error(refused.message);
      }

      // What every production deployment refuses of the build's Worker
      // config (global_fetch_private_origin beside the platform's
      // global_fetch_strictly_public), checked here, before the batch, for
      // the same reason as the native admission above: the release a
      // publish activates must be one the deployment will accept.
      //
      // Skipped for the live build already recorded as deployed under the
      // current policy: it passed this check when it was deployed, and a
      // content-only publish of it must not fail on an R2 read it does not
      // need.
      if (
        !staticSite &&
        !(
          activeRelease?.themeBuildId === themeBuildId &&
          isDeployedUnderCurrentPolicy(
            activeRelease?.metadata as Record<string, unknown> | null,
            themeBuildId,
          )
        )
      ) {
        await data.verifyProductionBuild({
          themeBuildId,
          artifactPrefix: build.artifactPrefix,
          ...(build.compilerId === "tanstack-start-native"
            ? {
                storefrontId: data.storefrontId,
                themeId: data.themeId,
                sourceRevisionId,
                compilerId: build.compilerId,
                status: build.status,
                contentPublicationId: build.contentPublicationId,
                contentDependency: build.contentDependency,
                manifestJson: build.manifestJson,
              }
            : {}),
        });
      }

      // M3 Hide: every item being sealed that carries a hidden section is
      // judged, so none reaches a release unjudged. A CMS Page item, and
      // every item of a Theme that is not Start (Astro is M3b), are refused
      // without reading source (`partitionPublishHiddenItems`); a Start
      // template is judged against this build's own source revision and the
      // guard the build carries. Thrown before the batch below, so a refusal
      // writes nothing and the active release stays as it was.
      //
      // The guarantee is for newly sealed releases only. Rollback
      // (`activateRelease`), the release reconciler and a failed publish's
      // restore re-activate an exact earlier release, artifact and
      // publication included, and are deliberately not judged here:
      // blocking them would make incident recovery worse. A release sealed
      // before this check therefore keeps whatever it sealed.
      //
      // A deleted CMS Page is not sealed at all (`resolveForTheme`); its
      // URL falls back to the generic Page template, whose own hidden
      // sections are judged here like any template's.
      const hiddenItems = publicationDocuments.filter(({ document: sealed }) =>
        sealed.sections.some((section) => section.enabled === false),
      );
      if (hiddenItems.length > 0) {
        // A Page's title for the refusal; a deleted Page's retained revision
        // still travels, so its row is read whatever its state. D1 caps
        // bound parameters per statement.
        const hiddenPageIds = hiddenItems
          .filter(({ item }) => item.itemType === "page")
          .map(({ item }) => item.contentId);
        const pageRows = new Map<string, { title: string; handle: string }>();
        for (let start = 0; start < hiddenPageIds.length; start += 50) {
          for (const row of await db
            .select({
              id: storefrontPages.id,
              title: storefrontPages.title,
              handle: storefrontPages.handle,
            })
            .from(storefrontPages)
            .where(
              and(
                eq(storefrontPages.storefrontId, data.storefrontId),
                inArray(
                  storefrontPages.id,
                  hiddenPageIds.slice(start, start + 50),
                ),
              ),
            )) {
            pageRows.set(row.id, row);
          }
        }
        const labelled = hiddenItems.map(({ item, document: sealed }) => {
          if (item.itemType !== "template") {
            const page = pageRows.get(item.contentId);
            const handle = item.metadata?.handle ?? page?.handle ?? null;
            const title = page?.title ?? handle ?? item.contentId;
            return {
              itemType: "page" as const,
              contentId: item.contentId,
              label: `the Page "${title}"${handle ? ` (/pages/${handle})` : ""}`,
              templateType: "page",
              templateRoutePath: null,
              document: sealed,
            };
          }
          // Judged on the binding the publication item captured, which is
          // what this release seals and what runtime looks the document up
          // by: the template row can be renamed in Code mode while the
          // publish runs, and the CAS below does not cover its route path.
          // An item with no captured binding is refused, never judged on
          // the row.
          const templateType = item.metadata?.templateType;
          if (templateType === undefined) {
            throw new Error(
              `${PUBLISH_HIDDEN_SECTION_UNSUPPORTED}: Morph cannot confirm which page a hidden section belongs to, so it will not publish it. Publish again; if this keeps happening, contact support. The live site is unchanged.`,
            );
          }
          const routePath = item.metadata?.routePath ?? null;
          return {
            itemType: "template" as const,
            contentId: item.contentId,
            label:
              templateType === "layout"
                ? "the layout"
                : `the ${routePath ?? templateType} page`,
            templateType,
            templateRoutePath: routePath,
            document: sealed,
          };
        });
        const { refused, sourceChecked } = partitionPublishHiddenItems({
          framework: template.framework,
          items: labelled,
        });
        let judged: ReturnType<typeof findPublishHiddenSectionProblems> = {
          unsupported: [],
          rebuild: [],
        };
        if (sourceChecked.length > 0 && template.framework === "astro") {
          // D3 (M3b): judged on this build's source revision with the plan
          // the build guarded its pages by, and the guard it records, read
          // with the parser of the toolchain the build records.
          judged = await findAstroPublishHiddenSectionProblems({
            files: await data.readSourceRevisionFiles(sourceRevisionId),
            buildGuardVersion: buildAstroHideGuardVersion(
              build.compilerVersion,
            ),
            documents: sourceChecked,
            binding: astroParserForToolchainId(env, build.toolchainId),
            // The page each template holds content for, as the write
            // decides it (`resolveAstroSectionWrite`); the layout has none.
            pagePathFor: ({ templateType, templateRoutePath }) =>
              templateRoutePath
                ? routeTemplatePathForRequest(templateRoutePath)
                : templateType === "index"
                  ? "/"
                  : null,
          });
        } else if (sourceChecked.length > 0) {
          const revisionFiles =
            await data.readSourceRevisionFiles(sourceRevisionId);
          const textFiles = revisionFiles.filter(
            (file): file is { path: string; content: string } =>
              typeof file.content === "string",
          );
          judged = findPublishHiddenSectionProblems({
            files: revisionFiles,
            buildGuardVersion: buildHideGuardVersion(build.compilerVersion),
            documents: sourceChecked,
            // Every route that serves the template, as the write judged it;
            // a template no route serves is refused (see the check).
            resolveCallSites: ({
              templateType,
              templateRoutePath,
              sectionId,
            }) =>
              templateHideCallSites({
                framework: template.framework,
                templateType,
                templateRoutePath,
                sectionId,
                files: textFiles,
              }),
          });
        }
        assertPublishHiddenSections({
          unsupported: [...refused, ...judged.unsupported],
          rebuild: judged.rebuild,
        });
      }
    }

    // The route path each template of this release is sealed under, as
    // `resolveForTheme` read it from the rows. A Code rename moves a route's
    // Document without a new draft or release generation, so these paths
    // are checked here and held in the batch below (`sealedRoutePathsGuard`).
    const sealedTemplatePaths = (contentPublication?.items ?? [])
      .filter((item) => item.itemType === "template")
      .map((item) => ({
        id: item.contentId,
        routePath:
          typeof item.metadata?.routePath === "string"
            ? item.metadata.routePath
            : null,
      }));
    if (contentPublication) {
      // The target is sealed under the path the page check above judged,
      // and no other: a move away and back around the read that sealed it
      // would pass the batch's own comparison with the row.
      const sealedTarget = sealedTemplatePaths.find(
        (sealed) => sealed.id === data.templateId,
      );
      if (
        !sealedTarget ||
        sealedTarget.routePath !== (template.routePath ?? null)
      ) {
        throw new Error(
          "CONFLICT_PUBLISH_GUARD_FAILED: This page's route changed while it was being published. Review the latest state and publish again.",
        );
      }
      // A Document carried from the live release, moved in Code after the
      // build being published was made: the build still serves the old
      // path, and sealing the content under the new one would take it off
      // that page. Refused until a build of the moved source exists. A page
      // deleted in Code is not this: its Document stays sealed where it
      // was, and other pages publish as before.
      const movedCandidates: Array<{ id: string; routePath: string }> = [];
      for (const sealed of sealedTemplatePaths) {
        if (sealed.id === data.templateId || sealed.routePath === null) {
          continue;
        }
        const page = await pageInSealedSource(sealed.routePath);
        if (!page.ok && page.judged) {
          movedCandidates.push({ id: sealed.id, routePath: sealed.routePath });
        }
      }
      if (movedCandidates.length > 0 && activeRelease?.contentPublicationId) {
        const pinned = new Map(
          (
            await db
              .select({
                contentId: storefrontContentPublicationItems.contentId,
                metadata: storefrontContentPublicationItems.metadata,
              })
              .from(storefrontContentPublicationItems)
              .where(
                and(
                  eq(
                    storefrontContentPublicationItems.publicationId,
                    activeRelease.contentPublicationId,
                  ),
                  eq(storefrontContentPublicationItems.itemType, "template"),
                  isNull(storefrontContentPublicationItems.deletedAt),
                ),
              )
          ).map((item) => [
            item.contentId,
            typeof item.metadata?.routePath === "string"
              ? item.metadata.routePath
              : null,
          ]),
        );
        for (const moved of movedCandidates) {
          const livePath = pinned.get(moved.id);
          if (!livePath || livePath === moved.routePath) continue;
          const livePage = await pageInSealedSource(livePath);
          if (livePage.ok && livePage.judged) {
            throw new Error(
              `PUBLISH_ROUTE_MOVED: ${livePath} was moved to ${moved.routePath} after this build was made, so publishing now would take ${livePath}'s content off the live site. Build the Theme again, then publish. The live site is unchanged.`,
            );
          }
        }
      }
    }
    /**
     * Every template this release seals still holds the route path it is
     * sealed under (null for a shared template), in the same batch as the
     * writes: a carried sibling renamed in Code after its path was read
     * refuses the publish. One JSON parameter, so the number of templates
     * never meets D1's bound-parameter limit.
     */
    const sealedRoutePathsGuard =
      sealedTemplatePaths.length > 0
        ? env.DATABASE.prepare(
            `SELECT CASE WHEN NOT EXISTS (
               SELECT 1
               FROM json_each(?1) AS sealed
               LEFT JOIN storefront_theme_templates t
                 ON t.id = json_extract(sealed.value, '$.id')
                AND t.theme_id = ?2
                AND t.deleted_at IS NULL
               WHERE t.id IS NULL
                  OR t.route_path IS NOT json_extract(sealed.value, '$.routePath')
             ) THEN 1 ELSE json('') END AS ok`,
          ).bind(JSON.stringify(sealedTemplatePaths), data.themeId)
        : null;

    // What must hold for this publish, asked alone before anything outside D1
    // is touched, and again in the batch that writes.
    const guards = [
      env.DATABASE.prepare(
        `
        SELECT CASE WHEN EXISTS (
          SELECT 1
          FROM storefront_theme_templates t
          INNER JOIN storefront_themes th ON th.id = t.theme_id
          INNER JOIN storefronts s ON s.id = th.storefront_id
          WHERE s.id = ?1
            AND th.id = ?2
            AND t.id = ?3
            AND t.draft_revision_id = ?4
            AND t.draft_generation = ?5
            AND th.release_generation = ?6
            AND t.route_path IS ?8
            AND s.deleted_at IS NULL
            AND th.deleted_at IS NULL
            AND t.deleted_at IS NULL
        ) AND EXISTS (
          SELECT 1
          FROM storefront_theme_revisions r
          WHERE r.id = ?7
            AND r.theme_id = ?2
            AND r.storefront_id = ?1
            AND r.deleted_at IS NULL
        ) THEN 1 ELSE json('') END AS ok
      `,
      ).bind(
        data.storefrontId,
        data.themeId,
        data.templateId,
        data.expectedDraftRevisionId,
        data.expectedDraftGeneration,
        data.expectedReleaseGeneration,
        sourceRevisionId,
        // The page the route check above judged: a Code rename moves a
        // route's document without a new draft generation, and must not
        // let it be sealed under a path the check did not see.
        template.routePath ?? null,
      ),
    ];

    // The pending layout is sealed from the copy read above, while the checks
    // before this batch (the hide check among them) reread its revision. An
    // unpublished draft is edited in place, so another editor could change
    // it between those reads, and this batch would then write back a
    // document nothing checked. The same precondition `sealForThemeBuild`
    // puts on the layout: still that draft, at the generation read.
    if (pendingShell) {
      guards.push(
        env.DATABASE.prepare(
          `SELECT CASE WHEN EXISTS (
            SELECT 1 FROM storefront_theme_templates
            WHERE id = ?1 AND theme_id = ?2 AND draft_revision_id = ?3
              AND draft_generation = ?4 AND deleted_at IS NULL
          ) THEN 1 ELSE json('') END AS ok`,
        ).bind(
          pendingShell.id,
          data.themeId,
          pendingShell.revisionId,
          pendingShell.draftGeneration,
        ),
      );
    }

    if (sealedRoutePathsGuard) guards.push(sealedRoutePathsGuard);

    const statements: typeof guards = [];

    if (staticSite) {
      // The build's sealed publication was compared with every target
      // document above. Keep that exact id for activation and rollback.
      guards.unshift(
        env.DATABASE.prepare(
          `
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM storefronts s
          JOIN storefront_theme_builds b ON b.storefront_id = s.id
          JOIN storefront_content_publications p ON p.id = b.content_publication_id
          WHERE s.id = ?1 AND s.active_release_id IS ?2 AND s.deployment_lease_owner = ?3
            AND b.id = ?4 AND b.source_revision_id = ?5 AND b.theme_id = ?6
            AND b.content_dependency = 'dependent' AND b.content_publication_id = ?7
            AND b.status = 'succeeded' AND b.deleted_at IS NULL
            AND p.storefront_id = s.id AND p.deleted_at IS NULL
            AND b.compiler_id = 'astro-native'
            AND json_extract(b.manifest_json, '$.runtime.kind') = 'static'
        ) THEN 1 ELSE json('') END AS ok
      `,
        ).bind(
          data.storefrontId,
          template.activeReleaseId ?? null,
          data.staticPublish!.owner,
          themeBuildId,
          sourceRevisionId,
          data.themeId,
          sealedId,
        ),
      );
    } else if (nativePages) {
      // The Worker still needs deployment. Bind only the publication to
      // the build, without recording an Astro static activation.
      guards.unshift(
        env.DATABASE.prepare(
          `
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM storefront_theme_builds b
            JOIN storefront_content_publications p
              ON p.id = b.content_publication_id AND p.storefront_id = b.storefront_id
            WHERE b.storefront_id = ?1 AND b.theme_id = ?2 AND b.id = ?3
              AND b.source_revision_id = ?4 AND b.content_publication_id = ?5
              AND b.status = 'succeeded' AND b.content_dependency = 'dependent'
              AND b.compiler_id = ?6 AND b.deleted_at IS NULL AND p.deleted_at IS NULL
          ) THEN 1 ELSE json('') END AS ok
          `,
        ).bind(
          data.storefrontId,
          data.themeId,
          themeBuildId,
          sourceRevisionId,
          sealedId,
          build.compilerId,
        ),
      );
    } else if (contentPublication) {
      statements.push(
        ...storefrontContentPublicationDal.insertStatements(contentPublication),
      );
    }

    if (template.draftRevisionId !== template.publishedRevisionId) {
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_theme_templates
          SET document = ?1, published_revision_id = ?2, draft_generation = draft_generation + 1, updated_at = ?3
          WHERE id = ?4
            AND theme_id = ?5
            AND draft_revision_id = ?2
            AND deleted_at IS NULL
        `,
        ).bind(
          JSON.stringify(document),
          data.expectedDraftRevisionId,
          now,
          data.templateId,
          data.themeId,
        ),
      );
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_theme_template_revisions
          SET published_at = ?1, document = ?2
          WHERE id = ?3 AND template_id = ?4
        `,
          // The revision is written, not just stamped. A release pins the
          // publication, the publication pins this revision, and the runtime
          // serves what this row holds — so repairing only the template's copy
          // would leave the published content exactly as it was.
        ).bind(
          now,
          JSON.stringify(document),
          data.expectedDraftRevisionId,
          data.templateId,
        ),
      );
    }

    if (pendingShell) {
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_theme_templates
          SET document = ?1, published_revision_id = ?2, draft_generation = draft_generation + 1, updated_at = ?3
          WHERE id = ?4
            AND theme_id = ?5
            AND draft_revision_id = ?2
            AND deleted_at IS NULL
        `,
        ).bind(
          JSON.stringify(pendingShell.document),
          pendingShell.revisionId,
          now,
          pendingShell.id,
          data.themeId,
        ),
      );
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_theme_template_revisions
          SET published_at = ?1, document = ?2
          WHERE id = ?3 AND template_id = ?4
        `,
        ).bind(
          now,
          JSON.stringify(pendingShell.document),
          pendingShell.revisionId,
          pendingShell.id,
        ),
      );
    }

    if (!unchanged) {
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefront_themes
          SET published_source_revision_id = ?1, release_generation = release_generation + 1, updated_at = ?2
          WHERE id = ?3 AND storefront_id = ?4 AND deleted_at IS NULL
        `,
        ).bind(sourceRevisionId, now, data.themeId, data.storefrontId),
      );
    }

    if (!unchanged) {
      statements.push(
        env.DATABASE.prepare(
          `
          INSERT INTO storefront_releases (
            id, storefront_id, theme_id, source_revision_id, theme_build_id,
            content_publication_id, status, metadata, created_by, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'available', ?7, ?8, ?9, ?9)
        `,
        ).bind(
          releaseId,
          data.storefrontId,
          data.themeId,
          sourceRevisionId,
          themeBuildId,
          staticSite || nativePages
            ? sealedId
            : (contentPublication?.id ?? null),
          // Stored as the release's metadata so the history can show what a
          // person wrote instead of only an id fragment and a timestamp.
          staticSite
            ? JSON.stringify({
                ...releaseMetadata,
                activatedReleaseBuildId: themeBuildId,
              })
            : releaseMetadata
              ? JSON.stringify(releaseMetadata)
              : null,
          data.createdBy ?? null,
          now,
        ),
      );
      statements.push(
        env.DATABASE.prepare(
          `
          UPDATE storefronts
          SET active_release_id = ?1, updated_at = ?2
          WHERE id = ?3 AND deleted_at IS NULL
        `,
        ).bind(releaseId, now, data.storefrontId),
      );
      if (mappedRouteStateAfterPublish) {
        statements.push(
          env.DATABASE.prepare(
            `
            UPDATE storefront_domains
            SET route_state = ?1
            WHERE storefront_id = ?2
              AND deleted_at IS NULL
              AND route_path IS NOT NULL
              AND status != 'failed'
              AND (route_state IS NULL OR route_state != ?1)
          `,
          ).bind(mappedRouteStateAfterPublish, data.storefrontId),
        );
      }
    }

    const runBatch = async (batch: typeof guards) => {
      try {
        await env.DATABASE.batch(batch);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          message.includes("malformed JSON") ||
          message.includes("constraint")
        ) {
          const latestContext = await this.findEditorContext(
            data.storefrontId,
            data.themeId,
          );
          const latestTemplate = latestContext?.templates.find(
            (t) => t.id === data.templateId,
          );
          if (
            latestContext &&
            (latestContext.theme.releaseGeneration ?? 1) !==
              data.expectedReleaseGeneration
          ) {
            throw new Error(
              "RELEASE_GENERATION_CONFLICT: Another release was published. Refresh the latest release before publishing again.",
            );
          }
          if (
            latestTemplate &&
            latestTemplate.draftGeneration !== data.expectedDraftGeneration
          ) {
            throw new Error(
              `${TEMPLATE_DRAFT_CONFLICT}: Template draft was modified concurrently.`,
            );
          }
          const latestShell = pendingShell
            ? latestContext?.templates.find((t) => t.id === pendingShell.id)
            : undefined;
          if (
            pendingShell &&
            (!latestShell ||
              latestShell.draftRevisionId !== pendingShell.revisionId ||
              latestShell.draftGeneration !== pendingShell.draftGeneration)
          ) {
            throw new Error(
              `${PUBLISH_SCOPE_CHANGED}: The shared layout changed while this publish was running.`,
            );
          }
          throw new Error(
            "CONFLICT_PUBLISH_GUARD_FAILED: Template, Source revision, or Release generation mismatch or concurrently modified.",
          );
        }
        throw error;
      }
    };

    const previousDeployed = {
      themeBuildId: readDeployedThemeBuildId(activeRelease?.metadata ?? null),
      policyVersion: readDeployedThemeWorkerPolicyVersion(
        activeRelease?.metadata ?? null,
      ),
      siteSecretVersions: readDeployedSiteSecretVersions(
        activeRelease?.metadata ?? null,
      ),
    };
    if (data.stage && releaseId && !unchanged && !staticSite) {
      await runBatch(guards);
      await data.stage({
        releaseId,
        themeBuildId,
        sourceRevisionId,
        contentPublicationId: nativePages
          ? (sealedId ?? null)
          : (contentPublication?.id ?? null),
        previousDeployed,
      });
    }
    await data.beforeSwitch();
    await runBatch([...guards, ...statements]);

    return {
      revisionId: data.expectedDraftRevisionId,
      previousActiveReleaseId: template.activeReleaseId,
      previousPublishedRevisionId: template.publishedRevisionId,
      previousPublishedSourceRevisionId: template.publishedSourceRevisionId,
      /**
       * The pending layout this publish also recorded as published, and the
       * revision its row named before, so a failed deploy can put it back.
       */
      previousShell: shell
        ? {
            templateId: shell.id,
            publishedRevisionId: shell.publishedRevisionId,
          }
        : null,
      sourceRevisionId,
      // The page's row moves on only when its draft was written above; a
      // publish that seals only the shell, or republishes the same draft,
      // leaves the page at its generation.
      draftGeneration:
        template.draftRevisionId !== template.publishedRevisionId
          ? (template.draftGeneration ?? 1) + 1
          : (template.draftGeneration ?? 1),
      releaseGeneration: unchanged
        ? (template.releaseGeneration ?? 1)
        : (template.releaseGeneration ?? 1) + 1,
      templateUnchanged,
      sourceUnchanged,
      unchanged,
      // Surfaced so the caller can deploy the Theme Worker for the release it
      // just activated. Publishing writes D1 atomically, but the deployed
      // script is separate state that has to be reconciled afterwards.
      releaseId,
      themeBuildId,
      /** `true` when this publish created and activated a new release. */
      releaseCreated: !unchanged,
      ...(staticSite ? { staticSite: true } : {}),
      /**
       * Build the Theme Worker was last recorded as actually running, read from
       * the release that was active before this publish. Lets the caller skip a
       * redeploy when only content changed, without trusting activation alone
       * as evidence that a deployment landed.
       */
      previousDeployedThemeBuildId: previousDeployed.themeBuildId,
      /**
       * The deployment policy that build went out under; a skip needs the
       * current one (THEME_WORKER_DEPLOYMENT_POLICY_VERSION).
       */
      previousDeployedPolicyVersion: previousDeployed.policyVersion,
      /**
       * The site secret versions that Worker was deployed with; a skip also
       * needs them to match the vault (`siteSecretsAllowSkip`), and a skip
       * carries them forward.
       */
      previousDeployedSiteSecretVersions: previousDeployed.siteSecretVersions,
    };
  },
  /**
   * Compensates only this failed activation; never rewinds draft/OCC
   * generations.
   *
   * Everything the publish recorded as published goes back: the page's row
   * and the layout's, which travelled with it. Left at the failed revision,
   * the layout's edit read as published and no page offered to publish it
   * again. The release is invalidated: its artifact never reached the Worker
   * and its content never went live, so release history must not offer it as
   * one to roll back to.
   */
  async restoreFailedPublish(data: {
    storefrontId: string;
    themeId: string;
    templateId: string;
    releaseId: string;
    releaseGeneration: number;
    previousActiveReleaseId: string | null;
    previousPublishedRevisionId: string | null;
    previousPublishedSourceRevisionId: string | null;
    previousShell?: {
      templateId: string;
      publishedRevisionId: string | null;
    } | null;
  }): Promise<void> {
    const now = new Date().toISOString();
    const shellRestore = data.previousShell
      ? [
          env.DATABASE.prepare(
            `UPDATE storefront_theme_templates SET published_revision_id = ?1, updated_at = ?2 WHERE id = ?3 AND theme_id = ?4`,
          ).bind(
            data.previousShell.publishedRevisionId,
            now,
            data.previousShell.templateId,
            data.themeId,
          ),
        ]
      : [];
    await env.DATABASE.batch([
      env.DATABASE.prepare(
        `
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM storefronts s JOIN storefront_themes th ON th.storefront_id = s.id
          JOIN storefront_theme_templates t ON t.theme_id = th.id
          WHERE s.id = ?1 AND th.id = ?2 AND t.id = ?3
            AND s.active_release_id = ?4 AND th.release_generation = ?5
            AND s.deleted_at IS NULL AND th.deleted_at IS NULL AND t.deleted_at IS NULL
        ) THEN 1 ELSE json('') END AS ok
      `,
      ).bind(
        data.storefrontId,
        data.themeId,
        data.templateId,
        data.releaseId,
        data.releaseGeneration,
      ),
      env.DATABASE.prepare(
        `UPDATE storefronts SET active_release_id = ?1, updated_at = ?2 WHERE id = ?3`,
      ).bind(data.previousActiveReleaseId, now, data.storefrontId),
      env.DATABASE.prepare(
        `UPDATE storefront_themes SET published_source_revision_id = ?1, updated_at = ?2 WHERE id = ?3`,
      ).bind(data.previousPublishedSourceRevisionId, now, data.themeId),
      env.DATABASE.prepare(
        `UPDATE storefront_theme_templates SET published_revision_id = ?1, updated_at = ?2 WHERE id = ?3`,
      ).bind(data.previousPublishedRevisionId, now, data.templateId),
      ...shellRestore,
      env.DATABASE.prepare(
        `UPDATE storefront_releases SET status = 'invalidated', updated_at = ?1 WHERE id = ?2 AND storefront_id = ?3`,
      ).bind(now, data.releaseId, data.storefrontId),
    ]);
  },
};
