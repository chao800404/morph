/**
 * Two more provenance kinds for an Astro page's template values (collections
 * v1 design §6), beside the section kinds of `theme-content-provenance.ts`:
 *
 * - `collection-field`: the value is provably field `field` of the one
 *   entry of Morph collection `collection` whose slug is the page's route
 *   parameter `param`;
 * - `json-import`: the value is read from a JSON file of the Theme's `src/`,
 *   named by its path;
 * - `unknown`: not traced. Always with a reason.
 *
 * Like the section kinds, this derives editing identity only and grants no
 * write: the server derives it again before a write and checks the
 * collection, the item, the declaration, the value and the source generation
 * itself. It reads the same things the B1 analysis reads (the parser
 * projection of the page, the hand scope oracle, the Theme's import
 * resolver) and follows the same links only: immutable locals, destructuring
 * and member reads.
 *
 * One entry is proven in two spellings, and no other (design §6):
 *
 * (a) the frontmatter reads it by a route parameter:
 *     `getEntry("<name>", Astro.params.<p>)` from `astro:content`, or
 *     `morph.collections.get("<key>", Astro.params.<p>)` from
 *     `@morph/sdk/astro`;
 * (b) `getStaticPaths` returns the direct `.map` of
 *     `getCollection("<name>")` (or `morph.collections.list("<key>")`) whose
 *     callback returns `{ params: { <p>: e.id }, props: { <k>: e } }`
 *     (`e.slug` for the `morph` list), and the page reads `Astro.props.<k>`.
 *
 * An Astro collection name is a Morph collection only where the content
 * config writes `<name>: defineCollection({ loader: morphLoader("<key>") })`
 * (`astroCollectionLoaders` must accept the config as well).
 *
 * A use that could change the entry before it renders (an assignment through
 * any alias, a method call, the value handed to a call or spread onto a
 * component) makes every claim at, under or above that path `unknown`. The
 * same holds for the entries `getStaticPaths` maps, which are the objects
 * the page is given. A list of entries (`cases.map((item) => …)` in the
 * template) is not one entry: nothing of it is claimed.
 *
 * `json-import` is a hint for where to edit, never a write target: a default
 * import that resolves to a `.json` file under `src/`, read through
 * immutable locals, member reads, a `.map` parameter and the props
 * `getStaticPaths` returns.
 */
import {
  ASTRO_CONTENT_CONFIG_PATHS,
  astroCollectionLoaders,
} from "../collections/astro-collection-loaders";
import { isCollectionKey } from "../collections/collection-declaration";
import type { AstroProjection } from "../source-language/astro-source-language";
import { buildHandScopeOracle, type AnyNode, type B1Binding } from "./b1-scope";
import {
  normalizeThemeSourcePath,
  themeImportBase,
} from "./theme-content-binding";
import { parseThemeSourceAst } from "./theme-source-ast";

const ASTRO_CONTENT = "astro:content";
const MORPH_SDK_ASTRO = "@morph/sdk/astro";

export type CollectionEntryBinding = Readonly<{
  /** The Morph collection's key (`src/morph/collections.ts`). */
  collection: string;
  /** The route parameter that is the entry's slug. */
  param: string;
}>;

export type TemplateValueProvenance =
  | Readonly<{
      kind: "collection-field";
      collection: string;
      param: string;
      field: string;
    }>
  | Readonly<{ kind: "json-import"; file: string }>
  | Readonly<{
      kind: "unknown";
      reason: string;
      /**
       * Set when the value is read from a collection or a JSON import and
       * is not traced: what Design says can only be edited in Code. Absent
       * for a value this analysis has nothing to say about (a page field,
       * a local, a call).
       */
      related?: true;
    }>;

export type TemplateValueUse = Readonly<{
  /** The expression's range in the page file. */
  start: number;
  end: number;
  position: "text" | "attribute" | "prop";
  /** The attribute's or prop's name. */
  name?: string;
  value: TemplateValueProvenance;
}>;

export type CollectionEntryAnalysis = Readonly<{
  routeFile: string;
  /**
   * The one entry the page's claims are of; null when it claims none, or
   * fields of more than one.
   */
  entry: CollectionEntryBinding | null;
  /** The fields of `entry` the template provably shows, sorted. */
  fields: readonly string[];
  /** The JSON files the template provably shows values of, sorted. */
  jsonFiles: readonly string[];
  /** Every template expression that is not a literal, in source order. */
  uses: readonly TemplateValueUse[];
}>;

type Shape = "astro" | "morph";

type Origin =
  | Readonly<{ kind: "astro" }>
  | Readonly<{ kind: "props" }>
  | Readonly<{ kind: "params" }>
  | Readonly<{ kind: "param"; name: string }>
  | Readonly<{ kind: "list"; collection: string; shape: Shape }>
  | Readonly<{
      /** One of the entries a list holds: `getStaticPaths`' or a template's. */
      kind: "item";
      collection: string;
      shape: Shape;
      path: readonly string[];
    }>
  | Readonly<{
      kind: "entry";
      collection: string;
      param: string;
      shape: Shape;
      path: readonly string[];
    }>
  | Readonly<{ kind: "json"; file: string }>
  | Readonly<{ kind: "literal" }>
  | Readonly<{ kind: "unknown"; reason: string; related?: true }>;

const unknown = (reason: string): Origin => ({ kind: "unknown", reason });
/** Not traced, and about a collection or a JSON import. */
const untraced = (reason: string): Origin => ({
  kind: "unknown",
  reason,
  related: true,
});

type FunctionNode = Extract<
  AnyNode,
  {
    type:
      "ArrowFunctionExpression" | "FunctionExpression" | "FunctionDeclaration";
  }
>;

function isFunction(node: AnyNode | null | undefined): node is FunctionNode {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  );
}

function unwrap(node: AnyNode | null | undefined): AnyNode | null {
  let current = node ?? null;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "AwaitExpression")
  ) {
    current = (
      current.type === "AwaitExpression" ? current.argument : current.expression
    ) as AnyNode;
  }
  return current;
}

const isWrapper = (node: AnyNode) =>
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSTypeAssertion" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "AwaitExpression";

type MemberNode = Extract<
  AnyNode,
  { type: "MemberExpression" | "OptionalMemberExpression" }
>;

const isMember = (node: AnyNode | null | undefined): node is MemberNode =>
  node?.type === "MemberExpression" ||
  node?.type === "OptionalMemberExpression";

const isCall = (
  node: AnyNode | null | undefined,
): node is Extract<
  AnyNode,
  { type: "CallExpression" | "OptionalCallExpression" }
> => node?.type === "CallExpression" || node?.type === "OptionalCallExpression";

/** A member's key when the source states it: `.name`, `["name"]`, `[0]`. */
function memberKey(member: MemberNode): string | null {
  const property = member.property as AnyNode;
  if (!member.computed) {
    return property.type === "Identifier" ? property.name : null;
  }
  if (property.type === "StringLiteral") return property.value;
  if (property.type === "NumericLiteral") return String(property.value);
  return null;
}

function propertyKey(property: AnyNode): string | null {
  if (
    (property.type !== "ObjectProperty" && property.type !== "ObjectMethod") ||
    property.computed
  ) {
    return null;
  }
  const key = property.key as AnyNode;
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value;
  return null;
}

/** The keys from a binding pattern down to one identifier, or why not. */
function patternPath(
  pattern: AnyNode | null | undefined,
  target: AnyNode,
): { keys: string[] } | { reason: string } | null {
  if (!pattern) return null;
  if (pattern === target) return { keys: [] };
  if (pattern.type === "AssignmentPattern") {
    return patternPath(pattern.left as AnyNode, target)
      ? { reason: "a destructuring default can replace the value" }
      : null;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type === "RestElement") {
        if (patternPath(property.argument as AnyNode, target)) {
          return { reason: "a rest element is a copy, not one value" };
        }
        continue;
      }
      const inner = patternPath(property.value as AnyNode, target);
      if (!inner) continue;
      if ("reason" in inner) return inner;
      const key = propertyKey(property);
      if (key === null) return { reason: "a computed destructuring key" };
      return { keys: [key, ...inner.keys] };
    }
    return null;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (element && patternPath(element as AnyNode, target)) {
        return { reason: "array destructuring is not traced" };
      }
    }
  }
  return null;
}

/** Whether a pattern can hold the value under another name than a plain key. */
function patternIsLoose(pattern: AnyNode | null | undefined): boolean {
  if (!pattern) return false;
  if (pattern.type === "Identifier") return false;
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.some(
      (property) =>
        property.type === "RestElement" ||
        propertyKey(property) === null ||
        patternIsLoose(property.value as AnyNode),
    );
  }
  return true;
}

/**
 * Which Morph collection each Astro collection of the content config is:
 * `<name>: defineCollection({ loader: morphLoader("<key>") })` in the
 * exported `collections`, directly or through one `const`. Empty when the
 * config is absent, unreadable or refused by `astroCollectionLoaders`.
 */
function morphCollectionsByAstroName(
  files: readonly Readonly<{ path: string; content: string }>[],
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const path = ASTRO_CONTENT_CONFIG_PATHS.find((candidate) =>
    files.some((file) => file.path === candidate),
  );
  if (!path || !astroCollectionLoaders(files).ok) return names;
  const parsed = parseThemeSourceAst({
    path,
    content: files.find((file) => file.path === path)!.content,
  });
  if (!parsed.ok) return names;
  const body = parsed.ast.program.body as AnyNode[];
  const importedAs = (source: string, imported: string): Set<string> => {
    const locals = new Set<string>();
    for (const statement of body) {
      if (
        statement.type !== "ImportDeclaration" ||
        statement.importKind === "type" ||
        statement.source.value !== source
      ) {
        continue;
      }
      for (const specifier of statement.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.importKind !== "type" &&
          (specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : specifier.imported.value) === imported
        ) {
          locals.add(specifier.local.name);
        }
      }
    }
    return locals;
  };
  const defines = importedAs(ASTRO_CONTENT, "defineCollection");
  const loaders = importedAs(MORPH_SDK_ASTRO, "morphLoader");
  const morphKeyOf = (expression: AnyNode | null): string | null => {
    const call = unwrap(expression);
    if (
      call?.type !== "CallExpression" ||
      call.callee.type !== "Identifier" ||
      !defines.has(call.callee.name) ||
      call.arguments.length !== 1 ||
      call.arguments[0]!.type !== "ObjectExpression"
    ) {
      return null;
    }
    const properties = call.arguments[0]!.properties;
    if (properties.length !== 1 || propertyKey(properties[0]!) !== "loader") {
      return null;
    }
    const loader = unwrap(
      (properties[0] as Extract<AnyNode, { type: "ObjectProperty" }>)
        .value as AnyNode,
    );
    if (
      loader?.type !== "CallExpression" ||
      loader.callee.type !== "Identifier" ||
      !loaders.has(loader.callee.name) ||
      loader.arguments.length !== 1 ||
      loader.arguments[0]!.type !== "StringLiteral"
    ) {
      return null;
    }
    return loader.arguments[0]!.value;
  };
  const constants = new Map<string, AnyNode>();
  let collections: AnyNode | null = null;
  let exports = 0;
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? (statement.declaration as AnyNode | null)
        : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier" || !declarator.init) continue;
      if (
        statement.type === "ExportNamedDeclaration" &&
        declarator.id.name === "collections"
      ) {
        exports += 1;
        collections = declaration.kind === "const" ? declarator.init : null;
      } else if (declaration.kind === "const") {
        constants.set(declarator.id.name, declarator.init as AnyNode);
      }
    }
  }
  const object = unwrap(collections);
  if (exports !== 1 || object?.type !== "ObjectExpression") return names;
  for (const property of object.properties) {
    if (property.type !== "ObjectProperty") return new Map();
    const name = propertyKey(property);
    if (name === null) return new Map();
    const value = unwrap(property.value as AnyNode);
    const key = morphKeyOf(
      value?.type === "Identifier"
        ? (constants.get(value.name) ?? null)
        : value,
    );
    if (key !== null && isCollectionKey(key)) names.set(name, key);
  }
  return names;
}

const NO_STATIC_PATHS = "the page exports no getStaticPaths";

const SKIPPED = new Set([
  "loc",
  "start",
  "end",
  "extra",
  "range",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
  "errors",
]);

function children(node: AnyNode): AnyNode[] {
  const out: AnyNode[] = [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SKIPPED.has(key)) continue;
    const value = record[key];
    for (const item of Array.isArray(value) ? value : [value]) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { type?: unknown }).type === "string"
      ) {
        out.push(item as AnyNode);
      }
    }
  }
  return out;
}

function walk(root: AnyNode, visit: (node: AnyNode) => void): void {
  const seen = new Set<AnyNode>();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    visit(node);
    const next = children(node);
    for (let index = next.length - 1; index >= 0; index -= 1) {
      stack.push(next[index]!);
    }
  }
}

/** What `getStaticPaths` is proven to hand every page it lists. */
type StaticPaths =
  | Readonly<{
      ok: true;
      /** The entry the map's parameter is, and the route parameter it is at. */
      entry: Readonly<{
        collection: string;
        shape: Shape;
        param: string;
      }> | null;
      /** What `Astro.props.<key>` is, by key. */
      props: ReadonlyMap<string, Origin>;
      /** Nodes that are the proven spelling itself, not a use to judge. */
      proven: ReadonlySet<AnyNode>;
    }>
  | Readonly<{ ok: false; reason: string }>;

export function analyzeAstroCollectionEntry(args: {
  files: readonly Readonly<{ path: string; content: string }>[];
  routeFile: string;
  /** The parser projection of `routeFile`'s own content. */
  projection: AstroProjection;
  /** The route's single-segment parameters (`[slug]`), never a rest one. */
  params: readonly string[];
}): CollectionEntryAnalysis {
  const routeFile = normalizeThemeSourcePath(args.routeFile);
  const empty = (uses: readonly TemplateValueUse[] = []) => ({
    routeFile,
    entry: null,
    fields: [],
    jsonFiles: [],
    uses,
  });
  const source = args.files.find(
    (file) => normalizeThemeSourcePath(file.path) === routeFile,
  )?.content;
  if (source === undefined || source !== args.projection.source) {
    return empty();
  }
  const ast = args.projection.ast as unknown as AnyNode & {
    program: { body: AnyNode[] };
  };
  const template = args.projection.template as AnyNode;
  const oracle = buildHandScopeOracle(ast);
  const filePaths = new Set(
    args.files.map((file) => normalizeThemeSourcePath(file.path)),
  );
  const routeParams = new Set(args.params);
  const morphNames = morphCollectionsByAstroName(args.files);

  // ---------------------------------------------------------------- imports
  const importOf = (
    binding: B1Binding,
  ): { source: string; imported: string | "default" | "*" } | null => {
    if (binding.kind !== "import") return null;
    const specifier = binding.declaration;
    const declaration = specifier ? oracle.parentOf(specifier) : null;
    if (
      !specifier ||
      declaration?.type !== "ImportDeclaration" ||
      declaration.importKind === "type"
    ) {
      return null;
    }
    if (specifier.type === "ImportDefaultSpecifier") {
      return { source: declaration.source.value, imported: "default" };
    }
    if (specifier.type === "ImportNamespaceSpecifier") {
      return { source: declaration.source.value, imported: "*" };
    }
    if (
      specifier.type !== "ImportSpecifier" ||
      specifier.importKind === "type"
    ) {
      return null;
    }
    return {
      source: declaration.source.value,
      imported:
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value,
    };
  };
  const isImport = (
    node: AnyNode | null | undefined,
    from: string,
    name: string,
  ): boolean => {
    if (node?.type !== "Identifier") return false;
    const binding = oracle.bindingOf(node);
    if (!binding || binding.violations.length > 0) return false;
    const imported = importOf(binding);
    return imported?.source === from && imported.imported === name;
  };
  /** `morph.collections.<method>` on the platform's `morph`. */
  const isMorphCollections = (callee: AnyNode, method: string): boolean =>
    isMember(callee) &&
    memberKey(callee) === method &&
    !callee.computed &&
    isMember(callee.object as AnyNode) &&
    memberKey(callee.object as MemberNode) === "collections" &&
    isImport(
      (callee.object as MemberNode).object as AnyNode,
      MORPH_SDK_ASTRO,
      "morph",
    );
  const morphCollectionOf = (
    argument: AnyNode | undefined,
    shape: Shape,
  ): string | Origin => {
    if (argument?.type !== "StringLiteral") {
      return untraced("a collection named by a computed value");
    }
    if (shape === "morph") {
      return isCollectionKey(argument.value)
        ? argument.value
        : untraced(`"${argument.value}" is not a collection key`);
    }
    return (
      morphNames.get(argument.value) ??
      untraced(
        `"${argument.value}" is not proven to be a Morph collection (src/content.config.ts must load it with morphLoader)`,
      )
    );
  };

  // ----------------------------------------------------------- the resolver
  let staticPaths: StaticPaths | null = null;
  const resolveStaticPaths = (): StaticPaths => {
    staticPaths ??= readStaticPaths();
    return staticPaths;
  };

  const mapCallbackOf = (
    fn: AnyNode,
  ): { call: AnyNode; object: AnyNode } | null => {
    const call = oracle.parentOf(fn);
    if (
      !isCall(call) ||
      call.arguments.length !== 1 ||
      call.arguments[0] !== fn ||
      !isMember(call.callee as AnyNode) ||
      (call.callee as MemberNode).computed ||
      memberKey(call.callee as MemberNode) !== "map"
    ) {
      return null;
    }
    return { call, object: (call.callee as MemberNode).object as AnyNode };
  };

  const resolve = (
    expression: AnyNode | null | undefined,
    seen: Set<B1Binding>,
  ): Origin => {
    const node = unwrap(expression);
    if (!node) return unknown("no expression");
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
      case "NullLiteral":
        return { kind: "literal" };
      case "TemplateLiteral":
        return node.expressions.length === 0
          ? { kind: "literal" }
          : unknown("a template literal composes its value");
      case "BinaryExpression":
        return unknown("an expression composes its value");
      case "ConditionalExpression":
        return unknown("a conditional chooses its value");
      case "LogicalExpression":
        return unknown("a logical expression chooses its value");
      case "Identifier": {
        if (oracle.hasDirectEval) return unknown("direct eval");
        const binding = oracle.bindingOf(node);
        if (!binding) {
          return node.name === "Astro"
            ? { kind: "astro" }
            : unknown(`"${node.name}" is not declared here`);
        }
        if (seen.has(binding)) return unknown("a cycle");
        if (binding.violations.length > 0) {
          return unknown(`"${node.name}" is reassigned`);
        }
        const next = new Set(seen).add(binding);
        if (binding.kind === "import") {
          const imported = importOf(binding);
          if (imported?.imported !== "default") {
            return unknown(`"${node.name}" is an import, not a traced value`);
          }
          const base = themeImportBase(routeFile, imported.source);
          if (base && base.endsWith(".json") && filePaths.has(base)) {
            return { kind: "json", file: base };
          }
          return imported.source.endsWith(".json")
            ? untraced(
                `"${imported.source}" is not a JSON file under this Theme's src/`,
              )
            : unknown(`"${node.name}" is an import, not a traced value`);
        }
        if (binding.kind === "param") {
          const fn = binding.declaration;
          const mapped = fn && isFunction(fn) ? mapCallbackOf(fn) : null;
          if (!fn || !isFunction(fn) || !mapped) {
            return unknown(`"${node.name}" is a parameter, not a traced value`);
          }
          const located = patternPath(
            fn.params[0] as AnyNode,
            binding.identifier,
          );
          if (!located) {
            return unknown("only a map's first parameter is traced");
          }
          if ("reason" in located) return unknown(located.reason);
          const object = resolve(mapped.object, next);
          if (object.kind === "json") return object;
          if (object.kind === "list") {
            return {
              kind: "item",
              collection: object.collection,
              shape: object.shape,
              path: located.keys,
            };
          }
          return object.kind === "unknown"
            ? object
            : unknown(
                "a map over a value that is not a collection or a JSON file",
              );
        }
        if (
          (binding.kind !== "const" &&
            binding.kind !== "let" &&
            binding.kind !== "var") ||
          binding.declaration?.type !== "VariableDeclarator" ||
          !binding.declaration.init
        ) {
          return unknown(
            `"${node.name}" is a ${binding.kind}, not a traced local`,
          );
        }
        const located = patternPath(
          binding.declaration.id as AnyNode,
          binding.identifier,
        );
        if (!located) return unknown("binding not found in its pattern");
        if ("reason" in located) return unknown(located.reason);
        let origin = resolve(binding.declaration.init as AnyNode, next);
        for (const key of located.keys) origin = member(origin, key);
        return origin;
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const key = memberKey(node);
        if (key === null) return unknown("a computed member key");
        return member(resolve(node.object as AnyNode, seen), key);
      }
      case "CallExpression":
      case "OptionalCallExpression": {
        const callee = unwrap(node.callee as AnyNode);
        if (!callee) return unknown("a call this analysis does not follow");
        const single = (shape: Shape): Origin => {
          const collection = morphCollectionOf(
            node.arguments[0] as AnyNode | undefined,
            shape,
          );
          if (typeof collection !== "string") return collection;
          if (node.arguments.length !== 2) {
            return untraced("an entry read that names no slug");
          }
          const slug = resolve(node.arguments[1] as AnyNode, seen);
          if (slug.kind !== "param") {
            return untraced(
              slug.kind === "unknown"
                ? `the entry's slug is not a route parameter (${slug.reason})`
                : "the entry's slug is not a route parameter",
            );
          }
          return {
            kind: "entry",
            collection,
            param: slug.name,
            shape,
            path: [],
          };
        };
        const list = (shape: Shape): Origin => {
          const collection = morphCollectionOf(
            node.arguments[0] as AnyNode | undefined,
            shape,
          );
          if (typeof collection !== "string") return collection;
          return node.arguments.length === 1
            ? { kind: "list", collection, shape }
            : untraced("a collection read with a filter is not traced");
        };
        if (isImport(callee, ASTRO_CONTENT, "getEntry")) return single("astro");
        if (isImport(callee, ASTRO_CONTENT, "getCollection"))
          return list("astro");
        if (isMorphCollections(callee, "get")) return single("morph");
        if (isMorphCollections(callee, "list")) return list("morph");
        return unknown("a call to code this analysis does not follow");
      }
      default:
        return unknown(`${node.type} is not traced`);
    }
  };

  const member = (object: Origin, key: string): Origin => {
    switch (object.kind) {
      case "astro":
        return key === "props"
          ? { kind: "props" }
          : key === "params"
            ? { kind: "params" }
            : unknown(`Astro.${key} is not traced`);
      case "params":
        return routeParams.has(key)
          ? { kind: "param", name: key }
          : unknown(`"${key}" is not a parameter of this route`);
      case "props": {
        const paths = resolveStaticPaths();
        if (!paths.ok) {
          // Only a page that exports getStaticPaths says anything of a
          // collection here; another page's props are its caller's.
          return paths.reason === NO_STATIC_PATHS
            ? unknown(`Astro.props.${key} is not traced`)
            : untraced(
                `Astro.props.${key} is not proven to be one collection entry (${paths.reason})`,
              );
        }
        return (
          paths.props.get(key) ??
          untraced(
            `Astro.props.${key} is not proven to be one collection entry (getStaticPaths does not pass it)`,
          )
        );
      }
      case "entry":
      case "item":
        return { ...object, path: [...object.path, key] };
      case "json":
        return object;
      case "list":
        return untraced("a collection's list of entries, not one entry");
      case "param":
      case "literal":
        return unknown("a member of a plain value");
      case "unknown":
        return object;
    }
  };

  // ------------------------------------------------------- getStaticPaths
  function readStaticPaths(): StaticPaths {
    const found: FunctionNode[] = [];
    for (const statement of ast.program.body) {
      if (statement.type !== "ExportNamedDeclaration") continue;
      const declaration = statement.declaration as AnyNode | null;
      if (
        declaration?.type === "FunctionDeclaration" &&
        declaration.id?.name === "getStaticPaths"
      ) {
        found.push(declaration);
      }
      if (declaration?.type === "VariableDeclaration") {
        for (const declarator of declaration.declarations) {
          if (
            declarator.id.type !== "Identifier" ||
            declarator.id.name !== "getStaticPaths"
          ) {
            continue;
          }
          const init = unwrap(declarator.init as AnyNode | null);
          if (declaration.kind === "const" && isFunction(init)) {
            found.push(init);
          } else {
            return { ok: false, reason: "getStaticPaths is not a function" };
          }
        }
      }
    }
    if (found.length !== 1) {
      return {
        ok: false,
        reason:
          found.length === 0
            ? NO_STATIC_PATHS
            : "getStaticPaths is declared more than once",
      };
    }
    const direct =
      "getStaticPaths is not the direct map of one collection to { params, props }";
    const returned = (fn: FunctionNode): AnyNode | null => {
      if (fn.body.type !== "BlockStatement") return fn.body as AnyNode;
      const returns: AnyNode[] = [];
      const visit = (node: AnyNode) => {
        if (node !== fn && isFunction(node)) return;
        if (node.type === "ReturnStatement") returns.push(node);
        for (const child of children(node)) visit(child);
      };
      visit(fn.body);
      const only = returns.length === 1 ? returns[0]! : null;
      return only?.type === "ReturnStatement"
        ? (only.argument as AnyNode | null)
        : null;
    };
    const call = unwrap(returned(found[0]!));
    if (
      !isCall(call) ||
      call.arguments.length !== 1 ||
      !isMember(call.callee as AnyNode) ||
      (call.callee as MemberNode).computed ||
      memberKey(call.callee as MemberNode) !== "map"
    ) {
      return { ok: false, reason: direct };
    }
    const callback = call.arguments[0] as AnyNode;
    if (
      !isFunction(callback) ||
      callback.params.length !== 1 ||
      callback.params[0]!.type !== "Identifier"
    ) {
      return { ok: false, reason: direct };
    }
    const object = unwrap(returned(callback));
    if (object?.type !== "ObjectExpression")
      return { ok: false, reason: direct };
    const proven = new Set<AnyNode>([call]);
    const part = (name: string): AnyNode[] | null | undefined => {
      const matches = object.properties.filter(
        (property) => propertyKey(property) === name,
      );
      if (matches.length === 0) return undefined;
      const value =
        matches.length === 1 && matches[0]!.type === "ObjectProperty"
          ? unwrap(matches[0]!.value as AnyNode)
          : null;
      return value?.type === "ObjectExpression"
        ? (value.properties as AnyNode[])
        : null;
    };
    if (object.properties.some((property) => propertyKey(property) === null)) {
      return { ok: false, reason: direct };
    }
    const params = part("params");
    const props = part("props");
    if (!params || props === null) return { ok: false, reason: direct };
    const source = resolve(
      (call.callee as MemberNode).object as AnyNode,
      new Set(),
    );
    if (source.kind !== "list" && source.kind !== "json") {
      return {
        ok: false,
        reason: source.kind === "unknown" ? source.reason : direct,
      };
    }
    const valueOf = (property: AnyNode): Origin | null => {
      if (
        property.type !== "ObjectProperty" ||
        propertyKey(property) === null
      ) {
        return null;
      }
      return resolve(property.value as AnyNode, new Set());
    };
    const propOrigins = new Map<string, Origin>();
    if (source.kind === "json") {
      for (const property of props ?? []) {
        const value = valueOf(property);
        if (value?.kind === "json") {
          propOrigins.set(propertyKey(property)!, value);
        }
      }
      return { ok: true, entry: null, props: propOrigins, proven };
    }
    const idKey = source.shape === "astro" ? "id" : "slug";
    const slugParams: string[] = [];
    for (const property of params) {
      const value = valueOf(property);
      if (!value) return { ok: false, reason: direct };
      if (
        value.kind === "item" &&
        value.path.length === 1 &&
        value.path[0] === idKey
      ) {
        slugParams.push(propertyKey(property)!);
        proven.add(
          (property as Extract<AnyNode, { type: "ObjectProperty" }>)
            .value as AnyNode,
        );
      }
    }
    if (slugParams.length !== 1 || !routeParams.has(slugParams[0]!)) {
      return {
        ok: false,
        reason:
          "getStaticPaths does not put the entry's own slug at one parameter of this route",
      };
    }
    const param = slugParams[0]!;
    for (const property of props ?? []) {
      const value = valueOf(property);
      if (!value) return { ok: false, reason: direct };
      const key = propertyKey(property)!;
      if (value.kind === "item" && value.path.length === 0) {
        propOrigins.set(key, {
          kind: "entry",
          collection: source.collection,
          param,
          shape: source.shape,
          path: [],
        });
        proven.add(
          (property as Extract<AnyNode, { type: "ObjectProperty" }>)
            .value as AnyNode,
        );
      } else if (value.kind === "json") {
        propOrigins.set(key, value);
      }
    }
    return {
      ok: true,
      entry: { collection: source.collection, shape: source.shape, param },
      props: propOrigins,
      proven,
    };
  }

  // ----------------------------------------------------------------- taints
  /**
   * Paths under an entry of `collection` that code may change before the
   * page renders, as `collection|a.b`. `collection|*` is every path, and
   * `*` every collection (the page's own inputs were handed out).
   */
  const taints = new Set<string>();
  const taint = (collection: string | null, path: readonly string[] | null) => {
    taints.add(
      collection === null
        ? "*"
        : path === null || path.length === 0
          ? `${collection}|*`
          : `${collection}|${path.join(".")}`,
    );
  };
  // Direct eval can reach every binding.
  if (oracle.hasDirectEval) taints.add("*");
  const isTainted = (collection: string, path: readonly string[]): boolean => {
    if (taints.has("*") || taints.has(`${collection}|*`)) return true;
    const own = path.join(".");
    for (const entry of taints) {
      if (!entry.startsWith(`${collection}|`)) continue;
      const other = entry.slice(collection.length + 1);
      if (
        other === own ||
        own.startsWith(`${other}.`) ||
        other.startsWith(`${own}.`)
      ) {
        return true;
      }
    }
    return false;
  };
  const provenNodes = (): ReadonlySet<AnyNode> => {
    const paths = resolveStaticPaths();
    return paths.ok ? paths.proven : new Set();
  };
  /** Uses of a value that read it and cannot change it or hand it on. */
  const READS = new Set([
    "BinaryExpression",
    "LogicalExpression",
    "ConditionalExpression",
    "TemplateLiteral",
    "IfStatement",
    "ExpressionStatement",
    "SwitchStatement",
    "WhileStatement",
  ]);
  const judgeUse = (identifier: AnyNode) => {
    const origin = resolve(identifier, new Set());
    if (
      origin.kind !== "entry" &&
      origin.kind !== "item" &&
      origin.kind !== "list" &&
      origin.kind !== "props" &&
      origin.kind !== "astro" &&
      origin.kind !== "params"
    ) {
      return;
    }
    // Climb the member chain this identifier starts.
    let cursor = identifier;
    let path: string[] | null =
      origin.kind === "entry" || origin.kind === "item"
        ? [...origin.path]
        : origin.kind === "list"
          ? []
          : null;
    let collection: string | null =
      origin.kind === "entry" ||
      origin.kind === "item" ||
      origin.kind === "list"
        ? origin.collection
        : null;
    let state: Origin = origin;
    for (;;) {
      const parent = oracle.parentOf(cursor);
      if (!parent) return;
      if (isWrapper(parent)) {
        cursor = parent;
        continue;
      }
      if (isMember(parent) && parent.object === cursor) {
        const grand = oracle.parentOf(parent);
        const isMethodCall = isCall(grand) && grand.callee === parent;
        if (isMethodCall) {
          // The proven `.map` of getStaticPaths is the spelling itself.
          if (provenNodes().has(grand)) return;
          // A map over a list in the template renders entries; what its
          // callback does with them is judged at their own uses.
          if (
            state.kind === "list" &&
            !parent.computed &&
            memberKey(parent) === "map" &&
            grand.arguments.length === 1 &&
            isFunction(grand.arguments[0] as AnyNode)
          ) {
            return;
          }
          // A method of `Astro` itself (`redirect`, `rewrite`) is handed
          // neither the entry nor the page's inputs.
          if (state.kind === "astro") return;
          if (collection === null) taints.add("*");
          else taint(collection, path);
          return;
        }
        const key = memberKey(parent);
        if (key === null) {
          if (collection === null) taints.add("*");
          else taint(collection, path);
          return;
        }
        if (state.kind === "list") {
          // Its length is a read. Any other member of the list (an index
          // above all: `all[0].data.title = "X"`, `all[0] = other`,
          // `const first = all[0]`) reaches an entry by a path that is not
          // followed, so nothing of the collection is claimed.
          if (!(key === "length" && !parent.computed)) taint(collection, []);
          return;
        }
        state = member(state, key);
        if (state.kind === "entry" || state.kind === "item") {
          collection = state.collection;
          path = [...state.path];
        } else if (
          state.kind === "unknown" ||
          state.kind === "json" ||
          state.kind === "param"
        ) {
          // Left the traced object (`Astro.url`, a route parameter's text,
          // a prop that is no entry): not a use of an entry.
          return;
        }
        cursor = parent;
        continue;
      }
      // `cursor` is the whole chain; `parent` is how it is used.
      if (provenNodes().has(cursor)) return;
      const whole =
        state.kind === "astro" ||
        state.kind === "props" ||
        state.kind === "params";
      if (parent.type === "VariableDeclarator" && parent.init === cursor) {
        // An alias is read on. A pattern that can keep the value under
        // another name (a default, a rest, a computed key, an array) or a
        // local that is assigned again is no longer followed, so whatever
        // it could reach is widened to here.
        let loose = patternIsLoose(parent.id as AnyNode);
        walk(parent.id as AnyNode, (node) => {
          if (node.type !== "Identifier") return;
          const binding = oracle.bindingOf(node);
          if (binding && binding.violations.length > 0) loose = true;
        });
        if (loose) taint(collection, whole ? null : path);
        if (loose && whole) taints.add("*");
        return;
      }
      if (parent.type === "JSXExpressionContainer") {
        // One field shown or passed as a prop is a read. The entry, or its
        // whole data, handed to a component may be changed by it.
        if (whole) taints.add("*");
        else if (state.kind === "list" || (path !== null && path.length < 2)) {
          taint(collection, path);
        }
        return;
      }
      if (
        READS.has(parent.type) ||
        (parent.type === "UnaryExpression" && parent.operator !== "delete") ||
        (isMember(parent) && parent.property === cursor)
      ) {
        return;
      }
      if (whole) taints.add("*");
      else taint(collection, path);
      return;
    }
  };
  walk(ast, (node) => {
    if (node.type !== "Identifier") return;
    const parent = oracle.parentOf(node);
    if (!parent) return;
    // Only value references: not a member's property name, an object key,
    // or the name a declaration introduces.
    if (isMember(parent) && parent.property === node && !parent.computed)
      return;
    if (
      (parent.type === "ObjectProperty" || parent.type === "ObjectMethod") &&
      parent.key === node &&
      !parent.computed &&
      !(parent.type === "ObjectProperty" && parent.value === node)
    ) {
      return;
    }
    const binding = oracle.bindingOf(node);
    if (binding && binding.identifier === node) return;
    if (!binding && node.name !== "Astro") return;
    judgeUse(node);
  });

  // ------------------------------------------------------------------- uses
  const classify = (expression: AnyNode): TemplateValueProvenance | null => {
    const origin = resolve(expression, new Set());
    switch (origin.kind) {
      case "literal":
        return null;
      case "json":
        return { kind: "json-import", file: origin.file };
      case "entry": {
        if (origin.path.length < 2 || origin.path[0] !== "data") {
          return {
            kind: "unknown",
            related: true,
            reason:
              origin.path.length === 0
                ? "the value is a whole entry, not one field"
                : origin.path[0] === "data"
                  ? "the value is the entry's whole data, not one field"
                  : `the entry's ${origin.path[0]} is not a field`,
          };
        }
        const field = origin.path[1]!;
        if (isTainted(origin.collection, origin.path)) {
          return {
            kind: "unknown",
            related: true,
            reason: `"${field}" may be changed by code before it renders`,
          };
        }
        return {
          kind: "collection-field",
          collection: origin.collection,
          param: origin.param,
          field,
        };
      }
      case "item":
        return {
          kind: "unknown",
          related: true,
          reason:
            "one of many entries of a list; edit a list's entries in the admin",
        };
      case "unknown":
        return {
          kind: "unknown",
          reason: origin.reason,
          ...(origin.related ? { related: true as const } : {}),
        };
      default:
        return {
          kind: "unknown",
          reason: "the value is not one field of one entry",
        };
    }
  };
  const uses: TemplateValueUse[] = [];
  walk(template, (node) => {
    if (node.type !== "JSXExpressionContainer") return;
    const expression = node.expression as AnyNode;
    if (expression.type === "JSXEmptyExpression") return;
    const value = classify(expression);
    if (!value) return;
    const parent = oracle.parentOf(node);
    let position: TemplateValueUse["position"] = "text";
    let name: string | undefined;
    if (parent?.type === "JSXAttribute") {
      const attribute = parent.name as AnyNode;
      name =
        attribute.type === "JSXNamespacedName"
          ? `${attribute.namespace.name}:${attribute.name.name}`
          : (attribute as Extract<AnyNode, { type: "JSXIdentifier" }>).name;
      const opening = oracle.parentOf(parent);
      const element =
        opening?.type === "JSXOpeningElement"
          ? (opening.name as AnyNode)
          : null;
      position =
        element?.type === "JSXIdentifier" && /^[a-z]/.test(element.name)
          ? "attribute"
          : "prop";
    }
    const start = typeof expression.start === "number" ? expression.start : -1;
    const end = typeof expression.end === "number" ? expression.end : -1;
    uses.push({ start, end, position, ...(name ? { name } : {}), value });
  });
  uses.sort((left, right) => left.start - right.start);

  const claims = uses.flatMap((use) =>
    use.value.kind === "collection-field" ? [use.value] : [],
  );
  const entries = new Set(
    claims.map((claim) => `${claim.collection}\n${claim.param}`),
  );
  const entry =
    entries.size === 1
      ? { collection: claims[0]!.collection, param: claims[0]!.param }
      : null;
  return {
    routeFile,
    entry,
    fields: entry
      ? [...new Set(claims.map((claim) => claim.field))].sort()
      : [],
    jsonFiles: [
      ...new Set(
        uses.flatMap((use) =>
          use.value.kind === "json-import" ? [use.value.file] : [],
        ),
      ),
    ].sort(),
    uses,
  };
}
