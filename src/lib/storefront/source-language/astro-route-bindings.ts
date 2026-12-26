/**
 * Core's reading of one Astro page for Design (M2 plan v2 §2.1 steps 2–5,
 * §5.1, §6): the parser's `template` answer for the page and every `.astro`
 * module it reaches, their projections, the Astro-profile B1 analysis, and
 * the instance identities Core confirms on that same snapshot.
 *
 * One reading for both users, so they cannot disagree:
 * - the read-only binding view (`storefrontThemeDal.readRouteBindings`,
 *   C3), which only shows what Core confirmed;
 * - the Astro section write (PR-E), which repeats the whole reading on the
 *   snapshot it writes against and trusts nothing the view returned.
 *
 * Fail closed. Every refusal carries the plan's class and reason code:
 * - `temporarily-unconfirmable` (A): the parser could not be asked or did
 *   not answer in the contract, or the source moved while it was read. The
 *   source is not at fault; retry or reload.
 * - `capability-limit` (B): legal source this version cannot handle (size,
 *   a fragment Babel cannot read, a dynamic route). Code stays available.
 * - `author-syntax` (C): the compiler reported diagnostics.
 * - `controlled-by-code` (D): the analysis read the page and found its
 *   content is decided by code (its diagnostics), the B1 meaning.
 * Nothing here falls back to the stored Document, a name or an ordinal.
 */
import type { AstroParseTemplate } from "@morph/astro-parser-worker/contract";

import {
  normalizeThemeSourcePath,
  resolveThemeSourceImport,
} from "../ast/theme-content-binding";
import {
  analyzeB1AstroRoute,
  hasAstroServerDefer,
  type B1AstroRoute,
  type B1RouteAnalysis,
  type B1SourceFile,
} from "../ast/theme-content-provenance";
import { astroListPositionFields } from "../ast/object-position-binding";
import {
  analyzeAstroSourceDefaults,
  astroModuleReader,
  type AstroModuleReader,
} from "../editor/astro-source-default";
import { sourceSectionIdentity } from "../compiler/theme-route-sections";
import {
  resolveThemeContentCapabilitiesFromFiles,
  type ThemeContentCapabilityResolution,
} from "../theme-content-capability-resolver";
import type { ThemeContentCapabilities } from "../theme-content-capabilities";
import { ASTRO_BOUNDARY_RULE_VERSION } from "../theme-framework/astro-preview-locate";
import {
  astroBindingViewIdentities,
  astroSourceDigest,
  type AstroRouteIdentityInput,
} from "./astro-instance-identity";
import {
  parseAstroTemplate,
  type AstroParserBinding,
  type AstroParserFailureClass,
} from "./astro-parser-client";
import {
  projectAstroTemplate,
  type AstroProjection,
} from "./astro-source-language";

/** The four failure classes of plan v2 §6.2. */
export type AstroBindingFailureClass =
  AstroParserFailureClass | "controlled-by-code";

export type AstroBindingRefusal = Readonly<{
  ok: false;
  class: AstroBindingFailureClass;
  /** The plan's reason code (§6.2), e.g. `parser-busy`, `dynamic-route`. */
  reason: string;
  detail: string;
}>;

export const astroBindingRefusal = (
  klass: AstroBindingFailureClass,
  reason: string,
  detail: string,
): AstroBindingRefusal => ({ ok: false, class: klass, reason, detail });

export type AstroRouteReading = Readonly<{
  ok: true;
  route: B1AstroRoute;
  /** What the identity checks take: the route's own parse, projection and analysis. */
  identityInput: AstroRouteIdentityInput;
  /**
   * The projection of every `.astro` module the page reaches, by path: what
   * the analysis read. The binding view proves a component's own bindings
   * on it (D2 row 27, `astroListPositionFields`).
   */
  projections?: ReadonlyMap<string, AstroProjection>;
  /**
   * This reading's own parser, answering from `projections` first: for the
   * `.astro` modules the page does not reach but the source-default rule
   * must read (another page that renders the same component, D2 row 31).
   */
  project?: AstroModuleReader;
}>;

/** Specifiers of `import … from "x"`, `export … from "x"`, `import "x"`. */
const STATIC_SPECIFIER = /\b(?:from|import)\s*["']([^"'\n]+)["']/g;

/**
 * Every `.astro` module the page may reach, the page first. A textual scan
 * that over-approximates (every file it reaches is followed, whatever its
 * language), so a reachable `.astro` module is parsed here; one the scan
 * misses has no projection, and the analysis then taints every root rather
 * than reading it any other way.
 */
export function reachableAstroModules(
  routeFile: string,
  contentByPath: ReadonlyMap<string, string>,
): string[] {
  const filePaths = new Set(contentByPath.keys());
  const seen = new Set<string>([routeFile]);
  const queue = [routeFile];
  while (queue.length > 0) {
    const path = queue.shift()!;
    const text = contentByPath.get(path);
    if (text === undefined) continue;
    for (const match of text.matchAll(STATIC_SPECIFIER)) {
      const next = resolveThemeSourceImport(path, match[1]!, filePaths);
      if (next === null || seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return [...seen].filter((path) => path.endsWith(".astro"));
}

/**
 * What an author is told of a parser refusal. A binding's or the parser's
 * own message (an exception text, an HTTP status, the parser's error
 * detail) can name internal hosts or containers, so it never leaves the
 * server: the reason code carries the cause, the raw text goes to the
 * server log only. An author syntax error keeps Core's own count of the
 * compiler's diagnostics, which is about the author's file.
 */
function parserRefusalDetail(
  path: string,
  outcome: Readonly<{
    class: AstroParserFailureClass;
    reason: string;
    detail: string;
  }>,
): string {
  if (outcome.class === "author-syntax") return outcome.detail;
  // Core's own refusal, before any call: nothing internal to hide, and not
  // a size limit.
  if (outcome.reason === "parser-toolchain-unsupported") {
    return "Morph has no .astro parser for this Theme's Astro version; edit it in Code mode";
  }
  console.warn(
    `[astro-route] parser refused ${path} (${outcome.reason}): ${outcome.detail}`,
  );
  return outcome.class === "capability-limit"
    ? "the file, or its parse, is over the parser's size limit"
    : "the .astro parser could not confirm this file";
}

/**
 * Reads one Astro page of one source snapshot: parses the page and every
 * `.astro` module it reaches (one at a time: the parser has one slot), then
 * projects and analyses them. `files` must be the whole snapshot Core read
 * for one source generation; the caller checks that generation around this.
 */
export async function readAstroRoute(args: {
  binding: AstroParserBinding | null | undefined;
  files: readonly B1SourceFile[];
  route: B1AstroRoute;
  templateCache?: Readonly<{
    get: (
      source: string,
    ) => Awaited<ReturnType<typeof parseAstroTemplate>> | undefined;
    set: (
      source: string,
      value: Awaited<ReturnType<typeof parseAstroTemplate>>,
    ) => unknown;
  }>;
  projectionCache?: Readonly<{
    get: (source: string) => AstroProjection | undefined;
    set: (source: string, value: AstroProjection) => unknown;
  }>;
  sharedCapabilities?: () => ThemeContentCapabilityResolution;
}): Promise<AstroRouteReading | AstroBindingRefusal> {
  const routeFile = normalizeThemeSourcePath(args.route.sourcePath);
  if (args.route.dynamic) {
    // Plan v2 §4 / Q6: the registry's `dynamic` alone decides; a dynamic
    // page has no Document of its own, so nothing on it is bound.
    return astroBindingRefusal(
      "capability-limit",
      "dynamic-route",
      `${args.route.path} has route parameters; Design edits fixed pages only`,
    );
  }
  if (!routeFile.endsWith(".astro")) {
    // A `.md`, `.mdx` or `.html` page is a page Astro serves, but not one
    // the parser reads: refused for what it is, never sent to the parser
    // and then reported as a parser fault that retrying cannot fix.
    return astroBindingRefusal(
      "capability-limit",
      "page-language-unsupported",
      `${routeFile} is not an .astro page; Design edits .astro pages only`,
    );
  }
  const contentByPath = new Map<string, string>();
  for (const file of args.files) {
    const path = normalizeThemeSourcePath(file.path);
    if (contentByPath.has(path)) {
      return astroBindingRefusal(
        "temporarily-unconfirmable",
        "source-stale",
        `the snapshot names ${path} twice`,
      );
    }
    contentByPath.set(path, file.content);
  }
  if (!contentByPath.has(routeFile)) {
    return astroBindingRefusal(
      "temporarily-unconfirmable",
      "source-stale",
      `${routeFile} is not in the snapshot`,
    );
  }
  const projections = new Map<string, AstroProjection>();
  let routeTemplate: AstroParseTemplate | null = null;
  for (const path of reachableAstroModules(routeFile, contentByPath)) {
    const source = contentByPath.get(path)!;
    if (path !== routeFile) {
      const cachedProjection = args.projectionCache?.get(source);
      if (cachedProjection) {
        projections.set(path, cachedProjection);
        continue;
      }
    }
    let outcome = args.templateCache?.get(source);
    if (!outcome) {
      outcome = await parseAstroTemplate(args.binding, source);
      if (path === routeFile || !args.projectionCache) {
        args.templateCache?.set(source, outcome);
      }
    }
    if (outcome.status !== "confirmed") {
      return astroBindingRefusal(
        outcome.class,
        outcome.reason,
        `${path}: ${parserRefusalDetail(path, outcome)}`,
      );
    }
    const projection = projectAstroTemplate(source, outcome.result);
    if (!projection.ok) {
      return astroBindingRefusal(
        projection.class,
        projection.reason,
        `${path}: ${projection.detail}`,
      );
    }
    projections.set(path, projection);
    if (path === routeFile) routeTemplate = outcome.result;
    else args.projectionCache?.set(source, projection);
  }
  const routeProjection = projections.get(routeFile);
  if (!routeTemplate || !routeProjection) {
    return astroBindingRefusal(
      "temporarily-unconfirmable",
      "parser-invalid-response",
      `${routeFile} has no parser answer`,
    );
  }
  const analysis: B1RouteAnalysis = analyzeB1AstroRoute({
    files: args.files,
    route: args.route,
    projections,
    sharedCapabilities: args.sharedCapabilities,
  });
  return {
    ok: true,
    route: args.route,
    identityInput: {
      routeFile,
      template: routeTemplate,
      projection: routeProjection,
      analysis,
    },
    projections,
    project: astroModuleReader({ binding: args.binding, known: projections }),
  };
}

/**
 * One field an instance's call site proves comes from its section.
 * `requiresOwnKey` is set when the claim holds only while the stored section
 * has its own value for the field (a literal before the spread: the literal
 * shows otherwise, and Core refuses the write as `source-key-absent`).
 */
export type AstroRouteBindingClaim = Readonly<{
  slot: string;
  field: string;
  requiresOwnKey?: true;
}>;

/** One component instance Core confirmed on the page (plan v2 §2.1 step 5). */
export type AstroRouteBindingInstance = Readonly<{
  /** P5 identity: the route file's sha256 and the instance's range in it. */
  identity: Readonly<{ rule: number; src: string; start: number; end: number }>;
  /** sha256 of the component file in the same snapshot (P6). */
  componentDigest: string;
  componentPath: string;
  componentName: string;
  /** The Document section the instance renders, or null when unbound. */
  section: string | null;
  /** The ref and type a first write would store for the section. */
  componentRef: string;
  sectionType: string;
  /** Fields the component declares (`<Name>.fields.ts` or the manifest). */
  declaredFields: readonly string[];
  /** The declared fields this call site proves come from `section`. */
  claims: readonly AstroRouteBindingClaim[];
  /**
   * D2 row 27: per declared list, the row field an image in its rows
   * provably reads its inline `objectPosition` from
   * (`astroListPositionFields`, on the component's own source). A fact of
   * the component, whatever the call site passes; the editor offers the
   * control only for a list `claims` proves. Absent when none is proven.
   */
  positionFields?: Readonly<Record<string, string>>;
  /**
   * D2 row 31: the declared fields whose value on screen is the component's
   * own string literal default (`analyzeAstroSourceDefaults`: no call site
   * in the workspace passes or spreads it), with the default and the
   * literal's range in the component file of this source generation. A hint
   * for the Inspector; the write proves it again
   * (`proveAndPatchAstroSourceDefault`). Absent when there is none.
   */
  sourceDefaults?: Readonly<
    Record<string, Readonly<{ value: string; start: number; end: number }>>
  >;
  /**
   * Deferred output has no ordinary claims. Only pageInput can identify
   * editable page fields on a Server Island or inside its fallback.
   */
  serverIsland?: true;
  pageInput?: Readonly<{
    kind: "input" | "fallback";
    claims: readonly AstroRouteBindingClaim[];
  }>;
}>;

/**
 * The ranges (`start:end`) of every element of `template` that is a Server
 * Island or inside one, on the route's own projection.
 */
export function astroServerIslandRanges(template: object): ReadonlySet<string> {
  const ranges = new Set<string>();
  const seen = new Set<object>();
  const visit = (node: unknown, inIsland: boolean) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) visit(child, inIsland);
      return;
    }
    const record = node as Record<string, unknown> & {
      type?: unknown;
      start?: unknown;
      end?: unknown;
    };
    let island = inIsland;
    if (record.type === "JSXElement") {
      island = island || hasAstroServerDefer(record);
      if (
        island &&
        typeof record.start === "number" &&
        typeof record.end === "number"
      ) {
        ranges.add(`${record.start}:${record.end}`);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (
        key === "loc" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "extra"
      ) {
        continue;
      }
      visit(value, island);
    }
  };
  visit(template, false);
  return ranges;
}

export type AstroRouteBindingStatus =
  | Readonly<{ kind: "confirmed" }>
  | Readonly<{
      kind: "refused";
      class: AstroBindingFailureClass;
      reason: string;
      detail: string;
    }>;

/**
 * The read-only binding view of one Astro page (C3). Only what Core
 * confirmed; a hint for the editor, never an input to a write: the write
 * reads the source again and checks everything itself.
 */
export type AstroRouteBindingsView = Readonly<{
  routePath: string;
  routeFile: string | null;
  /** The source generation this view was read at (both reads agreed). */
  sourceGeneration: number;
  /** sha256 of the route file in that generation, when it was read. */
  routeSourceDigest: string | null;
  boundaryRule: number;
  status: AstroRouteBindingStatus;
  instances: readonly AstroRouteBindingInstance[];
  /**
   * D3 Hide: whether the Theme's whole Hide plan on this same source
   * (`planAstroHideGuards` + `astroHidePlanVerdict`, what the write, the
   * preview, publish and a source save judge by) guards each section an
   * instance of this page renders. A hint for the Sections panel's eye only;
   * the write plans again. Absent on a refused view.
   */
  hide?: AstroRouteHideView;
}>;

/** One section's Hide verdict on the page, as the plan gives it. */
export type AstroRouteHideVerdict =
  | Readonly<{ supported: true }>
  | Readonly<{
      supported: false;
      /** The classifier's `HideRefusalReason`. */
      reason: string;
      /** What the author is told (`hideRefusalMessage`). */
      message: string;
      detail: string;
    }>;

export type AstroRouteHideView =
  | Readonly<{
      status: "planned";
      sections: Readonly<Record<string, AstroRouteHideVerdict>>;
    }>
  /** The plan could not be made now (the parser did not answer). */
  | Readonly<{ status: "unavailable"; detail: string }>;

/** A view with no instances, for a refusal. */
export function refusedAstroRouteBindingsView(args: {
  routePath: string;
  routeFile: string | null;
  sourceGeneration: number;
  routeSourceDigest: string | null;
  refusal: AstroBindingRefusal;
}): AstroRouteBindingsView {
  return {
    routePath: args.routePath,
    routeFile: args.routeFile,
    sourceGeneration: args.sourceGeneration,
    routeSourceDigest: args.routeSourceDigest,
    boundaryRule: ASTRO_BOUNDARY_RULE_VERSION,
    status: {
      kind: "refused",
      class: args.refusal.class,
      reason: args.refusal.reason,
      detail: args.refusal.detail,
    },
    instances: [],
  };
}

/**
 * The binding view of a page Core read (`readAstroRoute`): every boundary
 * candidate whose identity Core confirms (`astroBindingViewIdentities`),
 * with the instance's section and the claims of its call site. Analysis
 * diagnostics refuse the whole page (D): the write would refuse every field
 * of it, so the view does not offer one.
 */
export async function astroRouteBindingsView(args: {
  routePath: string;
  sourceGeneration: number;
  files: readonly B1SourceFile[];
  reading: AstroRouteReading;
}): Promise<AstroRouteBindingsView> {
  const { identityInput } = args.reading;
  const routeSource = args.files.find(
    (file) => normalizeThemeSourcePath(file.path) === identityInput.routeFile,
  )?.content;
  const routeSourceDigest =
    routeSource === undefined ? null : await astroSourceDigest(routeSource);
  const base = {
    routePath: args.routePath,
    routeFile: identityInput.routeFile,
    sourceGeneration: args.sourceGeneration,
    routeSourceDigest,
    boundaryRule: ASTRO_BOUNDARY_RULE_VERSION,
  };
  const { analysis } = identityInput;
  if (analysis.diagnostics.length > 0) {
    return refusedAstroRouteBindingsView({
      ...base,
      refusal: astroBindingRefusal(
        "controlled-by-code",
        "analysis-diagnostics",
        analysis.diagnostics[0]!,
      ),
    });
  }
  // Once per component file: the declaration the Inspector reads, and the
  // projection the analysis read.
  let capabilities: ThemeContentCapabilities | null = null;
  const positionsByComponent = new Map<string, Record<string, string>>();
  const componentPositionFields = (
    componentPath: string,
    componentRef: string,
  ): Record<string, string> => {
    const known = positionsByComponent.get(componentPath);
    if (known) return known;
    const projection = args.reading.projections?.get(componentPath);
    capabilities ??= resolveThemeContentCapabilitiesFromFiles(args.files, {
      includeManifestFallback: false,
    }).capabilities;
    const declaredFields = capabilities[componentRef]?.fields;
    const fields =
      projection && declaredFields
        ? astroListPositionFields({ ast: projection.ast, declaredFields })
        : {};
    positionsByComponent.set(componentPath, fields);
    return fields;
  };
  const defaultsByComponent = new Map<
    string,
    Record<string, { value: string; start: number; end: number }>
  >();
  const componentSourceDefaults = async (
    componentPath: string,
    declared: readonly string[],
  ) => {
    const known = defaultsByComponent.get(componentPath);
    if (known) return known;
    const defaults: Record<
      string,
      { value: string; start: number; end: number }
    > = {};
    const project = args.reading.project;
    if (project && declared.length > 0) {
      const controls = await analyzeAstroSourceDefaults({
        files: args.files,
        componentSourcePath: componentPath,
        fieldKeys: declared,
        project,
      });
      for (const [field, control] of Object.entries(controls)) {
        if (control.status !== "default") continue;
        defaults[field] = {
          value: control.value,
          start: control.start,
          end: control.end,
        };
      }
    }
    defaultsByComponent.set(componentPath, defaults);
    return defaults;
  };
  const identities = await astroBindingViewIdentities(
    { files: args.files },
    identityInput,
  );
  const islands = astroServerIslandRanges(identityInput.projection.template);
  const instances: AstroRouteBindingInstance[] = [];
  for (const { identity, componentDigest } of identities) {
    const instance = analysis.instances.find(
      (candidate) =>
        candidate.start === identity.start && candidate.end === identity.end,
    );
    if (!instance || instance.componentPath === null) continue;
    const componentPath = normalizeThemeSourcePath(instance.componentPath);
    const stored = sourceSectionIdentity({
      files: args.files,
      componentSourcePath: componentPath,
      componentExport: instance.componentExport,
      componentName: instance.componentName,
    });
    const claims: AstroRouteBindingClaim[] = [];
    for (const claim of Object.values(
      instance.pageInput?.claims ?? instance.claims,
    )) {
      if (claim.kind !== "claim" || claim.slot !== instance.section) continue;
      claims.push(
        claim.conditional?.requiresOwnKey
          ? { slot: claim.slot, field: claim.field, requiresOwnKey: true }
          : { slot: claim.slot, field: claim.field },
      );
    }
    claims.sort((a, b) => a.field.localeCompare(b.field));
    const sourceDefaults = await componentSourceDefaults(
      componentPath,
      instance.declaredFields,
    );
    const positionFields = componentPositionFields(
      componentPath,
      stored.componentRef,
    );
    instances.push({
      identity,
      componentDigest,
      componentPath,
      componentName: instance.componentName,
      section: instance.section,
      componentRef: stored.componentRef,
      sectionType: stored.sectionType,
      declaredFields: [...instance.declaredFields],
      claims: instance.pageInput ? [] : claims,
      ...(instance.pageInput &&
      claims.length > 0 &&
      analysis.diagnostics.length === 0
        ? { pageInput: { kind: instance.pageInput.kind, claims } }
        : {}),
      ...(Object.keys(positionFields).length > 0 ? { positionFields } : {}),
      ...(Object.keys(sourceDefaults).length > 0 ? { sourceDefaults } : {}),
      ...(islands.has(`${instance.start}:${instance.end}`)
        ? { serverIsland: true as const }
        : {}),
    });
  }
  return { ...base, status: { kind: "confirmed" }, instances };
}
