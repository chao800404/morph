/**
 * What the right panel shows of a page while nothing is selected: its
 * sections in order, each with the content an author would recognise it by.
 *
 * Read only. An edit still goes through the Inspector of the selected
 * section, which owns the write path.
 */

/** Values shown per section; the rest are counted. */
export const PAGE_OVERVIEW_VALUES_PER_SECTION = 3;
const MAX_TEXT = 80;

export type PageContentOverviewSection = Readonly<{
  id: string;
  label: string;
  hidden: boolean;
  /** The layout's: on every page, so listed after the page's own. */
  shared: boolean;
  values: readonly Readonly<{ key: string; text: string }>[];
  /** Fields with content that are not among `values`. */
  more: number;
}>;

type StoredSection = Readonly<{
  id: string;
  type: string;
  name?: string | null;
  enabled?: boolean;
  props?: Readonly<Record<string, unknown>> | null;
}>;

/** An address, a class list or a color says nothing about the content. */
const NOT_CONTENT = /^(?:[a-z][a-z\d+.-]*:|\/|#|\.\.?\/)|^rgba?\(/i;
const NOT_CONTENT_KEY = /(?:class(?:name)?|style|href|url|color|id)$/i;

function overviewText(key: string, value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    if (!text || NOT_CONTENT.test(text) || NOT_CONTENT_KEY.test(key)) {
      return null;
    }
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
  }
  if (Array.isArray(value)) {
    return value.length > 0
      ? `${value.length} ${value.length === 1 ? "item" : "items"}`
      : null;
  }
  return null;
}

export function pageContentOverview(
  sections: readonly StoredSection[],
  /** Sections stored for the page that nothing on it renders. */
  notOnPage: ReadonlySet<string> = new Set(),
  /** Sections the layout supplies to every page. */
  sharedIds: ReadonlySet<string> = new Set(),
): PageContentOverviewSection[] {
  const onPage = sections.filter((section) => !notOnPage.has(section.id));
  return [
    ...onPage.filter((section) => !sharedIds.has(section.id)),
    ...onPage.filter((section) => sharedIds.has(section.id)),
  ].map((section) => {
    const values = Object.entries(section.props ?? {}).flatMap(
      ([key, value]) => {
        const text = overviewText(key, value);
        return text === null ? [] : [{ key, text }];
      },
    );
    return {
      id: section.id,
      label: section.name || section.type,
      hidden: section.enabled === false,
      shared: sharedIds.has(section.id),
      values: values.slice(0, PAGE_OVERVIEW_VALUES_PER_SECTION),
      more: Math.max(0, values.length - PAGE_OVERVIEW_VALUES_PER_SECTION),
    };
  });
}
