/**
 * D3 (M3b) Hide on Astro: whether Core can prove that guarding one mount
 * removes a section from an `.astro` page (category D2 design §2.1, with the
 * Codex review's finding 6). Read-only and conservative: anything it cannot
 * prove is refused with the shared `HideRefusalReason`, never assumed safe.
 *
 * Supported only if all hold:
 * 1. exactly one instance of the route's B1 analysis renders the section
 *    (`section === S` or `S` among its spread slots), in the route file, with
 *    no untraced spread, and the analysis has no diagnostics;
 * 2. that instance is one template child (of the template root, an element
 *    or a component's default slot), not inside a function (a `.map`), not a
 *    prop value, and neither it nor an ancestor is `server:defer`;
 * 3. in the route module, the page object (`const P = await
 *    morph.pages.get("<this route>")`, `morph` from `@morph/sdk/astro`) is
 *    only destructured (`const { S } = P`, no rest, no default) or read by a
 *    non-computed member (`P.K`) that is never `P._hidden`, never assigned,
 *    and, for `K === S`, only inside the mount; every name the section's
 *    value is bound to is used only inside the mount (`early-computation`);
 *    the alias is used only for `pages.get("<literal>")` and the reads of
 *    other kinds (layouts, products);
 * 4. no other file in the whole Theme can read this route's Document: a
 *    non-page module or a non-`.astro` module that names `@morph/sdk` or the
 *    content endpoint is refused, and another page may only call
 *    `pages.get` with a literal path that is not this route. This covers
 *    readers outside the route's import graph (finding 6, second half).
 *
 * The guard itself never reads the author's page object
 * (`astro-hide-guard.ts`), so a write to it cannot clear the hidden flag.
 */
import type { AstroRouteReading } from "../source-language/astro-route-bindings";
import { normalizeThemeSourcePath } from "./theme-content-binding";
import type { HideRefusalReason } from "./theme-hide-capability";
import { ASTRO_TRUSTED_MORPH_SOURCE } from "./theme-content-provenance";

type AnyNode = any;

/** `morph.pages.get()`'s path as the analysis compares it: no trailing slash. */
const normalizePagePath = (path: string): string =>
  path.replace(/\/+$/, "") || "/";


export type AstroHideSite = Readonly<{
  routeFile: string;
  routePath: string;
  start: number;
  end: number;
  slot: string;
}>;

export type AstroHideCapability =
  | Readonly<{ kind: "supported"; site: AstroHideSite }>
  | Readonly<{ kind: "unsupported"; reason: HideRefusalReason; detail: string }>;

const unsupported = (
  reason: HideRefusalReason,
  detail: string,
): AstroHideCapability => ({ kind: "unsupported", reason, detail });

const SDK_NAME = /@morph\/sdk/;
const CONTENT_ENDPOINT = /_morph\/content|x-morph-content-origin/;
const PAGE_FILE = /^src\/pages\/.+\.astro$/;
const PAGES_WORD = /\bpages\b/g;
const LITERAL_GET = /\bpages\s*\.\s*get\s*\(\s*(["'])([^"'\n\\]*)\1\s*[,)]/g;
const IS_HIDDEN = /\bpages\s*\.\s*isHidden\s*\(/g;

const isFunction = (node: AnyNode) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression" ||
  node?.type === "FunctionDeclaration" ||
  node?.type === "ObjectMethod" ||
  node?.type === "ClassMethod";

const hasServerDefer = (element: AnyNode) =>
  (element?.openingElement?.attributes ?? []).some(
    (attribute: AnyNode) =>
      attribute.type === "JSXAttribute" &&
      attribute.name?.type === "JSXNamespacedName" &&
      attribute.name.namespace?.name === "server" &&
      attribute.name.name?.name === "defer",
  );

type Visit = Readonly<{
  node: AnyNode;
  parent: AnyNode | null;
  key: string | null;
  ancestors: readonly AnyNode[];
}>;

/** Every node under `roots`, once, with its parent, the key it is under and its ancestors. */
function walk(roots: readonly AnyNode[]): Visit[] {
  const out: Visit[] = [];
  const seen = new Set<AnyNode>();
  const visit = (
    node: AnyNode,
    parent: AnyNode | null,
    key: string | null,
    ancestors: AnyNode[],
  ) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent, key, ancestors);
      return;
    }
    if (typeof node.type !== "string") return;
    seen.add(node);
    out.push({ node, parent, key, ancestors });
    const next = [...ancestors, node];
    for (const [childKey, value] of Object.entries(node)) {
      if (
        childKey === "loc" ||
        childKey === "leadingComments" ||
        childKey === "trailingComments" ||
        childKey === "innerComments"
      ) {
        continue;
      }
      if (value && typeof value === "object") visit(value, node, childKey, next);
    }
  };
  for (const root of roots) visit(root, null, null, []);
  return out;
}

/** An identifier that names a binding or reads one (not a property name). */
function isReference(visit: Visit): boolean {
  const { node, parent, key } = visit;
  if (node.type !== "Identifier") return false;
  if (!parent) return true;
  if (
    (parent.type === "MemberExpression" ||
      parent.type === "OptionalMemberExpression") &&
    key === "property" &&
    !parent.computed
  ) {
    return false;
  }
  if (
    (parent.type === "ObjectProperty" || parent.type === "ObjectMethod") &&
    key === "key" &&
    !parent.computed
  ) {
    return false;
  }
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier" ||
    parent.type === "ExportSpecifier"
  ) {
    return false;
  }
  return true;
}

const inside = (node: AnyNode, start: number, end: number) =>
  typeof node?.start === "number" &&
  typeof node?.end === "number" &&
  node.start >= start &&
  node.end <= end;

const isAwaitedGet = (init: AnyNode, morphNames: ReadonlySet<string>) => {
  const call = init?.type === "AwaitExpression" ? init.argument : null;
  const callee = call?.type === "CallExpression" ? call.callee : null;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.name === "get" &&
    callee.object?.type === "MemberExpression" &&
    !callee.object.computed &&
    callee.object.property?.name === "pages" &&
    callee.object.object?.type === "Identifier" &&
    morphNames.has(callee.object.object.name)
      ? call
      : null
  );
};

/**
 * Rule 4: other files that could read this route's Document. Textual and
 * over-approximating: a false refusal is safe, a missed reader is not.
 */
function otherReaders(
  files: readonly Readonly<{ path: string; content: string }>[],
  routeFile: string,
  routePath: string,
): string | null {
  for (const file of files) {
    const path = normalizeThemeSourcePath(file.path);
    if (path === routeFile || !path.startsWith("src/")) continue;
    const reads =
      SDK_NAME.test(file.content) || CONTENT_ENDPOINT.test(file.content);
    if (!reads) continue;
    if (!PAGE_FILE.test(path) || CONTENT_ENDPOINT.test(file.content)) {
      return `${path} reads content itself`;
    }
    const literal = [...file.content.matchAll(LITERAL_GET)];
    const hiddenChecks = file.content.match(IS_HIDDEN)?.length ?? 0;
    const pagesWords = file.content.match(PAGES_WORD)?.length ?? 0;
    if (pagesWords !== literal.length + hiddenChecks) {
      return `${path} reads pages in a way Morph cannot follow`;
    }
    for (const match of literal) {
      if (normalizePagePath(match[2]!) === routePath) {
        return `${path} reads this page's content too`;
      }
    }
  }
  return null;
}

/** Whether Core can hide `sectionId` on the page `reading` read. */
export function classifyAstroHideCapability(args: {
  reading: AstroRouteReading;
  /** The whole source snapshot the reading was made of. */
  files: readonly Readonly<{ path: string; content: string }>[];
  sectionId: string;
}): AstroHideCapability {
  const { reading, sectionId } = args;
  const { routeFile, analysis, projection } = reading.identityInput;
  if (reading.route.dynamic || /[[\]]/.test(reading.route.path)) {
    return unsupported("unsupported-shape", "the page has route parameters");
  }
  const routePath = normalizePagePath(reading.route.path);
  if (analysis.diagnostics.length > 0) {
    return unsupported("source-unconfirmed", analysis.diagnostics.join("; "));
  }
  // Rule 1.
  const mounts = analysis.instances.filter(
    (instance) =>
      instance.section === sectionId || instance.sourceSlots.includes(sectionId),
  );
  if (mounts.length === 0) {
    return unsupported("no-call-site", `nothing on ${routeFile} renders it`);
  }
  if (mounts.length > 1) {
    return unsupported("unguarded-mount", `${mounts.length} mounts render it`);
  }
  const mount = mounts[0]!;
  if (normalizeThemeSourcePath(mount.routeFile) !== routeFile) {
    return unsupported("no-call-site", "its mount is not in the page file");
  }
  if (mount.hasUntracedSpread) {
    return unsupported("untraced-spread", "its mount spreads an untraced value");
  }

  const visits = walk([projection.ast, projection.template]);

  // Rule 2.
  const element = visits.find(
    (visit) =>
      visit.node.type === "JSXElement" &&
      visit.node.start === mount.start &&
      visit.node.end === mount.end,
  );
  if (!element) {
    return unsupported("no-call-site", "its mount is not an element of the template");
  }
  if (
    !element.parent ||
    !(
      element.parent.type === "JSXElement" ||
      element.parent.type === "JSXFragment"
    ) ||
    element.key !== "children"
  ) {
    return unsupported("unsupported-shape", "its mount is not a template child");
  }
  if (element.ancestors.some(isFunction)) {
    return unsupported("unsupported-shape", "its mount is rendered by a function");
  }
  if (
    hasServerDefer(element.node) ||
    element.ancestors.some((ancestor) => hasServerDefer(ancestor))
  ) {
    return unsupported("unsupported-shape", "its mount is a server island");
  }

  // Rule 3: the alias, the page objects of this route, the section's names.
  const morphNames = new Set<string>();
  for (const { node } of visits) {
    if (node.type !== "ImportDeclaration") continue;
    const source = String(node.source?.value ?? "");
    if (!SDK_NAME.test(source)) continue;
    if (source !== ASTRO_TRUSTED_MORPH_SOURCE) {
      return unsupported("unsupported-shape", `the page imports ${source}`);
    }
    for (const specifier of node.specifiers ?? []) {
      if (
        specifier.type !== "ImportSpecifier" ||
        (specifier.imported?.name ?? specifier.imported?.value) !== "morph"
      ) {
        return unsupported("untraced-use", "the page imports the SDK another way");
      }
      morphNames.add(specifier.local.name);
    }
  }
  const pageLocals = new Set<string>();
  const declaringIds = new Set<AnyNode>();
  for (const { node, parent } of visits) {
    if (node.type !== "VariableDeclarator") continue;
    const call = isAwaitedGet(node.init, morphNames);
    if (!call) continue;
    const [arg, ...rest] = call.arguments ?? [];
    if (rest.length > 0 || arg?.type !== "StringLiteral") {
      return unsupported("unsupported-shape", "the page reads a page it does not name");
    }
    if (normalizePagePath(arg.value) !== routePath) continue;
    if (node.id?.type !== "Identifier" || parent?.kind !== "const") {
      return unsupported("unsupported-shape", "the page object is not one const");
    }
    pageLocals.add(node.id.name);
    declaringIds.add(node.id);
  }
  // Every other use of the alias: a call of one of its read methods.
  for (const visit of visits) {
    if (!isReference(visit) || !morphNames.has(visit.node.name)) continue;
    const member = visit.parent;
    const method = visit.ancestors.at(-2);
    const call = visit.ancestors.at(-3);
    const area = member?.property?.name;
    if (
      member?.type !== "MemberExpression" ||
      member.computed ||
      visit.key !== "object" ||
      !["pages", "layouts", "products"].includes(area) ||
      method?.type !== "MemberExpression" ||
      method.computed ||
      call?.type !== "CallExpression" ||
      call.callee !== method ||
      (area === "pages" && method.property?.name !== "get")
    ) {
      return unsupported("untraced-use", "the page uses the SDK another way");
    }
  }
  if (pageLocals.size === 0) {
    return unsupported("no-call-site", "the page does not read its own content");
  }

  const { start, end } = mount;
  const sectionNames = new Set<string>();
  const pattern = (id: AnyNode): string | null => {
    if (id?.type !== "ObjectPattern") return "not a destructuring";
    for (const property of id.properties ?? []) {
      if (property.type !== "ObjectProperty" || property.computed) {
        return "a rest or computed key";
      }
      const key = property.key?.name ?? property.key?.value;
      if (key === "_hidden") return "the hidden list";
      if (property.value?.type !== "Identifier") return "a nested or default pattern";
      if (key === sectionId) {
        sectionNames.add(property.value.name);
        declaringIds.add(property.value);
      } else {
        declaringIds.add(property.value);
      }
    }
    return null;
  };
  for (const visit of visits) {
    if (!isReference(visit) || !pageLocals.has(visit.node.name)) continue;
    if (declaringIds.has(visit.node)) continue;
    const { parent, key } = visit;
    if (parent?.type === "VariableDeclarator" && key === "init") {
      const declaration = visit.ancestors.at(-2);
      if (declaration?.kind !== "const") {
        return unsupported("untraced-use", "the page object is bound with let or var");
      }
      if (parent.id?.type === "Identifier") {
        return unsupported("untraced-use", "the page object is copied");
      }
      const problem = pattern(parent.id);
      if (problem) return unsupported("untraced-use", `the page object is read with ${problem}`);
      continue;
    }
    if (parent?.type === "MemberExpression" && key === "object" && !parent.computed) {
      const property = parent.property?.name;
      const holder = visit.ancestors.at(-2);
      const written =
        (holder?.type === "AssignmentExpression" && holder.left === parent) ||
        (holder?.type === "UpdateExpression" && holder.argument === parent) ||
        (holder?.type === "UnaryExpression" && holder.operator === "delete");
      if (property === "_hidden" || written) {
        return unsupported("untraced-use", "the page's hidden list is read or written");
      }
      if (property !== sectionId) continue;
      if (
        holder?.type === "VariableDeclarator" &&
        holder.init === parent &&
        holder.id?.type === "Identifier" &&
        visit.ancestors.at(-3)?.kind === "const"
      ) {
        sectionNames.add(holder.id.name);
        declaringIds.add(holder.id);
        continue;
      }
      if (!inside(parent, start, end)) {
        return unsupported("early-computation", "the section is used before its mount");
      }
      continue;
    }
    return unsupported("untraced-use", "the page object is passed on");
  }
  for (const visit of visits) {
    if (!isReference(visit) || !sectionNames.has(visit.node.name)) continue;
    if (declaringIds.has(visit.node)) continue;
    if (!inside(visit.node, start, end)) {
      return unsupported("early-computation", "the section is used outside its mount");
    }
  }

  // Rule 4.
  const reader = otherReaders(args.files, routeFile, routePath);
  if (reader) return unsupported("component-reads-content", reader);

  return {
    kind: "supported",
    site: { routeFile, routePath, start, end, slot: sectionId },
  };
}
