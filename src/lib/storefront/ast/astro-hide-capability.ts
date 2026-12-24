/**
 * D3 (M3b) Hide on Astro: whether Core can prove that guarding one mount
 * removes a section from an `.astro` page (category D2 design §2.1, with the
 * Codex review's finding 6). Read-only and conservative: anything it cannot
 * prove is refused with the shared `HideRefusalReason`, never assumed safe.
 *
 * Supported only if all hold:
 * 0. the Theme's Astro config provably keeps the pages in `src/pages/`, the
 *    tree Core plans from (`astroConfigPagesProblem`, Codex D2 diff review
 *    finding 7); otherwise `custom-build`;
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
 *    `pages.get` with a literal path that is not this route, compared by
 *    the content endpoint's own canonical key (query, hash, dot segments,
 *    trailing slash), a literal Core would refuse counting as a reader
 *    (Codex D2 diff review, finding 6). The page's own reads are matched
 *    the same way. This covers
 *    readers outside the route's import graph (finding 6, second half).
 *
 * The guard itself never reads the author's page object
 * (`astro-hide-guard.ts`), so a write to it cannot clear the hidden flag.
 */
import type { AstroRouteReading } from "../source-language/astro-route-bindings";
import { storefrontContentScopedRead } from "../service/storefront-content-read";
import { normalizeRoutePath } from "../theme-template-routes";
import { normalizeThemeSourcePath } from "./theme-content-binding";
import { parseThemeSourceAst } from "./theme-source-ast";
import {
  importsOnlySdkImage,
  withoutSdkImageImports,
} from "./sdk-image-import";
import type { HideRefusalReason } from "./theme-hide-capability";
import {
  ASTRO_TRUSTED_MORPH_SOURCE,
  hasAstroServerDefer,
} from "./theme-content-provenance";

type AnyNode = any;

/**
 * Every content key a `morph.pages.get(path)` literal can be answered for:
 * the scoped read's own canonical key (`storefrontContentScopedRead`: query
 * and hash dropped, dot segments resolved, no trailing slash) and the legacy
 * merged read's (`normalizeRoutePath`). `null` when Core would refuse the
 * read, so the target is not established and a caller must refuse.
 */
function pageReadKeys(path: string): ReadonlySet<string> | null {
  const scoped = storefrontContentScopedRead(
    new URLSearchParams([
      ["scope", "page"],
      ["path", path],
    ]),
  );
  if (scoped === null || scoped === "invalid") return null;
  return new Set([scoped.path, normalizeRoutePath(path)]);
}

/** Whether a read of `path` can be answered with `routePath`'s Document. */
function readsRoute(path: string, routePath: string): boolean | null {
  const keys = pageReadKeys(path);
  if (!keys) return null;
  const route = pageReadKeys(routePath);
  if (!route) return null;
  return [...keys].some((key) => route.has(key));
}

/**
 * The Astro config names Core's proof can read, as the build looks them up
 * (astro-native-build.ts).
 */
const ASTRO_CONFIG_FILE = /^astro\.config\.(mjs|js|ts|mts|cjs|cts)$/;

/**
 * Packages a Theme's Astro config may call while Core can still prove the
 * pages are `src/pages/`: Astro's own config helper, the Cloudflare adapter
 * and Astro's UI framework integrations, none of which moves `srcDir` or
 * injects routes. A call of anything else (another integration can
 * `updateConfig({ srcDir })` or `injectRoute`) is unproven.
 */
const PLAIN_ASTRO_CONFIG_PACKAGES: ReadonlySet<string> = new Set([
  "@astrojs/cloudflare",
  "@astrojs/react",
  "@astrojs/vue",
  "@astrojs/svelte",
  "@astrojs/preact",
  "@astrojs/solid-js",
]);

/**
 * Plain data, or a call of a plain package's export with plain data: what
 * an option of a plain Astro config may be.
 */
function isPlainConfigValue(node: AnyNode, calls: ReadonlySet<string>): boolean {
  switch (node?.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
      return true;
    case "ArrayExpression":
      return (node.elements ?? []).every((element: AnyNode) =>
        isPlainConfigValue(element, calls),
      );
    case "ObjectExpression":
      return (node.properties ?? []).every(
        (property: AnyNode) =>
          property.type === "ObjectProperty" &&
          !property.computed &&
          (property.key?.type === "Identifier" ||
            property.key?.type === "StringLiteral") &&
          isPlainConfigValue(property.value, calls),
      );
    case "CallExpression":
      return (
        node.callee?.type === "Identifier" &&
        calls.has(node.callee.name) &&
        (node.arguments ?? []).every((argument: AnyNode) =>
          isPlainConfigValue(argument, calls),
        )
      );
    default:
      return false;
  }
}

/**
 * Why Core cannot prove the Theme's Astro pages are `src/pages/` (the tree
 * Core's route registry and this proof read), or null when it can.
 *
 * Both Morph wrappers keep the author's config, `srcDir` included
 * (astro-preview-workspace.ts, astro-native-prerender.ts), so a config that
 * moves the pages would serve files Core never planned while Core certifies
 * the original guard (Codex D2 diff review, finding 7). Proven only for no
 * config (Astro's defaults) or exactly one config that is `export default
 * { ... }` or `export default defineConfig({ ... })` of plain data and calls
 * of the plain packages above, with no `srcDir` key.
 */
export function astroConfigPagesProblem(
  files: readonly Readonly<{ path: string; content: string }>[],
): string | null {
  const configs = files.filter((file) =>
    ASTRO_CONFIG_FILE.test(normalizeThemeSourcePath(file.path)),
  );
  if (configs.length === 0) return null;
  if (configs.length > 1) {
    return `the Theme has ${configs.length} Astro configs`;
  }
  const config = configs[0]!;
  const name = normalizeThemeSourcePath(config.path);
  const parsed = parseThemeSourceAst(config);
  if (!parsed.ok) return `${name} cannot be read: ${parsed.message}`;
  const calls = new Set<string>();
  const defineConfigs = new Set<string>();
  let options: AnyNode = null;
  for (const statement of parsed.ast.program.body ?? []) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      const source = String(statement.source?.value ?? "");
      if ((statement.specifiers ?? []).length === 0) {
        return `${name} imports ${source} for its effects`;
      }
      for (const specifier of statement.specifiers ?? []) {
        const imported =
          specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : specifier.type === "ImportSpecifier"
              ? specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : specifier.imported.value
              : null;
        if (source === "astro/config" && imported === "defineConfig") {
          defineConfigs.add(specifier.local.name);
        } else if (PLAIN_ASTRO_CONFIG_PACKAGES.has(source) && imported === "default") {
          calls.add(specifier.local.name);
        } else {
          return `${name} imports ${source}, which may change where the pages are`;
        }
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration" && options === null) {
      const declaration = statement.declaration;
      options =
        declaration?.type === "CallExpression" &&
        declaration.callee?.type === "Identifier" &&
        defineConfigs.has(declaration.callee.name) &&
        (declaration.arguments ?? []).length === 1
          ? declaration.arguments[0]
          : declaration;
      if (options?.type !== "ObjectExpression") {
        return `${name} does not export its options as one object`;
      }
      continue;
    }
    return `${name} computes its options in a way Morph cannot read`;
  }
  if (options === null) return `${name} exports no options`;
  for (const property of options.properties ?? []) {
    const key =
      property.type === "ObjectProperty" && !property.computed
        ? (property.key?.name ?? property.key?.value)
        : null;
    if (typeof key !== "string") {
      return `${name} has an option Morph cannot name`;
    }
    if (key === "srcDir") {
      return `${name} sets srcDir, so the pages may not be src/pages/`;
    }
    if (!isPlainConfigValue(property.value, calls)) {
      return `${name} computes its ${key} option`;
    }
  }
  return null;
}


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

const hasServerDefer = hasAstroServerDefer;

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
      SDK_NAME.test(withoutSdkImageImports(file.content)) ||
      CONTENT_ENDPOINT.test(file.content);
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
      const reads = readsRoute(match[2]!, routePath);
      if (reads === null) {
        return `${path} reads a page path Morph cannot resolve (${match[2]})`;
      }
      if (reads) return `${path} reads this page's content too`;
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
  const routePath = normalizeRoutePath(reading.route.path);
  if (pageReadKeys(routePath) === null) {
    return unsupported("unsupported-shape", "the page's path is not one Core reads content for");
  }
  const configProblem = astroConfigPagesProblem(args.files);
  if (configProblem) return unsupported("custom-build", configProblem);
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
    const names = (node.specifiers ?? []).map((specifier: AnyNode) =>
      specifier.type === "ImportSpecifier"
        ? String(specifier.imported?.name ?? specifier.imported?.value)
        : "",
    );
    if (importsOnlySdkImage(source, names)) continue;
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
    const own = readsRoute(arg.value, routePath);
    if (own === null) {
      return unsupported("unsupported-shape", `the page reads a path Morph cannot resolve (${arg.value})`);
    }
    if (!own) continue;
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
