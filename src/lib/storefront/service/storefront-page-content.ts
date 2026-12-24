import { analyzeB1Route } from "../ast/theme-content-provenance";
import { parseComponentSource } from "../ast/theme-ast-transformer";
import { deriveThemeRouteSections } from "../compiler/theme-route-sections";
import { isThemePageRoute } from "../compiler/theme-route-registry";
import { storefrontPageDal } from "../dal/storefront-page.dal";
import { storefrontThemeFileDal } from "../dal/storefront-theme-file.dal";
import {
  b1ClaimsForSection,
  storefrontThemeDal,
} from "../dal/storefront-theme.dal";
import type {
  StorefrontPageContentDTO,
  StorefrontPageContentFieldDTO,
  StorefrontPageContentSectionDTO,
} from "../dto/storefront-page.dto";
import {
  astroDesignHint,
  astroInstanceDesignSelection,
} from "../editor/astro-design-selection";
import { astroInspectorFields } from "../editor/astro-inspector-write";
import {
  declaredContentDefault,
  resolveSectionContentDeclaration,
} from "../editor/section-content-declaration";
import { themeRoutesFor } from "../theme-framework/theme-routes";
import { formatAstroInstanceIdentity } from "../theme-framework/astro-preview-locate";
import {
  contentTargetForRoutePath,
  normalizeRoutePath,
} from "../theme-template-routes";
import { normalizeThemeSourcePath } from "../ast/theme-content-binding";

type SourceFile = Readonly<{ path: string; content: string }>;
type Values = Readonly<Record<string, unknown>>;

/** The binding view has no preview, whose nonce an identity otherwise names. */
const NO_PREVIEW_NONCE = "0".repeat(16);

const hasOwnValue = (values: Values, key: string) =>
  Object.prototype.hasOwnProperty.call(values, key) &&
  values[key] !== undefined;

/** A section's id in words: `teamIntro` and `team-intro` are "Team intro". */
function sectionLabel(id: string): string {
  const words = id
    .replace(
      /([a-z0-9])([A-Z])(?=[a-z])/g,
      (_, end: string, start: string) => `${end} ${start.toLowerCase()}`,
    )
    .replace(/[-_]+/g, " ")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

/**
 * The content form of one page of the active Theme: every section the page's
 * source renders with declared content fields, with those declarations and the
 * values its draft Document holds.
 *
 * Nothing here knows a Theme. What a page can be filled in with is what its
 * components declare (`contentFields`, `<Name>.fields.ts`, the manifest), read
 * by the same resolvers the visual editor's Inspector reads; and a field is
 * `editable` only by the same proof a save is judged by again
 * (`updateSectionProps`), so the form never offers an input the write refuses.
 *
 * Read-only. Null when the page is not one of the active Theme.
 */
export async function readStorefrontPageContent(
  path: string,
): Promise<StorefrontPageContentDTO | null> {
  const storefront = await storefrontPageDal.activeStorefront();
  if (!storefront) return null;
  const active = await storefrontThemeFileDal.getActiveThemeRouteSources(
    storefront.id,
  );
  if (!active) return null;
  const { storefrontId, themeId } = active;
  const [snapshot, context] = await Promise.all([
    storefrontThemeFileDal.getSourceSnapshot(storefrontId, themeId),
    storefrontThemeDal.findEditorContext(storefrontId, themeId),
  ]);
  if (!snapshot || !context) return null;

  const routePath = normalizeRoutePath(path);
  const read = themeRoutesFor(snapshot.framework, snapshot.files);
  const route = read.ok
    ? read.registry.routes.find(
        (candidate) =>
          candidate.path === routePath &&
          isThemePageRoute(candidate, read.registry.routes),
      )
    : undefined;
  if (!route) return null;

  const target = contentTargetForRoutePath(routePath);
  const template =
    target.kind === "template"
      ? context.templates.find(
          (row) => row.type === target.type && !row.routePath,
        )
      : target.kind === "route"
        ? context.templates.find((row) => row.routePath === target.routePath)
        : undefined;
  const stored = new Map(
    (template?.document.sections ?? []).map((section) => [section.id, section]),
  );
  const page = {
    storefrontId,
    themeId,
    path: routePath,
    sourceGeneration: snapshot.sourceGeneration,
    template: template
      ? { id: template.id, draftGeneration: template.draftGeneration }
      : null,
  };
  if (target.kind === "unsupported") {
    return { ...page, sections: [], notice: target.reason };
  }

  const { sections, notice } =
    snapshot.framework === "astro"
      ? await astroSections({
          storefrontId,
          themeId,
          routePath,
          sourceGeneration: snapshot.sourceGeneration,
          files: snapshot.files,
          stored: (id) => stored.get(id)?.props ?? {},
        })
      : startSections({
          files: snapshot.files,
          routeSourcePath: route.sourcePath,
          stored: (id) => stored.get(id)?.props ?? {},
        });
  return {
    ...page,
    sections: sections.map((section) => ({
      ...section,
      label: stored.get(section.id)?.name ?? section.label,
      hidden: stored.get(section.id)?.enabled === false,
    })),
    notice,
  };
}

type ReadSections = Readonly<{
  sections: Omit<StorefrontPageContentSectionDTO, "hidden">[];
  notice: string | null;
}>;

async function astroSections(args: {
  storefrontId: string;
  themeId: string;
  routePath: string;
  sourceGeneration: number;
  files: readonly SourceFile[];
  stored: (sectionId: string) => Values;
}): Promise<ReadSections> {
  const read = await storefrontThemeDal.readRouteBindings({
    storefrontId: args.storefrontId,
    themeId: args.themeId,
    routePath: args.routePath,
    expectedSourceGeneration: args.sourceGeneration,
  });
  if (read.status !== "view") {
    return {
      sections: [],
      notice: read.status === "unsupported" ? read.reason : "Theme not found.",
    };
  }
  const { status, instances } = read.view;
  if (status.kind === "refused") {
    return {
      sections: [],
      notice: astroDesignHint(status.class, status.reason).message,
    };
  }
  const sections = new Map<string, ReadSections["sections"][number]>();
  for (const instance of instances) {
    // Two places showing one section show one value: the first is the form's.
    if (instance.section === null || sections.has(instance.section)) continue;
    const { capability } = resolveSectionContentDeclaration([...args.files], {
      componentRef: instance.componentRef,
      componentPath: instance.componentPath,
      sectionComponentPath: instance.componentPath,
    });
    if (!capability || Object.keys(capability.fields).length === 0) continue;
    const identity = formatAstroInstanceIdentity({
      nonce: NO_PREVIEW_NONCE,
      ...instance.identity,
    });
    const selection = astroInstanceDesignSelection(instance, identity);
    const values = args.stored(instance.section);
    const proven = new Map(
      selection.status === "confirmed"
        ? astroInspectorFields(selection, capability.fields, values).map(
            (field) => [field.key, field.input],
          )
        : [],
    );
    sections.set(instance.section, {
      id: instance.section,
      label: sectionLabel(instance.section),
      fields: Object.entries(capability.fields).map(([key, definition]) => {
        const input = proven.get(key) ?? null;
        const own = hasOwnValue(values, key);
        return {
          key,
          definition,
          // A `code-default` is a literal in the source: Design rewrites it
          // there, and this form writes no source.
          editable: input !== null && input !== "code-default",
          value: own ? values[key] : instance.sourceDefaults?.[key]?.value,
          stored: own,
        } as StorefrontPageContentFieldDTO;
      }),
      identity,
      componentDigest: instance.componentDigest,
    });
  }
  const unread =
    sections.size === 0 &&
    instances.some((instance) => instance.declaredFields.length > 0);
  return {
    sections: [...sections.values()],
    notice: unread
      ? "Components on this page declare content fields, but the page does not read its content for them (morph.pages.get)."
      : null,
  };
}

function startSections(args: {
  files: readonly SourceFile[];
  routeSourcePath: string;
  stored: (sectionId: string) => Values;
}): ReadSections {
  const files = [...args.files];
  const derived = deriveThemeRouteSections(files, args.routeSourcePath);
  if (derived.diagnostics.length > 0) {
    return { sections: [], notice: derived.diagnostics[0]! };
  }
  const contents = new Map(files.map((file) => [file.path, file.content]));
  const analyses = new Map<string, ReturnType<typeof analyzeB1Route>>();
  const analysisOf = (path: string) => {
    const known = analyses.get(path) ?? analyzeB1Route(files, path);
    analyses.set(path, known);
    return known;
  };
  const sections = derived.sections.flatMap((section) => {
    if (section.missingComponentSourcePath) return [];
    const { capability } = resolveSectionContentDeclaration(files, {
      componentRef: section.componentRef,
      componentPath: section.componentSourcePath,
      sectionComponentPath: section.componentSourcePath,
    });
    if (!capability || Object.keys(capability.fields).length === 0) return [];
    // The one source instance `updateSectionProps` proves a write on.
    const componentPath = normalizeThemeSourcePath(section.componentSourcePath);
    const analysis = analysisOf(section.routeSourcePath);
    const matching = analysis.instances.filter(
      (instance) =>
        instance.section === section.slotId &&
        instance.componentPath !== null &&
        normalizeThemeSourcePath(instance.componentPath) === componentPath,
    );
    const claims =
      matching.length === 1 && analysis.diagnostics.length === 0
        ? b1ClaimsForSection(matching[0]!, section.slotId)
        : null;
    const values = args.stored(section.slotId);
    const source = contents.get(section.componentSourcePath);
    const meta = source
      ? parseComponentSource(source, section.componentSourcePath)
      : null;
    return [
      {
        id: section.slotId,
        label: sectionLabel(section.slotId),
        fields: Object.entries(capability.fields).map(([key, definition]) => {
          const claim = claims?.get(key);
          const own = hasOwnValue(values, key);
          return {
            key,
            definition,
            editable: !!claim && (own || !claim.conditional?.requiresOwnKey),
            // Unset, the page shows what the component's source says.
            value: own ? values[key] : declaredContentDefault(meta, key),
            stored: own,
          } as StorefrontPageContentFieldDTO;
        }),
      },
    ];
  });
  return { sections, notice: null };
}
