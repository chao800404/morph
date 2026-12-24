import { sameCollectionFieldValue } from "@/lib/storefront/collections/collection-item-changes";
import type { StorefrontPageContentDTO } from "@/lib/storefront/dto/storefront-page.dto";
import {
  sectionPropsWriteData,
  type SectionPropsWriteVariables,
} from "@/lib/storefront/editor/section-props-write-data";
import {
  ensureStorefrontThemeRouteTemplate,
  updateStorefrontThemeSectionProps,
} from "@/server/storefront/storefront-themes.serverFn";

/** What was typed, by section and field. */
export type PageContentValues = Readonly<
  Record<string, Readonly<Record<string, unknown>>>
>;

export type PageContentChange = Readonly<{
  sectionId: string;
  props: Record<string, unknown>;
  /** Cleared fields that hold no text: the component's own default returns. */
  resetProps: string[];
}>;

const TEXT_TYPES: ReadonlySet<string> = new Set(["text", "textarea", "url"]);

/**
 * What a save sends: per section, only the editable fields whose value is
 * not the page's. A cleared text is stored as an empty text; any other
 * cleared field loses its stored value.
 */
export function changedPageContent(
  page: Pick<StorefrontPageContentDTO, "sections">,
  typed: PageContentValues,
): PageContentChange[] {
  return page.sections.flatMap((section) => {
    const own = typed[section.id] ?? {};
    const props: Record<string, unknown> = {};
    const resetProps: string[] = [];
    for (const field of section.fields) {
      if (!field.editable || !(field.key in own)) continue;
      const next = own[field.key];
      if (sameCollectionFieldValue(next, field.value)) continue;
      const blank = next === undefined || next === null || next === "";
      if (!blank) props[field.key] = next;
      else if (TEXT_TYPES.has(field.definition.type)) {
        if ((field.value ?? "") !== "") props[field.key] = "";
      } else if (field.stored) resetProps.push(field.key);
    }
    return Object.keys(props).length === 0 && resetProps.length === 0
      ? []
      : [{ sectionId: section.id, props, resetProps }];
  });
}

type SaveResult =
  | Readonly<{ success: true }>
  | Readonly<{ success: false; message: string; error?: string }>;

const refused = (answer: { message: string; error?: string }): SaveResult => ({
  success: false,
  message: answer.message,
  error: answer.error,
});

/**
 * Writes the changes to the page's draft, section by section, each one the
 * visual editor's own section write: judged on the source this page was read
 * from, and on the draft the previous one left. Stops at the first refusal,
 * so a later section is never written over a page that moved.
 */
export async function savePageContent(
  page: StorefrontPageContentDTO,
  changes: readonly PageContentChange[],
): Promise<SaveResult> {
  const scope = { storefrontId: page.storefrontId, themeId: page.themeId };
  let template = page.template;
  if (!template) {
    // The page's first content: its Document is created, as the editor does.
    const created = await ensureStorefrontThemeRouteTemplate({
      data: { ...scope, routePath: page.path },
    });
    if (!created.success) return refused(created);
    if (!created.data.createdByThisCall) {
      // Someone else's, with content this form has not shown.
      return {
        success: false,
        message:
          "This page was given content elsewhere. Check it, then save again.",
      };
    }
    template = created.data;
  }
  let { draftGeneration } = template;
  for (const change of changes) {
    const section = page.sections.find((one) => one.id === change.sectionId);
    const variables: SectionPropsWriteVariables = {
      ...change,
      expectedDraftGeneration: draftGeneration,
      expectedSourceGeneration: page.sourceGeneration,
      routePath: page.path,
      identity: section?.identity,
      componentDigest: section?.componentDigest,
    };
    const written = await updateStorefrontThemeSectionProps({
      data: sectionPropsWriteData(
        { ...scope, activeTemplateId: template.id },
        variables,
      ),
    });
    if (!written.success) return refused(written);
    draftGeneration = written.data.draftGeneration;
  }
  return { success: true };
}
