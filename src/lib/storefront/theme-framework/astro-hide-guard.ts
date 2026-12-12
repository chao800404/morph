/**
 * D3 (M3b) Hide on Astro: the guard Core puts around a section's one mount
 * in an `.astro` page (category D2 design §2.2).
 *
 * One edit per guarded site, on the author's own offsets:
 *
 *   {$$MorphGate.pages.isHidden($$MorphGatePage, "S") ? null : (<Hero … />)}
 *
 * plus, once per page, before the frontmatter's closing fence:
 *
 *   import { morph as $$MorphGate } from "@morph/sdk/astro";
 *   const $$MorphGatePage = await $$MorphGate.pages.get("<route>");
 *
 * While the section is hidden the element expression is never evaluated: no
 * component call, so neither its markup nor its defaults reach the response.
 *
 * Deviation from the design text, on purpose: the guard does not read the
 * author's page object (`pageLocal`). It reads the page itself through the
 * platform alias, so an author write to their own copy (`page._hidden.length
 * = 0`, Codex review of the D2 design, finding 6) cannot clear the flag the
 * guard reads. Both reads are of the same source: the preview Worker pins one
 * snapshot per request, a build reads its sealed snapshot, and the public
 * site reads the release the render context names. `_hidden` is an array the
 * reader guarantees (`packages/morph-sdk/src/client.ts`), so a malformed
 * payload throws in `isHidden` instead of showing the section.
 *
 * Pure text: which sites are guarded, and that each is the section's only
 * mount, is the capability's to prove (it is not decided here). Anything
 * this transform cannot apply exactly is refused, never partly applied.
 */
export const ASTRO_HIDE_GUARD_VERSION = "astro-hide-1";

/**
 * The plan as the Live Preview reads it (design §2.4): a generated workspace
 * file (`astro-hide-plan.ts` writes it, `astro-preview-locate.ts` applies it
 * in its one pass). Core writes it with every workspace start and again on
 * every source sync; the Theme cannot author it (`RESERVED_THEME_BUILD_PATH`).
 */
export { ASTRO_HIDE_PREVIEW_PLAN_PATH } from "../compiler/theme-start-toolchain";

/** The names the guard binds in the page's frontmatter. */
export const ASTRO_HIDE_GATE_ALIAS = "$$MorphGate";
export const ASTRO_HIDE_GATE_PAGE = "$$MorphGatePage";

const SDK_ALIAS = "@morph/sdk/astro";
const FENCE = "---";

export type AstroHideGuardSite = Readonly<{
  /** The mount's element range in the page file: `<` to the closing `>`. */
  start: number;
  end: number;
  /** The Document section the mount renders. */
  slot: string;
}>;

export type AstroHideGuardRefusal =
  | "frontmatter-missing"
  | "alias-bound"
  | "site-invalid"
  | "site-overlap"
  | "route-invalid";

export type AstroHideGuardResult =
  | Readonly<{ ok: true; code: string }>
  | Readonly<{ ok: false; reason: AstroHideGuardRefusal; detail: string }>;

const refuse = (
  reason: AstroHideGuardRefusal,
  detail: string,
): AstroHideGuardResult => ({ ok: false, reason, detail });

/**
 * The page with every site guarded, or why not. `frontmatterEnd` is the
 * compiler's frontmatter range end (just after the closing fence), as the
 * parser reported it for exactly this `source`.
 */
export function applyAstroHideGuards(args: {
  source: string;
  frontmatterEnd: number;
  routePath: string;
  sites: readonly AstroHideGuardSite[];
}): AstroHideGuardResult {
  const { source, frontmatterEnd } = args;
  if (
    !Number.isSafeInteger(frontmatterEnd) ||
    frontmatterEnd < FENCE.length ||
    frontmatterEnd > source.length ||
    source.slice(frontmatterEnd - FENCE.length, frontmatterEnd) !== FENCE ||
    !source.trimStart().startsWith(FENCE)
  ) {
    return refuse(
      "frontmatter-missing",
      "the page has no frontmatter whose closing fence is where the parser said",
    );
  }
  if (source.includes(ASTRO_HIDE_GATE_ALIAS)) {
    return refuse(
      "alias-bound",
      `the page already uses the name ${ASTRO_HIDE_GATE_ALIAS}`,
    );
  }
  if (
    typeof args.routePath !== "string" ||
    !args.routePath.startsWith("/") ||
    /[[\]\n\r]/.test(args.routePath)
  ) {
    return refuse("route-invalid", "the page has no static route path");
  }
  if (args.sites.length === 0) return { ok: true, code: source };
  const sites = [...args.sites].sort((a, b) => a.start - b.start);
  let previousEnd = frontmatterEnd;
  for (const site of sites) {
    if (
      !Number.isSafeInteger(site.start) ||
      !Number.isSafeInteger(site.end) ||
      site.end <= site.start ||
      site.end > source.length ||
      source[site.start] !== "<" ||
      source[site.end - 1] !== ">" ||
      typeof site.slot !== "string" ||
      site.slot.length === 0
    ) {
      return refuse(
        "site-invalid",
        `the mount at ${site.start}-${site.end} is not an element of the template`,
      );
    }
    if (site.start < previousEnd) {
      return refuse(
        "site-overlap",
        `the mount at ${site.start}-${site.end} overlaps another guarded range or the frontmatter`,
      );
    }
    previousEnd = site.end;
  }
  const fenceAt = frontmatterEnd - FENCE.length;
  const lineBreak = source[fenceAt - 1] === "\n" ? "" : "\n";
  const prelude =
    `${lineBreak}import { morph as ${ASTRO_HIDE_GATE_ALIAS} } from ${JSON.stringify(SDK_ALIAS)};\n` +
    `const ${ASTRO_HIDE_GATE_PAGE} = await ${ASTRO_HIDE_GATE_ALIAS}.pages.get(${JSON.stringify(args.routePath)});\n`;
  let code = "";
  let cursor = 0;
  const push = (to: number) => {
    code += source.slice(cursor, to);
    cursor = to;
  };
  push(fenceAt);
  code += prelude;
  for (const site of sites) {
    push(site.start);
    code += `{${ASTRO_HIDE_GATE_ALIAS}.pages.isHidden(${ASTRO_HIDE_GATE_PAGE}, ${JSON.stringify(site.slot)}) ? null : (`;
    push(site.end);
    code += ")}";
  }
  push(source.length);
  return { ok: true, code };
}
