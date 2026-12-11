import type {
  AstroRouteBindingInstance,
  AstroRouteBindingsView,
} from "../source-language/astro-route-bindings";
import {
  SECTION_HIDE_UNSUPPORTED,
  SECTION_SOURCE_UNCONFIRMABLE,
  SECTION_SOURCE_UNCONFIRMED,
} from "../theme-write-errors";

/**
 * D3 Hide on an Astro page, the editor's half (category D2 design §2.6;
 * Codex review of the design, finding 9).
 *
 * The Sections panel of an Astro page lists the sections its Document
 * stores and offers one action on them, the eye (`onToggleSectionEnabled`):
 * no add, reorder, rename or delete, which are Start structure. What each
 * row says comes from Core only: the stored Document, and Core's binding
 * view of the page (its instances and, per section, whether the Theme's
 * whole Hide plan guards it). Both are hints; every write is judged again
 * by Core.
 *
 * The visibility basis a toggle is proven by is issued from the same two
 * records (the stored section and Core's one instance of it), never from a
 * canvas selection: a hidden section has no boundary on the page, so it can
 * never be selected, and a fresh load must still be able to show it again.
 */

/** One row of an Astro page's Sections panel. */
export type AstroPanelSection = Readonly<{
  id: string;
  label: string;
  /** The stored visibility: false when the Document hides the section. */
  enabled: boolean;
  /** Why its eye cannot be pressed now, said on the row; null when it can. */
  toggleUnavailable: string | null;
}>;

export const ASTRO_SECTIONS_CHECKING_MESSAGE =
  "Morph is still checking this page. Its sections can be hidden or shown in a moment.";
export const ASTRO_SECTIONS_UNCONFIRMED_MESSAGE =
  "Morph cannot confirm this page's sections from its source right now, so they cannot be hidden or shown here.";
export const ASTRO_SECTION_NOT_ON_PAGE_MESSAGE =
  "Nothing on this page renders this section, so it cannot be hidden or shown here.";
export const ASTRO_SECTION_RENDERED_TWICE_MESSAGE =
  "This section is rendered more than once on this page, so Morph cannot hide it.";
export const ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE =
  "Morph cannot check this page right now, so the section was not hidden. Nothing was changed. Try again in a moment.";
export const ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE =
  "Hide or show this section on its own: Morph saves a visibility change apart from content edits. Nothing was changed, and your edits are kept.";

/** "This section can't be hidden on this page: <why>." */
export function astroHideUnsupportedMessage(why: string): string {
  const reason = why.trim().replace(/\.$/, "");
  return `This section can't be hidden on this page: ${reason}. Nothing was changed.`;
}

type StoredSection = Readonly<{
  id: string;
  type: string;
  name?: string | null;
  enabled?: boolean;
}>;

/** The instances of Core's view that render `sectionId`. */
function instancesOf(
  view: AstroRouteBindingsView,
  sectionId: string,
): AstroRouteBindingInstance[] {
  return view.instances.filter((instance) => instance.section === sectionId);
}

/**
 * The panel's rows: every stored section, in the Document's order, with
 * why its eye is off. Show is never refused for the page's shape (the
 * "Show again" rule), so a hidden section's eye needs only its one mount;
 * Hide needs the plan's verdict for it as well.
 */
export function astroPanelSections(args: {
  stored: readonly StoredSection[];
  /** Core's view for the page at the workspace's source; null until read. */
  view: AstroRouteBindingsView | null;
}): AstroPanelSection[] {
  const { view } = args;
  return args.stored.map((section) => {
    const enabled = section.enabled !== false;
    const row = (toggleUnavailable: string | null): AstroPanelSection => ({
      id: section.id,
      label: section.name || section.type,
      enabled,
      toggleUnavailable,
    });
    if (!view) return row(ASTRO_SECTIONS_CHECKING_MESSAGE);
    if (view.status.kind !== "confirmed") {
      return row(ASTRO_SECTIONS_UNCONFIRMED_MESSAGE);
    }
    const instances = instancesOf(view, section.id);
    if (instances.length === 0) return row(ASTRO_SECTION_NOT_ON_PAGE_MESSAGE);
    if (instances.length > 1) return row(ASTRO_SECTION_RENDERED_TWICE_MESSAGE);
    if (!enabled) return row(null);
    const hide = view.hide;
    if (!hide) return row(ASTRO_SECTIONS_CHECKING_MESSAGE);
    if (hide.status !== "planned") {
      return row(ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE);
    }
    const verdict = hide.sections[section.id];
    if (!verdict) return row(ASTRO_SECTION_NOT_ON_PAGE_MESSAGE);
    return row(
      verdict.supported ? null : astroHideUnsupportedMessage(verdict.message),
    );
  });
}

/** One stored section's visibility basis to issue, from Core's records. */
export type AstroVisibilityBasisRequest = Readonly<{
  sectionId: string;
  /** `<nonce>:<rule>:<route sha256>:<start>:<end>`, Core's instance. */
  identity: string;
  componentDigest: string;
  expect: "hidden" | "shown";
}>;

/**
 * The visibility bases of a page: for each stored section Core's view
 * renders exactly once, its instance's identity in this page's marker
 * nonce and the visibility the Document stores. Nothing without a nonce or
 * a confirmed view.
 */
export function astroVisibilityBasisRequests(args: {
  stored: readonly StoredSection[];
  view: AstroRouteBindingsView | null;
  nonce: string | null | undefined;
}): AstroVisibilityBasisRequest[] {
  const { view, nonce } = args;
  if (!view || view.status.kind !== "confirmed") return [];
  if (!nonce || !/^[0-9a-f]{16}$/.test(nonce)) return [];
  const requests: AstroVisibilityBasisRequest[] = [];
  for (const section of args.stored) {
    const instances = instancesOf(view, section.id);
    if (instances.length !== 1) continue;
    const { rule, src, start, end } = instances[0]!.identity;
    requests.push({
      sectionId: section.id,
      identity: `${nonce}:${rule}:${src}:${start}:${end}`,
      componentDigest: instances[0]!.componentDigest,
      expect: section.enabled === false ? "hidden" : "shown",
    });
  }
  return requests;
}

/**
 * What the author is told when Core refuses an Astro section's visibility
 * write, said for that action only; null for any other refusal, which keeps
 * the server's own message.
 */
export function astroSectionVisibilityRefusalMessage(result: {
  error?: string;
  errors?: Readonly<Record<string, readonly string[]>>;
  message: string;
}): string | null {
  const reason = result.errors?.reason?.[0] ?? null;
  if (result.error === SECTION_HIDE_UNSUPPORTED) {
    return astroHideUnsupportedMessage(result.message);
  }
  if (
    result.error === SECTION_SOURCE_UNCONFIRMED &&
    reason === "section-visibility-mixed"
  ) {
    return ASTRO_SECTION_VISIBILITY_MIXED_MESSAGE;
  }
  if (
    result.error === SECTION_SOURCE_UNCONFIRMABLE &&
    reason === "hide-plan-unavailable"
  ) {
    return ASTRO_HIDE_PLAN_UNAVAILABLE_MESSAGE;
  }
  return null;
}
