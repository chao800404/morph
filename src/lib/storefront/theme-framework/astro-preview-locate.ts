/**
 * Source locations and section boundary candidates for an Astro Live Preview
 * (L1.5a, docs/astro-theme-plan.md 3.6.2; instance identity v2, M2 PR-I).
 *
 * `.astro` cannot be parsed in Core (the compiler does not fit the Worker,
 * 0.1), so this pass runs inside the preview container, on Astro's own
 * compiler. What it writes is a hint for the editor, never a write target:
 *
 * - `data-morph-loc="src/...:line:column"` on each plain element, pointing at
 *   the element's `<` in the author's source. Lines count from 1 split on
 *   `\n`; columns count from 1 in UTF-16 code units, the unit the compiler's
 *   offsets use. The attribute is reserved for the editor: one the author
 *   wrote is dropped from the preview copy first (their source is untouched).
 * - `data-morph-loc-v`, the source version those locations belong to
 *   (`astroPreviewSourceHash`, FNV-1a). L1.5a's Code jump checks it; it is
 *   not an identity and Design never relies on it.
 * - `data-morph-loc-s`, the full sha256 of that same file's text (UTF-8),
 *   on the same elements (P6). Design compares it with the component file in
 *   Core's snapshot; the bridge forwards it only to an editor that announced
 *   `astro-identity-v2`. Reserved like the other two.
 * - in a route file (`src/pages/**`) only, boundary comments around each
 *   boundary candidate (`astroBoundaryCandidates`, rule
 *   `ASTRO_BOUNDARY_RULE_VERSION`). Their text is fixed-format platform data
 *   only, `morph:s2 <nonce>:<rule>:<sha256 of the route file>:<start>:<end>`,
 *   where start and end are the component element's UTF-16 offsets in the
 *   unmodified route file. No ordinal: the key is the source range, so a
 *   candidate the analysis does not count (a `<UI.Badge/>`) cannot shift the
 *   key of another instance. The nonce tells this preview's markers apart
 *   from text an author wrote in advance; the page can read it, so it is not
 *   a credential and a boundary is never a confirmed binding. Core verifies
 *   every identity itself (astro-instance-identity.ts).
 *
 * - comments around each use of a package's component, in any file,
 *   `morph:u <location> <data-morph-loc-v> <data-morph-loc-s>`: what such a
 *   component draws is no element of the Theme's, so the bridge puts the
 *   location of its use on the elements between the two
 *   (`editor/component-uses.ts`). Only where an element could stand and where
 *   the comments change nothing: not in a `<head>`, not for a named slot.
 *
 * The comments are emitted through the runtime `Fragment`, because
 * compiler-rs drops plain comments inside a component's slot content (Q5
 * experiment O4). The runtime `Fragment` is imported under a reserved alias,
 * `MorphBoundary$<nonce>`, added to the frontmatter, because an author may
 * bind the name `Fragment` themselves: a `<Fragment set:html>` marker then
 * renders the author's component (O3, the distortion v1 had). A file whose
 * text already contains the alias gets no markers.
 *
 * The alias names `astro/compiler-runtime`, the entry Astro's own compile
 * hands the compiler (`internalURL`, astro/dist/core/compile/compile.js) and
 * from which every compiled page already imports the built-in `Fragment` and
 * its render helpers, so the alias adds no module the page does not import
 * anyway (PR-I smoke run 1: `astro/runtime/server/index.js` was a second,
 * re-export-only pre-bundled entry).
 *
 * Positions (Q9, revised after smoke run 1). Morph's own positions are
 * computed on the unmodified source and all edits are applied in one pass, so
 * an insertion never shifts a later location (experiment 3 found exactly that
 * when the passes were chained). The edits change the text Astro compiles: the
 * alias import adds a line before the closing fence (a three-line block at the
 * top without a frontmatter), and the attributes and markers lengthen lines.
 * `load` therefore returns a source map of its edits (MagicString, as Astro
 * itself resolves it), which Vite puts first in the module's map chain:
 *
 * - a stack frame the compiler maps into the route file names the author's
 *   own line and column, as for the file without Morph;
 * - a frame the compiler leaves unmapped stays a position in the generated
 *   module, without and with Morph alike, and the alias import's lines move
 *   it; it is not an author position;
 * - known limit: Astro's `CompilerError` locations come from the compiler's
 *   diagnostics on the text it was given and do not pass through source maps.
 *   A file the plugin cannot parse is handed over unannotated, so syntax
 *   errors are the author's; a compile-only diagnostic on an annotated copy
 *   would name the copy's position.
 *
 * Not verified by these unit tests (container smoke test, U3): that a real
 * `astro dev` emits the alias markers and the rest of the page unchanged,
 * that the alias import's module is one the page imports anyway, that error
 * frames map as above, and whether a page importing its own `Fragment`
 * compiles in the container's pipeline at all (O2).
 *
 * Astro compiles `.astro` in its own early transform, so this runs at `load`.
 * Only module ids without a query are handled: Astro serves a file's style and
 * script sub-requests from the compile of that same module.
 */

import { astroTextTagNames } from "./astro-text-tags";
import {
  ASTRO_HIDE_GUARD_VERSION,
  ASTRO_HIDE_PREVIEW_PLAN_PATH,
} from "./astro-hide-guard";

/** The boundary candidate rule the markers and Core's verification share. */
export const ASTRO_BOUNDARY_RULE_VERSION = 2;

/**
 * Fixed-format boundary marker text, without the comment delimiters: closing
 * slash, nonce, rule, route sha256, start, end. The bridge's copy is
 * `preview-dom.ts`'s (tested equal); the old `morph:s ` format is not read.
 */
export const ASTRO_PREVIEW_BOUNDARY_MARKER =
  /^(\/?)morph:s2 ([0-9a-f]{16}):(\d{1,3}):([0-9a-f]{64}):(\d{1,6}):(\d{1,6})$/;

/**
 * One boundary id, the marker text after `morph:s2 ` (and the
 * `previewBoundary.marker` the bridge reports). `src` is the sha256 of the
 * route file's UTF-8 text; `start`/`end` the component element's UTF-16
 * offsets in it.
 */
export type AstroInstanceIdentity = Readonly<{
  nonce: string;
  rule: number;
  src: string;
  start: number;
  end: number;
}>;

/**
 * The id grammar, canonical numbers only (the plugin never writes a leading
 * zero), so one identity has one spelling.
 */
const ASTRO_INSTANCE_IDENTITY =
  /^([0-9a-f]{16}):(0|[1-9]\d{0,2}):([0-9a-f]{64}):(0|[1-9]\d{0,5}):(0|[1-9]\d{0,5})$/;

/**
 * The identity a boundary id names, or null for anything else: a v1 id
 * (`<nonce>:<8 hex>:<n>`), a malformed one, or an empty range.
 */
export function parseAstroInstanceIdentity(
  id: string | null | undefined,
): AstroInstanceIdentity | null {
  if (typeof id !== "string") return null;
  const match = ASTRO_INSTANCE_IDENTITY.exec(id);
  if (!match) return null;
  const start = Number(match[4]);
  const end = Number(match[5]);
  if (end <= start) return null;
  return {
    nonce: match[1]!,
    rule: Number(match[2]),
    src: match[3]!,
    start,
    end,
  };
}

export function formatAstroInstanceIdentity(
  identity: AstroInstanceIdentity,
): string {
  return `${identity.nonce}:${identity.rule}:${identity.src}:${identity.start}:${identity.end}`;
}

/**
 * The module the alias import names: the runtime entry the compiler's own
 * output imports `Fragment` and its render helpers from. Astro's compile sets
 * it as the compiler's `internalURL` (astro/dist/core/compile/compile.js:
 * `internalURL: "astro/compiler-runtime"`, Astro 7.3.5), an export of the
 * `astro` package. It is not a documented public API, but every compiled
 * `.astro` page already depends on it, so a toolchain without it fails on
 * every page, not only on the markers. `astro/runtime/server/index.js`, used
 * before, resolved to a second pre-bundled entry of the same runtime.
 */
export const ASTRO_COMPILER_RUNTIME_MODULE = "astro/compiler-runtime";

/** The reserved local name the markers render through. */
export function astroPreviewBoundaryAlias(nonce: string): string {
  return `MorphBoundary$${nonce}`;
}

/**
 * The version of one source file as the preview transformed it: FNV-1a over
 * UTF-16 code units. The editor computes it over the file it would open, and
 * refuses a location from any other version. Emitted into the plugin with
 * `toString()`, so the container and the editor run the same function.
 */
export function astroPreviewSourceHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The value names bound at the top level of a frontmatter program, once per
 * declaration (so a name declared twice is listed twice): value import locals
 * (not `import type X` or `import { type X }`),
 * `var`/`let`/`const` patterns, function, class and enum declarations, and
 * `import x = require()`. Reads compiler-rs's ESTree and Babel alike.
 *
 * Self-contained: emitted into the plugin with `toString()`.
 */
export function astroTopLevelBindingNames(body: readonly unknown[]): string[] {
  const names: string[] = [];
  type Node = { type?: string; [key: string]: unknown } | null | undefined;
  const pattern = (node: Node): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "Identifier") {
      if (typeof node.name === "string") names.push(node.name);
    } else if (node.type === "ObjectPattern") {
      for (const property of (node.properties as Node[]) ?? []) {
        if (!property) continue;
        pattern(
          (property.type === "RestElement"
            ? property.argument
            : property.value) as Node,
        );
      }
    } else if (node.type === "ArrayPattern") {
      for (const element of (node.elements as Node[]) ?? []) pattern(element);
    } else if (node.type === "RestElement") {
      pattern(node.argument as Node);
    } else if (node.type === "AssignmentPattern") {
      pattern(node.left as Node);
    }
  };
  const declaration = (node: Node): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "VariableDeclaration") {
      for (const declarator of (node.declarations as Node[]) ?? []) {
        if (declarator) pattern(declarator.id as Node);
      }
    } else if (
      node.type === "FunctionDeclaration" ||
      node.type === "ClassDeclaration" ||
      node.type === "TSEnumDeclaration" ||
      node.type === "TSImportEqualsDeclaration"
    ) {
      pattern(node.id as Node);
    }
  };
  for (const statement of body as Node[]) {
    if (!statement || typeof statement !== "object") continue;
    if (statement.type === "ImportDeclaration") {
      // A type-only import binds no value: `import type Fragment` leaves
      // the built-in `<Fragment>` built in.
      if (statement.importKind === "type") continue;
      for (const specifier of (statement.specifiers as Node[]) ?? []) {
        if (specifier && specifier.importKind !== "type") {
          pattern(specifier.local as Node);
        }
      }
    } else if (
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration"
    ) {
      declaration(statement.declaration as Node);
    } else {
      declaration(statement);
    }
  }
  return names;
}

/**
 * The largest offset a marker can carry (six digits). A candidate ending
 * beyond it gets no marker, so Core treats it as unmarked.
 */
export const ASTRO_BOUNDARY_MAX_OFFSET = 999_999;

/** One template element as the boundary rule reads it. */
export type AstroBoundaryElement = Readonly<{
  start: number;
  end: number;
  /** The opening tag's name as source text: `Hero`, `UI.Badge`, `div`. */
  tag: string;
  /** Whether the element has a `slot` attribute. */
  slotted: boolean;
}>;

/**
 * Boundary candidate rule v2 (design v2 §10), the one rule the plugin and
 * Core apply, in element order, no ordinal:
 *
 * - a component element: a member tag (`UI.Badge`) or a capitalised
 *   identifier; not a namespaced tag, not `<>`;
 * - without a `slot` attribute (its content renders inside another
 *   component; Astro v1 profile limit);
 * - `Fragment` only while the frontmatter binds that name at its top level
 *   (`boundNames`): unbound, it is Astro's built-in and no candidate; bound,
 *   it is the author's component like any other (D90-5, Q5).
 *
 * Self-contained: emitted into the plugin with `toString()`.
 */
export function astroBoundaryCandidates(
  elements: readonly AstroBoundaryElement[],
  boundNames: readonly string[],
): { start: number; end: number }[] {
  const fragmentBound = boundNames.includes("Fragment");
  const candidates: { start: number; end: number }[] = [];
  for (const element of elements) {
    const tag = element.tag;
    if (element.slotted || tag.includes(":")) continue;
    if (!(tag.includes(".") || /^[A-Z]/.test(tag))) continue;
    if (tag === "Fragment" && !fragmentBound) continue;
    candidates.push({ start: element.start, end: element.end });
  }
  return candidates;
}

/**
 * This preview's marker nonce, derived from the build id so the workspace
 * fingerprint does not change between two plans of the same preview.
 */
export function astroPreviewMarkerNonce(buildId: string): string {
  // Two FNV-1a passes with different offsets: 64 bits of disambiguation.
  const fnv = (text: string, offset: number) => {
    let hash = offset >>> 0;
    for (let index = 0; index < text.length; index++) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  };
  return `${fnv(`morph-preview:${buildId}`, 0x811c9dc5)}${fnv(`marker:${buildId}`, 0x050c5d1f)}`;
}

/**
 * The Vite plugin, as source text for the preview integration. Runs in the
 * container with the workspace's toolchain; `fs`, `path`, `crypto` (Node's),
 * `workspaceRoot` and `loadMagicString` (returns the `magic-string` class as
 * the `astro` package resolves it) are defined by the integration around it.
 *
 * MagicString is loaded when the dev server starts (`buildStart`) and before
 * the first annotation, outside the error handling that leaves a file
 * unannotated: if it cannot be loaded the preview fails with
 * `ASTRO_PREVIEW_LOCATE_NO_SOURCE_MAP`, never runs without a map.
 */
/**
 * The names a frontmatter imports from packages, Astro's own modules
 * included. A path of the project's own says so; an alias this cannot tell
 * from a package's name is taken for one, which changes nothing: the elements
 * of a project's component have positions of their own. Self-contained: it
 * travels as source.
 */
export function astroPackageBindingNames(
  body: readonly unknown[],
): ReadonlySet<string> {
  type Import = {
    type?: string;
    source?: { value?: unknown };
    specifiers?: { local?: { name?: string } }[];
  };
  const names = new Set<string>();
  for (const statement of body as Import[]) {
    const from = statement?.source?.value;
    if (
      statement?.type !== "ImportDeclaration" ||
      typeof from !== "string" ||
      /^(?:[./#]|[@~]\/|src\/|astro:transitions)/.test(from)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.local?.name) names.add(specifier.local.name);
    }
  }
  return names;
}

export function astroPreviewLocatePluginSource(
  nonce: string,
  options: Readonly<{
    /** A site rendered without the Cloudflare adapter. */
    staticSite?: boolean;
    /**
     * The registered toolchain whose parser Core reads this site with, for an
     * Astro minor that has none of its own: positions must come from the same
     * one. Only this annotation uses it, never the site's own compile.
     */
    parserRoot?: string;
  }> = {},
): string {
  if (!/^[0-9a-f]{16}$/.test(nonce)) throw new Error("Invalid marker nonce.");
  return `(() => {
  let MagicString = null;
  const requireMagicString = () => {
    if (MagicString) return MagicString;
    let loaded;
    try {
      loaded = loadMagicString();
    } catch (error) {
      throw new Error("ASTRO_PREVIEW_LOCATE_NO_SOURCE_MAP: magic-string could not be loaded through the astro package, so the preview locate plugin cannot map its edits: " + (error instanceof Error ? error.message : String(error)));
    }
    if (typeof loaded !== "function") {
      throw new Error("ASTRO_PREVIEW_LOCATE_NO_SOURCE_MAP: magic-string, loaded through the astro package, exports no MagicString class.");
    }
    MagicString = loaded;
    return MagicString;
  };
  const NONCE = ${JSON.stringify(nonce)};
  const RULE = ${ASTRO_BOUNDARY_RULE_VERSION};
  const ALIAS = ${JSON.stringify(astroPreviewBoundaryAlias(nonce))};
  const ALIAS_IMPORT = "import { Fragment as " + ALIAS + " } from " + ${JSON.stringify(JSON.stringify(ASTRO_COMPILER_RUNTIME_MODULE))} + ";";
  const MAX_OFFSET = ${ASTRO_BOUNDARY_MAX_OFFSET};
  const RESERVED_ATTRIBUTES = new Set(["data-morph-loc", "data-morph-loc-v", "data-morph-loc-s"]);
  const SKIPPED_ELEMENTS = new Set(["script", "style", "slot", "head"]);
  const fnv32 = ${astroPreviewSourceHash.toString()};
  const topLevelBindingNames = ${astroTopLevelBindingNames.toString()};
  const textTagNames = ${astroTextTagNames.toString()};
  const packageBindingNames = ${astroPackageBindingNames.toString()};
  const boundaryCandidates = ${astroBoundaryCandidates.toString()};
  const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
  const lineStarts = (source) => {
    const starts = [0];
    for (let index = 0; index < source.length; index++) {
      if (source.charCodeAt(index) === 10) starts.push(index + 1);
    }
    return starts;
  };
  const lineColumn = (starts, offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: offset - starts[low] + 1 };
  };
  const elementName = (node) => {
    const name = node.openingElement && node.openingElement.name;
    if (!name) return null;
    if (name.type === "JSXIdentifier") return name.name;
    if (name.type === "JSXMemberExpression") return "member";
    return null;
  };
  const attributeNamed = (node, wanted) =>
    (node.openingElement.attributes || []).find(
      (attribute) =>
        attribute.type === "JSXAttribute" &&
        attribute.name &&
        (attribute.name.name === wanted ||
          (attribute.name.type === "JSXNamespacedName" &&
            attribute.name.namespace.name + ":" + attribute.name.name.name === wanted)),
    );
  // Where Morph's frontmatter lines go: on their own lines before the closing
  // fence, or, without a frontmatter, in a new one at the top. Null when the
  // compiler's frontmatter range does not end in a fence.
  const frontmatterPlace = (ast, source) => {
    const frontmatter = ast.frontmatter;
    if (!frontmatter || !(frontmatter.end > 0)) return { at: 0, open: true, lineBreak: "" };
    const at = frontmatter.end - 3;
    if (source.slice(at, frontmatter.end) !== "---") return null;
    return { at, open: false, lineBreak: source[at - 1] === "\\n" ? "" : "\\n" };
  };
  const frontmatterEdit = (place, lines) =>
    place.open
      ? { at: 0, end: 0, order: -1, text: "---\\n" + lines.join("\\n") + "\\n---\\n" }
      : { at: place.at, end: place.at, order: -1, text: place.lineBreak + lines.join("\\n") + "\\n" };

  // D3 Hide (category D2 design §2.4): Core's plan of guarded mounts, a
  // generated workspace file. A page file it lists gets, in this same pass,
  // its guards (only on the exact text Core planned them on) and a check
  // that throws when the page's Document hides any section not guarded here.
  // A plan that is missing or malformed, or a listed page this pass cannot
  // transform, fails the response: a hidden section never renders.
  const HIDE_PLAN_PATH = ${JSON.stringify(ASTRO_HIDE_PREVIEW_PLAN_PATH)};
  const HIDE_VERSION = ${JSON.stringify(ASTRO_HIDE_GUARD_VERSION)};
  const GATE = "MorphGate$" + NONCE;
  const GATE_PAGE = "MorphGatePage$" + NONCE;
  const GATE_ROUTE = "MorphGateRoute$" + NONCE;
  const GATE_READ = "MorphGateRead$" + NONCE;
  const GATE_SDK = "@morph/sdk/astro";
  const HIDE_FAILED = "ASTRO_PREVIEW_HIDE_GUARD_FAILED: ";
  const hideFailure = (detail) => new Error(HIDE_FAILED + detail);
  const isOffset = (value) => Number.isSafeInteger(value) && value >= 0;
  const validHidePage = (page) =>
    Boolean(page) && typeof page === "object" &&
    typeof page.path === "string" && page.path.startsWith("src/pages/") &&
    typeof page.routePath === "string" && /^\\/[^\\[\\]\\n\\r]*$/.test(page.routePath) &&
    Array.isArray(page.sites) &&
    (page.sites.length === 0
      ? page.sha256 === null && page.frontmatterEnd === null
      : typeof page.sha256 === "string" && /^[0-9a-f]{64}$/.test(page.sha256) && isOffset(page.frontmatterEnd)) &&
    page.sites.every(
      (site) =>
        Boolean(site) && typeof site === "object" && isOffset(site.start) && isOffset(site.end) &&
        site.end > site.start && typeof site.slot === "string" && site.slot.length > 0,
    );
  const readHidePlan = async () => {
    let text;
    try {
      text = await fs.promises.readFile(path.join(workspaceRoot, HIDE_PLAN_PATH), "utf8");
    } catch {
      throw hideFailure("the Live Preview has no Hide plan (" + HIDE_PLAN_PATH + ")");
    }
    let plan = null;
    try {
      plan = JSON.parse(text);
    } catch {}
    const valid =
      Boolean(plan) && typeof plan === "object" && plan.version === HIDE_VERSION &&
      Array.isArray(plan.pages) && plan.pages.every(validHidePage) &&
      new Set(plan.pages.map((page) => page.path)).size === plan.pages.length &&
      Boolean(plan.sources) && typeof plan.sources === "object" && !Array.isArray(plan.sources) &&
      Object.entries(plan.sources).every(
        ([file, digest]) => file.startsWith("src/") && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest),
      );
    if (!valid) throw hideFailure("the Live Preview's Hide plan (" + HIDE_PLAN_PATH + ") is malformed");
    return plan;
  };

  // The annotated copy and the source map of its edits back to the file
  // \`sourceId\` names, or null for a file the compiler cannot parse. \`hide\`
  // is the file's entry in the Hide plan, or null. \`uncovered\` is null for a
  // file the plan was made of, else every route path the plan lists.
  async function annotate(parse, source, relativePath, sourceId, hide, uncovered, resolve) {
    const { ast, diagnostics } = parse(source);
    if ((diagnostics || []).some((diagnostic) => diagnostic.severity === "error" || diagnostic.severity === 1)) {
      return null;
    }
    const starts = lineStarts(source);
    const sourceHash = fnv32(source);
    const sourceDigest = sha256(source);
    const location = JSON.stringify(relativePath).slice(1, -1).replace(/"/g, "&quot;");
    const boundNames = topLevelBindingNames(
      (ast.frontmatter && ast.frontmatter.program && ast.frontmatter.program.body) || [],
    );
    const fragmentBound = boundNames.includes("Fragment");
    // The author's own Fragment is a component; the built-in one keeps being
    // located like a host element, as before.
    const isComponent = (name) =>
      name === "member" || (name !== null && /^[A-Z]/.test(name) && (name !== "Fragment" || fragmentBound));
    const packaged = packageBindingNames(
      (ast.frontmatter && ast.frontmatter.program && ast.frontmatter.program.body) || [],
    );
    // A Tag that is a constant "h2" draws an element of this file.
    const textTags = new Set(
      textTagNames((ast.frontmatter && ast.frontmatter.program && ast.frontmatter.program.body) || []),
    );
    const edits = [];
    const local = new Set();
    for (const statement of ast.frontmatter?.program?.body ?? []) {
      if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
      const specifier = statement.source.value;
      // Ask the active Vite pipeline (including Astro's ts/jsconfig resolver).
      // Resolution is only a label hint. Never change package use or Hide markers.
      if (!/^(?:[./#]|[@~]\\/|src\\/)/.test(specifier)) {
        if (!resolve || !statement.specifiers.some(s => packaged.has(s.local.name))) continue;
        try {
          const resolved = await resolve(specifier, sourceId, { skipSelf: true });
          if (!resolved || resolved.external || !path.isAbsolute(resolved.id)) continue;
          const parts = path.relative(workspaceRoot, resolved.id.split("?")[0]).split(path.sep);
          if (parts[0] !== "src" || parts.includes("node_modules")) continue;
        } catch { continue; }
      }
      for (const spec of statement.specifiers) if (spec.importKind !== "type") local.add(spec.local.name);
    }
    const components = [];
    const uses = [];
    const visit = (node, inChildren, insideHead) => {
      if (Array.isArray(node)) {
        for (const child of node) visit(child, inChildren, insideHead);
        return;
      }
      if (!node || typeof node !== "object") return;
      let childHead = insideHead;
      if (node.type === "JSXElement") {
        const name = elementName(node);
        if (name === "head") childHead = true;
        if (isComponent(name)) {
          const tagNode = node.openingElement.name;
          components.push({
            start: node.start,
            end: node.end,
            tag: name === "member" ? source.slice(tagNode.start, tagNode.end) : name,
            slotted: Boolean(attributeNamed(node, "slot")),
            inChildren,
          });
          let owner = tagNode;
          while (owner.type === "JSXMemberExpression") owner = owner.object;
          if (packaged.has(owner.name) && !insideHead && !attributeNamed(node, "slot")) {
            uses.push({ start: node.start, end: node.end, inChildren });
          }
          if (local.has(owner.name) && !insideHead && !attributeNamed(node, "slot") && !relativePath.includes("--")) {
            const label = components[components.length - 1].tag;
            if (/^[a-zA-Z_$][a-zA-Z0-9_$.]*$/.test(label))
              uses.push({ start: node.start, end: node.end, inChildren, label });
          }
        }
        if (
          name && name !== "member" && !insideHead &&
          (isComponent(name) ? textTags.has(name) : !SKIPPED_ELEMENTS.has(name))
        ) {
          for (const attribute of node.openingElement.attributes || []) {
            if (attribute.type === "JSXAttribute" && attribute.name && RESERVED_ATTRIBUTES.has(attribute.name.name)) {
              let from = attribute.start;
              while (from > 0 && /\\s/.test(source[from - 1])) from--;
              // Applied before the insertion at the same offset (the tag
              // name's end), which would otherwise be the text it removes.
              edits.push({ at: from, end: attribute.end, order: 4, text: "" });
            }
          }
          const { line, column } = lineColumn(starts, node.openingElement.start);
          edits.push({
            at: node.openingElement.name.end,
            end: node.openingElement.name.end,
            order: 3,
            text:
              ' data-morph-loc="' + location + ":" + line + ":" + column +
              '" data-morph-loc-v="' + sourceHash + '" data-morph-loc-s="' + sourceDigest + '"',
          });
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "frontmatter" || !value || typeof value !== "object") continue;
        visit(value, key === "children", childHead);
      }
    };
    visit(ast.body, true, false);
    const place = relativePath.startsWith("src/pages/") ? frontmatterPlace(ast, source) : null;
    // Each marked boundary's id, by its source range.
    const ids = new Map();
    if (place && components.length > 0 && !source.includes(ALIAS)) {
      const wanted = new Set(boundaryCandidates(components, boundNames).map((range) => range.start + ":" + range.end));
      for (const component of components) {
        if (!wanted.has(component.start + ":" + component.end) || component.end > MAX_OFFSET) continue;
        const id = NONCE + ":" + RULE + ":" + sourceDigest + ":" + component.start + ":" + component.end;
        const open = "<" + ALIAS + ' set:html={"<!--morph:s2 ' + id + '-->"} />';
        const close = "<" + ALIAS + ' set:html={"<!--/morph:s2 ' + id + '-->"} />';
        edits.push({ at: component.start, end: component.start, order: 1, text: component.inChildren ? open : "<>" + open });
        edits.push({ at: component.end, end: component.end, order: 0, text: component.inChildren ? close : close + "</>" });
        ids.set(component.start + ":" + component.end, id);
      }
    }
    // Inside the boundary a use may have, so that one stays around it.
    const usePlace = uses.length > 0 && !source.includes(ALIAS) ? place || frontmatterPlace(ast, source) : null;
    if (usePlace) {
      for (const use of uses) {
        const { line, column } = lineColumn(starts, use.start);
        const at = relativePath + ":" + line + ":" + column;
        const comment = (text) => "<" + ALIAS + " set:html={" + JSON.stringify("<!--" + text + "-->") + "} />";
        const nested = use.inChildren || ids.has(use.start + ":" + use.end);
        const layer = "morph:c " + use.label + " " + at + " " + sourceHash + " " + NONCE;
        const open = use.label ? comment(layer) : comment("morph:u " + at + " " + sourceHash + " " + sourceDigest);
        const close = use.label ? comment("/" + layer) : comment("/morph:u " + at);
        edits.push({ at: use.start, end: use.start, order: use.label ? 3 : 2, text: nested ? open : "<>" + open });
        edits.push({ at: use.end, end: use.end, order: use.label ? -2 : -1, text: nested ? close : close + "</>" });
      }
    }
    const lines = ids.size > 0 || usePlace ? [ALIAS_IMPORT] : [];
    // Where the gate's lines go: a page's frontmatter, or, for a component
    // the plan does not cover, its own (a new one when it has none).
    const gatePlace = hide || uncovered ? place || frontmatterPlace(ast, source) : null;
    if (hide || uncovered) {
      if (!gatePlace) throw hideFailure(relativePath + " has no frontmatter its Hide check can be added to");
      if (source.includes(GATE)) throw hideFailure(relativePath + " already uses the name " + GATE);
      lines.push("import { morph as " + GATE + " } from " + JSON.stringify(GATE_SDK) + ";");
    }
    if (uncovered) {
      // Codex D2 diff review, finding 7 (third): text the plan was not made
      // of (another tab's sync, a file added since) was never judged as a
      // reader of any page. While any Document the plan lists, or this
      // address's own, hides a section, it is not served.
      lines.push(
        "for (const " + GATE_ROUTE + " of [..." + JSON.stringify(uncovered) + ", Astro.url.pathname]) {",
        "  const " + GATE_READ + " = await " + GATE + ".pages.get(" + GATE_ROUTE + ");",
        "  if (!Array.isArray(" + GATE_READ + "._hidden) || " + GATE_READ + "._hidden.length > 0) throw new Error(" +
          JSON.stringify("ASTRO_PREVIEW_HIDE_UNGUARDED: " + relativePath + " is not the text this Live Preview's Hide plan was made of, and a section is hidden on ") +
          " + " + GATE_ROUTE + ");",
        "}",
      );
    }
    if (hide) {
      const frontmatterEnd = ast.frontmatter && ast.frontmatter.end > 0 ? ast.frontmatter.end : null;
      // Guards only on the text Core planned them on, each the whole of one
      // mount this parse finds where Core's did, at a template child
      // position, none overlapping. Anything else guards nothing on the
      // page, and the check below fails it while a section is hidden.
      let guarded = [];
      if (!uncovered && hide.sites.length > 0 && hide.sha256 === sourceDigest && hide.frontmatterEnd === frontmatterEnd) {
        let previousEnd = frontmatterEnd;
        for (const site of [...hide.sites].sort((a, b) => a.start - b.start)) {
          const mount = components.find((component) => component.start === site.start && component.end === site.end);
          if (!mount || !mount.inChildren || site.start < previousEnd) {
            guarded = [];
            break;
          }
          previousEnd = site.end;
          guarded.push(site);
        }
      }
      // {hidden ? <h2 marker> : (<>…the mount and its boundary…</>)}: while
      // hidden the mount's expression is never evaluated. The h2 marker,
      // only where the mount has a boundary, names the same instance.
      for (const site of guarded) {
        const id = ids.get(site.start + ":" + site.end);
        const shown = id ? "<" + ALIAS + ' set:html={"<!--morph:h2 ' + id + '-->"} />' : "null";
        edits.push({
          at: site.start,
          end: site.start,
          order: 0.75,
          text: "{" + GATE + ".pages.isHidden(" + GATE_PAGE + ", " + JSON.stringify(site.slot) + ") ? " + shown + " : (<>",
        });
        edits.push({ at: site.end, end: site.end, order: 0.25, text: "</>)}" });
      }
      const slots = [...new Set(guarded.map((site) => site.slot))].sort();
      lines.push(
        "const " + GATE_PAGE + " = await " + GATE + ".pages.get(" + JSON.stringify(hide.routePath) + ");",
        "if (!Array.isArray(" + GATE_PAGE + "._hidden) || " + GATE_PAGE + "._hidden.some((id) => !" +
          JSON.stringify(slots) + ".includes(id))) throw new Error(" +
          JSON.stringify("ASTRO_PREVIEW_HIDE_UNGUARDED: a section hidden on " + hide.routePath + " has no guard in " + relativePath + " in this Live Preview") +
          ");",
      );
    }
    ${options.staticSite ? `// Astro 6 hoists late imports with incorrect offsets after some statements.
    // Insert only generated imports first. Keep executable Hide checks in order.
    if (lines.length && !(place || gatePlace || usePlace).open) {
      const opening = /^(?:\\uFEFF)?---[ \\t]*\\r?\\n/.exec(source);
      if (!opening) throw hideFailure(relativePath + " has no opening frontmatter fence");
      const imports = [];
      while (lines[0]?.startsWith("import ")) imports.push(lines.shift());
      const at = opening[0].length;
      if (imports.length) edits.push({ at, end: at, order: -2, text: imports.join("\\n") + "\\n" });
    }` : ""}
    if (lines.length > 0) edits.push(frontmatterEdit(place || gatePlace || usePlace, lines));
    // Every edit is on the unmodified source's offsets, applied through one
    // MagicString so its map follows each of them. Removals first; then, at
    // one offset, insertions in ascending order, each appended after the
    // last: the frontmatter lines (order -1), a closing marker (0), a Hide
    // guard's end (0.25), a Hide guard's start (0.75), an opening marker (1),
    // a location (3), which reads ...A<close>)}{…(<open>B...; without Hide,
    // the text the descending string splice before it produced byte for byte.
    const text = new MagicString(source);
    for (const edit of edits) if (edit.end > edit.at) text.remove(edit.at, edit.end);
    const inserts = edits.filter((edit) => edit.text !== "").sort((a, b) => a.at - b.at || a.order - b.order);
    for (const edit of inserts) text.appendLeft(edit.at, edit.text);
    return {
      code: text.toString(),
      map: text.generateMap({ hires: true, source: sourceId, includeContent: true }),
    };
  }

  let compiler = null;
  return {
    name: "morph:astro-preview-locate",
    enforce: "pre",
    buildStart() {
      requireMagicString();
    },
    async load(id) {
      if (id.includes("?") || !id.endsWith(".astro")) return null;
      const relative = path.relative(workspaceRoot, id);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
      const segments = relative.split(path.sep);
      if (segments[0] !== "src" || segments.includes("node_modules")) return null;
      requireMagicString();
      const relativePath = segments.join("/");
      // A new plan reloads the file, even when its own text is unchanged:
      // its coverage, and a page's guards, are the plan's.
      if (this && typeof this.addWatchFile === "function") {
        this.addWatchFile(path.join(workspaceRoot, HIDE_PLAN_PATH));
      }
      const plan = await readHidePlan();
      const hide = relativePath.startsWith("src/pages/")
        ? (plan.pages.find((page) => page.path === relativePath) ?? null)
        : null;
      let source;
      try {
        source = await fs.promises.readFile(id, "utf8");
      } catch {
        return null;
      }
      // Checked only where a Document could be hidden: a plan listing no
      // page has none Core would hide.
      const uncovered =
        plan.pages.length > 0 && plan.sources[relativePath] !== sha256(source)
          ? [...new Set(plan.pages.map((page) => page.routePath))].sort()
          : null;
      try {
        compiler ??= ${
          options.parserRoot
            ? `createRequire(${JSON.stringify(options.parserRoot + "/package.json")})("@astrojs/compiler-rs")`
            : options.staticSite
              ? `createRequire(createRequire(path.join(workspaceRoot, "package.json")).resolve("astro/package.json"))("@astrojs/compiler-rs")`
              : 'await import("@astrojs/compiler-rs")'
        };
        // { code, map }: Vite starts the module's map chain with this map,
        // so Astro's compile map composes onto the author's file.
        const annotated = await annotate(compiler.parse, source, relativePath, id, hide, uncovered, this?.resolve?.bind(this));
        if (annotated === null && (hide || uncovered)) {
          throw hideFailure(relativePath + " could not be parsed, so its Hide check cannot be added");
        }
        return annotated;
      } catch (error) {
        // A page the Hide plan lists, or a file it does not cover, is never
        // served without its check.
        if (hide || uncovered) {
          throw error instanceof Error && error.message.startsWith(HIDE_FAILED)
            ? error
            : hideFailure(relativePath + ": " + (error instanceof Error ? error.message : String(error)));
        }
        // The preview still runs unannotated; Astro reports its own errors.
        return null;
      }
    },
  };
})()`;
}
