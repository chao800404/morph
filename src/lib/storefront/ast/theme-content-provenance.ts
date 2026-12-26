/**
 * Scope-correct Theme section and field provenance. This derives editing
 * identity only; it grants no write authority. The server must independently
 * re-derive provenance before accepting a write.
 *
 * Per-prop provenance at a component call site, scope-correct:
 *
 *   <Hero title={title} desc={desc} />   from   const { title, desc } = hero;
 *
 * Every prop of every component call site in a route module is classified as
 * one of
 *
 * - `field`: the prop's value is provably the stored value of section `slot`,
 *   field `field` (a symbolic root `content("slot")` or the route's own
 *   loader data, read through immutable locals, destructuring and member
 *   reads only);
 * - `spread-field`: the same, but only when the spread object has that key at
 *   runtime; otherwise the earlier value (`otherwise`) shows. `title="X"
 *   {...hero}` is this: the literal shows when the stored section has no
 *   `title`;
 * - `literal`: written in the code;
 * - `unset`: never set at the call site (the component's default shows);
 * - `unknown`: not traced. Always with a reason.
 *
 * What this is NOT:
 *
 * - Not write permission. A `field` result is provenance only. Whether a
 *   write is allowed still comes from the declared `contentFields`, the
 *   request's authorization, the section's confirmed component, the source
 *   generation and the draft OCC (`b1-write-check.ts` composes with all of
 *   them; it replaces none).
 * - Not a proof of what the Theme's own `src/morph/content.ts` does. The root
 *   is the platform contract "content(slot) returns the stored props of
 *   `slot`"; an author who edits that module can break it. The loader root is
 *   proven link by link by the product's own route-loader proof (re-used, not
 *   re-implemented).
 * - Not an inter-procedural analysis: any value that passes through a call to
 *   an author function is `unknown`, and any use that could mutate a traced
 *   object (an assignment through any alias, `Object.assign`, passing it to a
 *   function, a method call on it) makes every claim at or under that path
 *   `unknown` — in every module of the Theme that can reach the same object.
 */
import { createHash } from "node:crypto";
import {
  hasProvenRouteLoaderPageOrigin,
  normalizeThemeSourcePath,
  resolveThemeSourceImport,
} from "./theme-content-binding";
import {
  contentFieldsSidecarPath,
  readComponentContentFields,
} from "./theme-content-fields-declaration";
import {
  readComponentSourcePaths,
  resolveThemeContentCapabilitiesFromFiles,
  type ThemeContentCapabilityResolution,
} from "../theme-content-capability-resolver";
import {
  buildHandScopeOracle,
  type AnyNode,
  type B1Binding,
  type B1ScopeOracle,
} from "./b1-scope";
import {
  parseThemeSourceAst,
  scanThemeSourceAst,
  type ThemeSourceAstResult,
  type ParsedThemeAst,
} from "./theme-source-ast";
import { isValidThemeContentSlotId } from "../theme-content-slots";
import type { AstroProjection } from "../source-language/astro-source-language";

export type B1SourceFile = Readonly<{ path: string; content: string }>;

export type B1ScopeBackend = (ast: ParsedThemeAst) => B1ScopeOracle;

export type B1Root = "content" | "loader" | "page";

export type B1PropValue =
  | Readonly<{
      kind: "field";
      root: B1Root;
      slot: string;
      field: string;
      /** Page-object root path, when the value came from morph.pages.get(). */
      sourceRoute?: string;
      /** A section spread set it; the claim applies only if it owns the key. */
      viaSpread?: Readonly<{
        spread: Readonly<{ start: number; end: number }>;
        otherwiseLabel: string;
      }>;
    }>
  | Readonly<{
      kind: "spread-field";
      root: B1Root;
      slot: string;
      field: string;
      /** Page-object root path, when the value came from morph.pages.get(). */
      sourceRoute?: string;
      /** The spread attribute whose own keys decide, by its source range. */
      spread: Readonly<{ start: number; end: number }>;
      otherwise: B1PropValue;
    }>
  | Readonly<{
      /** The value is derived from one section, but is not a writable field. */
      kind: "derived";
      root: B1Root;
      slot: string;
      sourceRoute?: string;
      reason: string;
    }>
  | Readonly<{ kind: "literal" }>
  | Readonly<{ kind: "unset" }>
  | Readonly<{ kind: "unknown"; reason: string }>;

/** What one prop of one instance may be labelled with in Design. */
export type B1Claim =
  | Readonly<{
      kind: "claim";
      slot: string;
      field: string;
      /** Page Documents must match the route being edited. */
      sourceRoute?: string;
      /** Set when the claim holds only while the spread object has the key. */
      conditional: Readonly<{
        spread: Readonly<{ start: number; end: number }>;
        otherwiseLabel: string;
        /** False for a plain CMS spread: the editor may create a missing key. */
        requiresOwnKey: boolean;
      }> | null;
    }>
  | Readonly<{
      kind: "none";
      state: "literal" | "unset" | "derived" | "unknown";
      reason: string;
    }>;

export type B1WriteProvenanceFailure = Readonly<{
  field: string;
  reason: "unproven-source" | "source-key-absent";
}>;

/**
 * Validate the source proof for every requested writable Document field.
 * The caller supplies the server-resolved capability allowlist; provenance
 * never grants a field permission. A missing/ambiguous proof is a refusal.
 */
export function findB1WriteProvenanceFailure(args: {
  sectionId: string;
  allowedFields: ReadonlySet<string>;
  requestedFields: readonly string[];
  claimsByStoredField: ReadonlyMap<
    string,
    Extract<B1Claim, { kind: "claim" }> | null
  >;
  storedProps: Readonly<Record<string, unknown>> | null;
}): B1WriteProvenanceFailure | null {
  for (const field of args.requestedFields) {
    if (!args.allowedFields.has(field)) continue;
    const claim = args.claimsByStoredField.get(field);
    if (
      !claim ||
      claim.slot !== args.sectionId ||
      claim.field !== field
    ) {
      return { field, reason: "unproven-source" };
    }
    if (
      claim.conditional?.requiresOwnKey &&
      (!args.storedProps ||
        !Object.prototype.hasOwnProperty.call(args.storedProps, claim.field) ||
        args.storedProps[claim.field] === undefined)
    ) {
      return { field, reason: "source-key-absent" };
    }
  }
  return null;
}

export type B1Instance = Readonly<{
  routeFile: string;
  /** Source range of the JSX element in the route module. */
  start: number;
  end: number;
  /** Order among call sites of the same component name in the module. */
  nameIndex: number;
  componentName: string;
  componentPath: string | null;
  /** `default` or the named export the call site imports. */
  componentExport: string | null;
  /** Declared `contentFields` of the component (the props of interest). */
  declaredFields: readonly string[];
  /** Whether this call site explicitly writes a declared prop. */
  hasDeclaredCallsiteProps: boolean;
  /** Distinct section roots spread at this call site, in source order. */
  sourceSlots: readonly string[];
  /** Root kinds supplying those section spreads, in source order. */
  sourceRoots: readonly B1Root[];
  /** A spread whose object could not be traced to one section root. */
  hasUntracedSpread: boolean;
  props: Readonly<Record<string, B1PropValue>>;
  /** The section this instance is wrapped as, or null. */
  section: string | null;
  /** A page-supplied prop is not proof of the deferred response's DOM. */
  pageInput?: Readonly<{
    kind: "input" | "fallback";
    claims: Readonly<Record<string, B1Claim>>;
  }>;
  claims: Readonly<Record<string, B1Claim>>;
}>;

export type B1RouteAnalysis = Readonly<{
  routeFile: string;
  instances: readonly B1Instance[];
  /** Taint prefixes found anywhere in the Theme, for diagnostics. */
  taints: readonly string[];
  /** Whether the route's loader is proven to return `morph.pages.get(route)`. */
  loaderOrigin: boolean;
  diagnostics: readonly string[];
}>;

export type B1ParsedModules = ReadonlyMap<string, ParsedThemeAst>;

const CONTENT_MODULE_PATH = "src/morph/content.ts";
const ROUTER_MODULE = "@tanstack/react-router";
/** Router APIs that can hand any module the loader data of any route. */
const LOADER_DATA_APIS = new Set([
  "useLoaderData",
  "getRouteApi",
  "useMatch",
  "useMatches",
  "useParentMatches",
  "useChildMatches",
  "useRouterState",
  "useRouter",
  "useLoaderDeps",
]);
/** `Route.<hook>()` calls that cannot reach the loader data. */
const ROUTE_HOOKS_WITHOUT_DATA = new Set([
  "useParams",
  "useSearch",
  "useNavigate",
]);
const SCRIPT_FILE = /\.(tsx|jsx|ts|js|mjs|cjs)$/;

/**
 * What differs between the frameworks a route module is written for. The
 * analysis itself (scope oracle, roots, taints, claims) is one and the same;
 * a profile only says where its inputs come from and, for Astro, where it is
 * deliberately stricter. Start's profile is exactly the behaviour this
 * module had before profiles existed (its B1 tests are unchanged).
 */
type B1FrameworkProfile = Readonly<{
  /** Whether `specifier`, imported by `fromPath`, is the trusted `morph`. */
  isMorphSource: (
    fromPath: string,
    specifier: string,
    filePaths: ReadonlySet<string>,
  ) => boolean;
  /** Whether `content` and `isSectionHidden` may come from `specifier`. */
  isContentModuleSource: (
    fromPath: string,
    specifier: string,
    filePaths: ReadonlySet<string>,
  ) => boolean;
  /**
   * Start reads the route path from `createFileRoute("/…")`; Astro is given
   * it by the caller, from the route registry (null: no static path).
   */
  routePath:
    | Readonly<{ from: "createFileRoute" }>
    | Readonly<{ injected: string | null }>;
  /** Where call sites are looked for in the route module. */
  instanceRoot: (ast: ParsedThemeAst) => AnyNode;
  /** A built-in element that is not a component instance. */
  isBuiltInElement: (oracle: B1ScopeOracle, name: AnyNode) => boolean;
  pageInputKind?: (ctx: ModuleContext, element: AnyNode) => "input" | "fallback" | null;
  /** Whether a call site renders exactly once where it stands. */
  isDirectPosition: (
    ctx: ModuleContext,
    element: AnyNode,
    sourceSlots: readonly string[],
  ) => boolean;
  /** Modules whose imports reachability follows and whose taints count. */
  isFollowedModule: (path: string) => boolean;
  /** Modules mounted around every route without being imported. */
  implicitModules: readonly string[];
  /** The trusted content module, not itself scanned for taints. */
  trustedContentModule: string | null;
  /** Scan another module that imports `morph` but not `content`. */
  scansMorphOnlyModules: boolean;
}>;

const START_B1_PROFILE: B1FrameworkProfile = {
  isMorphSource: (fromPath, specifier, filePaths) =>
    resolveThemeSourceImport(fromPath, specifier, filePaths) ===
    CONTENT_MODULE_PATH,
  isContentModuleSource: (fromPath, specifier, filePaths) =>
    resolveThemeSourceImport(fromPath, specifier, filePaths) ===
    CONTENT_MODULE_PATH,
  routePath: { from: "createFileRoute" },
  instanceRoot: (ast) => ast.program,
  isBuiltInElement: () => false,
  isDirectPosition: (ctx, element, sourceSlots) =>
    isDirectPosition(ctx, element, sourceSlots),
  isFollowedModule: (path) => SCRIPT_FILE.test(path),
  implicitModules: ["src/routes/__root.tsx"],
  trustedContentModule: CONTENT_MODULE_PATH,
  scansMorphOnlyModules: false,
};

/**
 * The only `morph` an Astro Theme's analysis trusts: the platform alias,
 * by its exact bare name (theme-morph-sdk.ts). A relative import never is,
 * whatever file it names, and neither is an author's `src/morph/content.ts`.
 */
export const ASTRO_TRUSTED_MORPH_SOURCE = "@morph/sdk/astro";

const ASTRO_MODULE = /\.astro$/;

/**
 * Whether an element of an `.astro` template carries `server:defer`: a
 * Server Island, which Astro renders on a request of its own after the page
 * (its children, as slots, with it). Read on the projection's attribute.
 */
export function hasAstroServerDefer(element: unknown): boolean {
  const attributes = (
    element as { openingElement?: { attributes?: unknown } } | null
  )?.openingElement?.attributes;
  if (!Array.isArray(attributes)) return false;
  return attributes.some((attribute) => {
    const name = (
      attribute as {
        type?: unknown;
        name?: {
          type?: unknown;
          namespace?: { name?: unknown };
          name?: { name?: unknown };
        };
      }
    ).name;
    return (
      (attribute as { type?: unknown }).type === "JSXAttribute" &&
      name?.type === "JSXNamespacedName" &&
      name.namespace?.name === "server" &&
      name.name?.name === "defer"
    );
  });
}

function astroB1Profile(args: {
  template: AnyNode;
  routePath: string | null;
}): B1FrameworkProfile {
  return {
    isMorphSource: (_fromPath, specifier) =>
      specifier === ASTRO_TRUSTED_MORPH_SOURCE,
    // `@morph/sdk/astro` exports neither; nothing else is the platform's.
    isContentModuleSource: () => false,
    routePath: { injected: args.routePath },
    // Call sites are the template's. JSX in the frontmatter never renders
    // where it stands.
    instanceRoot: () => args.template,
    // Astro's built-in `<Fragment>` is no component, but only while the name
    // is not bound: an author's import or local named `Fragment` is that
    // binding (the compiler emits the author's, M2 Fragment experiment O2/O3).
    isBuiltInElement: (oracle, name) =>
      name.type === "JSXIdentifier" &&
      name.name === "Fragment" &&
      oracle.bindingOf(name) === null,
    // Stricter than Start, on purpose and only here (D90-3): a call site with
    // any expression container among its ancestors (a conditional, a loop, an
    // IIFE, a prop value) never claims a field. It still counts for its
    // section and its taints.
    // Deferred output has no page claims. Track page inputs separately.
    // Only the page's own direct call and explicit fallback slot. A
    // component nested in a deferred subtree cannot inherit this proof.
    pageInputKind: (ctx, element) => {
      const parent = ctx.oracle.parentOf(element);
      const input = hasAstroServerDefer(element);
      // A slotted element itself has no v2 identity. Only accept a
      // marked component within a native fallback wrapper.
      const island = input ? element : parent && ctx.oracle.parentOf(parent);
      if (!island || !hasAstroServerDefer(island)) return null;
      if (!input) {
        if (
          parent?.type !== "JSXElement" ||
          parent.openingElement.name.type !== "JSXIdentifier" ||
          !/^[a-z]/.test(parent.openingElement.name.name) ||
          parent.openingElement.attributes.some(
            (attr: AnyNode) => attr.type === "JSXSpreadAttribute",
          )
        )
          return null;
        const slots = parent.openingElement.attributes.filter(
          (attr: AnyNode) =>
            attr.type === "JSXAttribute" && attr.name?.name === "slot",
        );
        if (
          slots.length !== 1 ||
          slots[0].type !== "JSXAttribute" ||
          slots[0].value?.type !== "StringLiteral" ||
          slots[0].value.value !== "fallback"
        )
          return null;
      }
      for (
        let node = ctx.oracle.parentOf(island);
        node;
        node = ctx.oracle.parentOf(node)
      ) {
        if (node.type === "JSXExpressionContainer" || hasAstroServerDefer(node))
          return null;
      }
      return isDirectPosition(ctx, island, [])
        ? input
          ? "input"
          : "fallback"
        : null;
    },
    isDirectPosition: (ctx, element, sourceSlots) => {
      if (hasAstroServerDefer(element)) return false;
      for (
        let node = ctx.oracle.parentOf(element);
        node !== null;
        node = ctx.oracle.parentOf(node)
      ) {
        if (node.type === "JSXExpressionContainer") return false;
        if (node.type === "JSXElement" && hasAstroServerDefer(node)) {
          return false;
        }
      }
      return isDirectPosition(ctx, element, sourceSlots);
    },
    isFollowedModule: (path) =>
      SCRIPT_FILE.test(path) || ASTRO_MODULE.test(path),
    implicitModules: [],
    trustedContentModule: null,
    scansMorphOnlyModules: true,
  };
}

function parseModule(
  content: string,
  path = "<theme-module>",
): ParsedThemeAst | null {
  const result = parseThemeSourceAst({ path, content });
  return result.ok ? result.ast : null;
}

/** The parses of one analysis, by path and content. */
type AnalysisSourceParser = Readonly<{
  /** The parse, kept for the rest of the analysis. */
  read: (path: string, content: string) => ThemeSourceAstResult;
  /** The parse, kept only if it was already. */
  scan: (path: string, content: string) => ThemeSourceAstResult;
  /** Keeps a scanned parse the analysis turns out to read again. */
  keep: (path: string, content: string, result: ThemeSourceAstResult) => void;
}>;

/** A caller's parser shares its parses anyway, so a scan is a read. */
const sharedAnalysisSourceParser = (
  read: (path: string, content: string) => ThemeSourceAstResult,
): AnalysisSourceParser => ({ read, scan: read, keep: () => {} });

function createAnalysisSourceParser(
  files: readonly Readonly<{ path: string; content: string }>[],
  parsedModules?: B1ParsedModules,
): AnalysisSourceParser {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const cache = new Map<string, { content: string; result: ThemeSourceAstResult }>();
  for (const [path, ast] of parsedModules ?? []) {
    const content = byPath.get(normalizeThemeSourcePath(path))?.content;
    if (content !== undefined) {
      cache.set(normalizeThemeSourcePath(path), {
        content,
        result: { ok: true, ast },
      });
    }
  }
  const cachedParse = (path: string, content: string) => {
    const cached = cache.get(path);
    return cached?.content === content ? cached.result : null;
  };
  const fileOf = (path: string, content: string) => {
    const file = byPath.get(path);
    return file?.content === content ? file : { path, content };
  };
  return {
    read: (sourcePath, content) => {
      const path = normalizeThemeSourcePath(sourcePath);
      const cached = cachedParse(path, content);
      if (cached) return cached;
      // The caller's own file object: `parseThemeSourceAst` keeps the parse of
      // a file with its object, so the next analysis of the same snapshot
      // (another page of the Theme) does not parse it again.
      const result = parseThemeSourceAst(fileOf(path, content));
      cache.set(path, { content, result });
      return result;
    },
    scan: (sourcePath, content) => {
      const path = normalizeThemeSourcePath(sourcePath);
      return (
        cachedParse(path, content) ?? scanThemeSourceAst(fileOf(path, content))
      );
    },
    keep: (sourcePath, content, result) => {
      cache.set(normalizeThemeSourcePath(sourcePath), { content, result });
    },
  };
}

const unknown = (reason: string): B1PropValue => ({ kind: "unknown", reason });

function moduleExportName(node: AnyNode | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "StringLiteral") return node.value;
  return null;
}

type TransparentExpressionNode = Extract<
  AnyNode,
  {
    type:
      | "TSAsExpression"
      | "TSSatisfiesExpression"
      | "TSNonNullExpression"
      | "TSTypeAssertion"
      | "ParenthesizedExpression";
  }
>;

function isTransparentExpression(
  node: AnyNode,
): node is TransparentExpressionNode {
  return (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ParenthesizedExpression"
  );
}

function unwrapTs(node: AnyNode): AnyNode {
  let cursor = node;
  while (isTransparentExpression(cursor)) {
    cursor = cursor.expression;
  }
  return cursor;
}

type MemberNode = Extract<
  AnyNode,
  { type: "MemberExpression" | "OptionalMemberExpression" }
>;

function staticKey(member: MemberNode): string | null {
  if (member.computed) {
    return member.property?.type === "StringLiteral"
      ? member.property.value
      : null;
  }
  return member.property?.type === "Identifier" ? member.property.name : null;
}

function isMember(node: AnyNode | null | undefined): node is MemberNode {
  return (
    node?.type === "MemberExpression" ||
    node?.type === "OptionalMemberExpression"
  );
}

type CallNode = Extract<
  AnyNode,
  { type: "CallExpression" | "OptionalCallExpression" }
>;

function isCall(node: AnyNode | null | undefined): node is CallNode {
  return (
    node?.type === "CallExpression" || node?.type === "OptionalCallExpression"
  );
}

/** A destructuring property's key when it is static, else null. */
function destructuringKey(property: AnyNode): string | null {
  if (property.type !== "ObjectProperty") return null;
  return property.computed
    ? property.key?.type === "StringLiteral"
      ? property.key.value
      : null
    : property.key?.type === "Identifier"
      ? property.key.name
      : property.key?.type === "StringLiteral"
        ? property.key.value
        : null;
}

/**
 * A default that creates a value no one else holds: a primitive literal, an
 * expression-free template, or an object or array literal made only of those
 * (no spread, shorthand, method, getter, computed key or `__proto__`).
 */
function isFreshLiteral(node: AnyNode | null | undefined): boolean {
  if (!node) return false;
  const value = unwrapTs(node);
  switch (value.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
      return true;
    case "Identifier":
      return value.name === "undefined";
    case "TemplateLiteral":
      return (value.expressions ?? []).length === 0;
    case "ArrayExpression":
      return (value.elements ?? []).every(
        (element) => element === null || isFreshLiteral(element),
      );
    case "ObjectExpression":
      return (value.properties ?? []).every(
        (property) =>
          property.type === "ObjectProperty" &&
          !property.computed &&
          !property.shorthand &&
          destructuringKey(property) !== null &&
          !UNSAFE_OBJECT_KEYS.has(destructuringKey(property) ?? "") &&
          isFreshLiteral(property.value),
      );
    default:
      return false;
  }
}

/**
 * Keys through which one stored value can stand for another (an inherited
 * getter, a replaced prototype). A taint on a path through one of them can
 * land anywhere under its root.
 */
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Whether a module can change what a property read returns without writing
 * through a traced path (an inherited getter, a replaced prototype). Any of
 * these counts:
 *
 * - `__proto__` as an identifier, or as a string used as a key;
 * - `setPrototypeOf`, `__defineGetter__` or `__defineSetter__` anywhere;
 * - a prototype (`X.prototype`, `getPrototypeOf(…)`) that is written
 *   (`X.prototype.y = …`), handed to a call (`Object.defineProperty`,
 *   `Reflect.defineProperty`, `Object.defineProperties`, `Object.assign`,
 *   `Reflect.set`, …) or kept as a value; `getPrototypeOf` itself kept as a
 *   value counts too.
 *
 * Reads such as `Object.prototype.hasOwnProperty.call(…)` do not count.
 * Prototypes are shared by every module, so the caller checks every module
 * the route can reach and taints every root (fail closed).
 */
function changesPrototypes(
  ast: ParsedThemeAst,
  oracle: B1ScopeOracle,
): boolean {
  const ALWAYS = new Set([
    "setPrototypeOf",
    "__defineGetter__",
    "__defineSetter__",
  ]);
  /** Whether a prototype-valued expression is written, handed out or kept. */
  const writesThrough = (start: AnyNode): boolean => {
    // Climb `X.prototype.a.b` to its outermost member, then ask how it is used.
    let cursor = start;
    let parent = oracle.parentOf(cursor);
    let climbed = false;
    while (
      parent &&
      ((isMember(parent) && parent.object === cursor) ||
        (isTransparentExpression(parent) && parent.expression === cursor))
    ) {
      if (isMember(parent)) climbed = true;
      cursor = parent;
      parent = oracle.parentOf(cursor);
    }
    if (!parent) return false;
    if (isCall(parent) && parent.callee !== cursor) {
      return true; // `f(proto)` or `f(proto.a)`: the call may change it.
    }
    if (!climbed) {
      // The prototype itself as a value: compared is fine, anything else
      // (assigned, returned, stored) may be changed later.
      return !(
        parent.type === "ExpressionStatement" ||
        (parent.type === "BinaryExpression" &&
          ["===", "!==", "==", "!=", "instanceof", "in"].includes(
            parent.operator,
          ))
      );
    }
    return (
      (parent.type === "AssignmentExpression" && parent.left === cursor) ||
      parent.type === "UpdateExpression" ||
      (parent.type === "UnaryExpression" && parent.operator === "delete") ||
      ((parent.type === "ForInStatement" || parent.type === "ForOfStatement") &&
        parent.left === cursor) ||
      parent.type === "AssignmentPattern" ||
      parent.type === "ArrayPattern" ||
      parent.type === "RestElement" ||
      (parent.type === "ObjectProperty" &&
        oracle.parentOf(parent)?.type === "ObjectPattern")
    );
  };
  const isKeyPosition = (literal: AnyNode): boolean => {
    const parent = oracle.parentOf(literal);
    if (!parent) return false;
    if (
      (parent.type === "ObjectProperty" ||
        parent.type === "ObjectMethod" ||
        parent.type === "ClassProperty" ||
        parent.type === "ClassMethod") &&
      parent.key === literal
    ) {
      return true;
    }
    return isMember(parent) && parent.property === literal;
  };
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (!value || typeof value !== "object") return false;
    const node = value as AnyNode;
    if (typeof node.type !== "string") return false;
    if (node.type === "Identifier") {
      if (node.name === "__proto__" || ALWAYS.has(node.name)) return true;
      if (node.name === "getPrototypeOf") {
        // Only `X.getPrototypeOf(…)` is followed; the function kept as a
        // value could be called anywhere.
        const member = oracle.parentOf(node);
        const call = member ? oracle.parentOf(member) : null;
        const followed =
          isMember(member) &&
          member.property === node &&
          isCall(call) &&
          call.callee === member;
        if (!followed) return true;
      }
    }
    if (
      node.type === "StringLiteral" &&
      (node.value === "__proto__" || ALWAYS.has(node.value)) &&
      isKeyPosition(node)
    ) {
      return true;
    }
    if (
      isMember(node) &&
      staticKey(node) === "prototype" &&
      writesThrough(node)
    ) {
      return true;
    }
    if (isCall(node)) {
      const callee = node.callee ? unwrapTs(node.callee) : null;
      if (
        isMember(callee) &&
        staticKey(callee) === "getPrototypeOf" &&
        writesThrough(node)
      ) {
        return true;
      }
    }
    return Object.entries(node).some(
      ([key, child]) =>
        key !== "loc" &&
        key !== "leadingComments" &&
        key !== "trailingComments" &&
        key !== "innerComments" &&
        visit(child),
    );
  };
  return visit(ast.program);
}

/**
 * Where a destructured local sits under its initializer, for the taint pass
 * only (the resolver refuses these patterns through `patternPathTo`). A taint
 * must reach the stored value the local can reach; one recorded only at the
 * initializer's path lands on an unrelated field and leaves the changed one
 * claimable:
 *
 * - A default (`{ a: b = d }`) keeps `a` only when `d` is a fresh literal
 *   (see `isFreshLiteral`): the local is then the stored value at `a` or a
 *   new value nobody else holds. Any other default could alias another
 *   stored value, so the local is widened to the object it was taken from.
 * - An object rest (`{ a, ...rest }`) is a shallow copy with the same keys
 *   below it, so it stays at its parent's path.
 * - A computed key (`{ [k]: v }`) or an array position (`[x]`, `[x = d]`,
 *   `[...r]`) is not known: `exact` is false, and whatever the local reaches
 *   is somewhere inside `keys`, so its taints are widened to all of `keys`.
 *
 * The caller also keeps the taints the local caused before this function
 * existed (at its initializer's path), so the result is never narrower.
 */
function taintPathTo(
  pattern: AnyNode | null | undefined,
  target: AnyNode,
): { keys: string[]; exact: boolean } | null {
  if (pattern === target) return { keys: [], exact: true };
  if (pattern?.type === "AssignmentPattern") {
    return taintPathTo(pattern.left, target);
  }
  if (pattern?.type === "RestElement") {
    // Reached only from an array: an object rest is handled below.
    return taintPathTo(pattern.argument, target);
  }
  if (pattern?.type === "ObjectPattern") {
    for (const property of pattern.properties ?? []) {
      if (property.type === "RestElement") {
        const inner = taintPathTo(property.argument, target);
        if (inner) return inner;
        continue;
      }
      const value = property.type === "ObjectProperty" ? property.value : null;
      const inner = taintPathTo(value, target);
      if (!inner) continue;
      const key = destructuringKey(property);
      if (key === null) return { keys: [], exact: false };
      if (value?.type === "AssignmentPattern" && !isFreshLiteral(value.right)) {
        return { keys: [], exact: false };
      }
      return { keys: [key, ...inner.keys], exact: inner.exact };
    }
    return null;
  }
  if (pattern?.type === "ArrayPattern") {
    for (const element of pattern.elements ?? []) {
      if (element && taintPathTo(element, target)) {
        return { keys: [], exact: false };
      }
    }
  }
  return null;
}

/** The keys from a declarator's pattern down to one identifier, or why not. */
function patternPathTo(
  pattern: AnyNode | null | undefined,
  target: AnyNode,
): { keys: string[] } | { reason: string } | null {
  if (pattern === target) return { keys: [] };
  if (pattern?.type === "AssignmentPattern") {
    const inner = patternPathTo(pattern.left, target);
    return inner
      ? { reason: "a destructuring default can replace the value" }
      : null;
  }
  if (pattern?.type === "ObjectPattern") {
    for (const property of pattern.properties ?? []) {
      if (property.type === "RestElement") {
        if (patternPathTo(property.argument, target)) {
          return { reason: "a rest element is a copy, not one field" };
        }
        continue;
      }
      const inner = patternPathTo(property.value, target);
      if (!inner) continue;
      if ("reason" in inner) return inner;
      const key = destructuringKey(property);
      if (key === null) return { reason: "a computed destructuring key" };
      return { keys: [key, ...inner.keys] };
    }
    return null;
  }
  if (pattern?.type === "ArrayPattern") {
    for (const element of pattern.elements ?? []) {
      if (element && patternPathTo(element, target)) {
        return { reason: "array destructuring is not traced" };
      }
    }
  }
  return null;
}

/**
 * One module's view: the imported `content`, the route's `Route`, and the
 * scope oracle. Shared by the taint pass and the resolver.
 */
type ModuleContext = {
  path: string;
  ast: ParsedThemeAst;
  oracle: B1ScopeOracle;
  contentBinding: B1Binding | null;
  morphBinding: B1Binding | null;
  sectionHiddenBinding: B1Binding | null;
  routeBinding: B1Binding | null;
  /** Whether `Route.useLoaderData()` is proven to be `morph.pages.get(route)`. */
  loaderOrigin: boolean;
  /** Static route path in `createFileRoute("/…")`, or null if unknown. */
  routePath: string | null;
};

function contentImportBinding(
  ctx: Pick<ModuleContext, "ast" | "oracle" | "path">,
  filePaths: ReadonlySet<string>,
  profile: B1FrameworkProfile = START_B1_PROFILE,
): { binding: B1Binding | null; aliases: number } {
  let found: B1Binding | null = null;
  let aliases = 0;
  for (const statement of ctx.ast.program.body ?? []) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      !profile.isContentModuleSource(
        ctx.path,
        statement.source.value,
        filePaths,
      )
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind === "type"
      ) {
        continue;
      }
      if (specifier.type === "ImportNamespaceSpecifier") aliases += 1;
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = moduleExportName(specifier.imported);
      if (imported !== "content") continue;
      aliases += 1;
      found = ctx.oracle.bindingOf(specifier.local);
    }
  }
  return { binding: aliases === 1 ? found : null, aliases };
}

function morphImportBinding(
  ctx: Pick<ModuleContext, "ast" | "oracle" | "path">,
  filePaths: ReadonlySet<string>,
  profile: B1FrameworkProfile = START_B1_PROFILE,
): B1Binding | null {
  const bindings: B1Binding[] = [];
  for (const statement of ctx.ast.program.body ?? []) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      !profile.isMorphSource(ctx.path, statement.source.value, filePaths)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        moduleExportName(specifier.imported) === "morph"
      ) {
        const binding = ctx.oracle.bindingOf(specifier.local);
        if (binding) bindings.push(binding);
      }
    }
  }
  return bindings.length === 1 ? bindings[0]! : null;
}

function sectionHiddenImportBinding(
  ctx: Pick<ModuleContext, "ast" | "oracle" | "path">,
  filePaths: ReadonlySet<string>,
  profile: B1FrameworkProfile = START_B1_PROFILE,
): B1Binding | null {
  const bindings: B1Binding[] = [];
  for (const statement of ctx.ast.program.body ?? []) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      !profile.isContentModuleSource(
        ctx.path,
        statement.source.value,
        filePaths,
      )
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        moduleExportName(specifier.imported) === "isSectionHidden"
      ) {
        const binding = ctx.oracle.bindingOf(specifier.local);
        if (binding) bindings.push(binding);
      }
    }
  }
  return bindings.length === 1 ? bindings[0]! : null;
}

/** `export const Route = createFileRoute("…")({ … })`, the binding. */
function routeBindingOf(ctx: Pick<ModuleContext, "ast" | "oracle">): {
  binding: B1Binding | null;
  componentName: string | null;
  routePath: string | null;
} {
  let createFileRoute: B1Binding | null = null;
  for (const statement of ctx.ast.program.body ?? []) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== ROUTER_MODULE
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier.type === "ImportSpecifier" &&
        moduleExportName(specifier.imported) === "createFileRoute"
      ) {
        createFileRoute = ctx.oracle.bindingOf(specifier.local);
      }
    }
  }
  if (!createFileRoute)
    return { binding: null, componentName: null, routePath: null };
  for (const statement of ctx.ast.program.body ?? []) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : null;
    if (
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    ) {
      continue;
    }
    for (const declarator of declaration.declarations ?? []) {
      const init = declarator.init;
      if (
        declarator.id?.type === "Identifier" &&
        init?.type === "CallExpression" &&
        init.callee?.type === "CallExpression" &&
        init.callee.callee?.type === "Identifier" &&
        ctx.oracle.bindingOf(init.callee.callee) === createFileRoute
      ) {
        const binding = ctx.oracle.bindingOf(declarator.id);
        const options = init.arguments?.[0];
        const factory = init.callee;
        const routePathArg = factory.arguments?.[0];
        const component =
          options?.type === "ObjectExpression"
            ? options.properties.find(
                (property): property is Extract<
                  AnyNode,
                  { type: "ObjectProperty" }
                > =>
                  property.type === "ObjectProperty" &&
                  !property.computed &&
                  moduleExportName(property.key) === "component",
              )
            : undefined;
        return {
          binding,
          routePath:
            routePathArg?.type === "StringLiteral"
              ? normalizePagePath(routePathArg.value)
              : null,
          componentName:
            component?.value?.type === "Identifier"
              ? component.value.name
              : null,
        };
      }
    }
  }
  return { binding: null, componentName: null, routePath: null };
}

function normalizePagePath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const normalized = path.replace(/\/+$/, "") || "/";
  if (
    normalized.split("/").some((segment) =>
      segment.startsWith("$") ||
      segment.startsWith("_") ||
      segment.startsWith("(") ||
      segment.includes("{"),
    )
  ) {
    return null;
  }
  return normalized;
}

/**
 * Whether the route's loader is the product's proven loader spelling. This
 * reuses the route-loader proof directly instead of synthesizing and parsing
 * a modified route.
 */
function provenLoaderOrigin(
  ctx: Pick<ModuleContext, "ast" | "oracle" | "path">,
  files: readonly B1SourceFile[],
  routeName: string,
  componentName: string | null,
  parsedAstFor: (path: string, content: string) => ThemeSourceAstResult,
): boolean {
  if (!componentName) return false;
  return hasProvenRouteLoaderPageOrigin(ctx.ast, {
    path: ctx.path,
    files: files.map((file) => ({ path: file.path, content: file.content })),
    parsedAstFor: (path, content) => {
      const result = parsedAstFor(path, content);
      return result.ok ? result.ast : null;
    },
  }, {
    routeName,
    componentName,
  });
}

// ---------------------------------------------------------------------------
// Taint: every use of a traced object that could change it.

/**
 * A taint is a path under a root and what may change there:
 *
 * - `set`: the value AT the path may be replaced (`x.title = …`, `delete`);
 *   every claim at, above or below it is affected.
 * - `in`: what is INSIDE the value at the path may change (it was handed to
 *   code this analysis does not follow: a call, a component prop, a store).
 *   A claim strictly inside it, or one that contains it, is affected; a claim
 *   on exactly that path is not, because B1 claims only `slot.field` leaves
 *   shown as text, and a component cannot change the string it was given.
 */
type TaintSet = Set<string>;

const taintKey = (
  root: B1Root,
  path: readonly string[] | null,
  kind: "set" | "in" = "in",
) => (path === null ? `${root}:*` : `${kind}|${root}:${path.join(".")}`);

/**
 * Taints indexed by root and first path key, built once the taint pass is
 * done (the set is not changed after), so a route with thousands of fields
 * does not compare every claim with every taint.
 */
const taintIndexes = new WeakMap<TaintSet, Map<string, string[][]>>();

function taintIndex(taints: TaintSet): Map<string, string[][]> {
  let index = taintIndexes.get(taints);
  if (index && (index.get("#size")?.[0]?.[0] ?? "") === String(taints.size))
    return index;
  index = new Map([["#size", [[String(taints.size)]]]]);
  for (const key of taints) {
    const bar = key.indexOf("|");
    if (bar < 0) continue;
    const kind = key.slice(0, bar);
    const rest = key.slice(bar + 1);
    const colon = rest.indexOf(":");
    const root = rest.slice(0, colon);
    const tainted = rest.slice(colon + 1);
    const prefix = tainted === "" ? [] : tainted.split(".");
    const bucket = `${root}:${prefix[0] ?? ""}`;
    const list = index.get(bucket) ?? [];
    list.push([kind, ...prefix]);
    index.set(bucket, list);
  }
  taintIndexes.set(taints, index);
  return index;
}

function isTainted(
  taints: TaintSet,
  root: B1Root,
  path: readonly string[],
): boolean {
  if (taints.has(`${root}:*`)) return true;
  const index = taintIndex(taints);
  // A root-level taint, or one under the same first key, can overlap.
  const candidates = [
    ...(index.get(`${root}:`) ?? []),
    ...(path.length > 0
      ? (index.get(`${root}:${path[0]}`) ?? [])
      : [...index.entries()]
          .filter(([bucket]) => bucket.startsWith(`${root}:`))
          .flatMap(([, list]) => list)),
  ];
  for (const [kind, ...prefix] of candidates) {
    const shorter = Math.min(prefix.length, path.length);
    let overlaps = true;
    for (let i = 0; i < shorter; i += 1) {
      if (prefix[i] !== path[i]) {
        overlaps = false;
        break;
      }
    }
    if (!overlaps) continue;
    if (kind === "set") return true;
    if (prefix.length !== path.length) return true;
  }
  return false;
}

/**
 * The SDK's other methods, whose answers hold no page Document: a call of one
 * says nothing about the page beside it.
 */
const SDK_READS_BESIDE_PAGES = new Set([
  "pages.isHidden",
  "layouts.isHidden",
  "collections.list",
  "collections.get",
  "products.list",
  "products.get",
]);

/** `morph.pages.isHidden(…)` or `morph.layouts.isHidden(…)` of the trusted `morph`. */
function isSdkHiddenCheck(ctx: ModuleContext, call: CallNode): boolean {
  const method = call.callee;
  if (!isMember(method) || staticKey(method) !== "isHidden") return false;
  const namespace = method.object;
  if (!isMember(namespace)) return false;
  const name = staticKey(namespace);
  return (
    (name === "pages" || name === "layouts") &&
    namespace.object?.type === "Identifier" &&
    ctx.morphBinding !== null &&
    ctx.oracle.bindingOf(namespace.object) === ctx.morphBinding
  );
}

function collectTaints(ctx: ModuleContext, taints: TaintSet): void {
  const { oracle } = ctx;
  const parentSkippingTs = (
    node: AnyNode,
  ): { node: AnyNode; parent: AnyNode | null } => {
    let cursor = node;
    let parent = oracle.parentOf(cursor);
    while (
      parent &&
      (parent.type === "TSAsExpression" ||
        parent.type === "TSSatisfiesExpression" ||
        parent.type === "TSNonNullExpression" ||
        parent.type === "TSTypeAssertion" ||
        parent.type === "ParenthesizedExpression") &&
      parent.expression === cursor
    ) {
      cursor = parent;
      parent = oracle.parentOf(cursor);
    }
    return { node: cursor, parent };
  };

  /** Whether a member expression is written by a destructuring pattern. */
  const isPatternTarget = (member: AnyNode): boolean => {
    const holder = oracle.parentOf(member);
    if (!holder) return false;
    switch (holder.type) {
      case "AssignmentPattern":
        return holder.left === member;
      case "ObjectProperty":
        return (
          holder.value === member &&
          oracle.parentOf(holder)?.type === "ObjectPattern"
        );
      case "ArrayPattern":
        return true;
      case "RestElement":
        return holder.argument === member;
      default:
        return false;
    }
  };
  /**
   * Visits per node, keyed by root, path and the widening in effect: the
   * same expression reached as two different values (`c ? a : b`) is traced
   * once for each. Past `MAX_VISITS_PER_NODE` keys the node taints its whole
   * root instead (a path that keeps growing through a cycle).
   */
  const MAX_VISITS_PER_NODE = 32;
  const visited = new Map<AnyNode, Set<string>>();
  let record = (key: string): void => {
    taints.add(key);
  };
  /**
   * The widenings (a binding) and copies (an object literal) in effect,
   * innermost last. Each changes what is recorded, so it is part of the
   * visit key.
   */
  const contexts: AnyNode[] = [];
  const contextIds = new Map<AnyNode, number>();
  const contextKey = () =>
    contexts
      .map((id) => {
        let n = contextIds.get(id);
        if (n === undefined) {
          n = contextIds.size;
          contextIds.set(id, n);
        }
        return n;
      })
      .join(",");
  /**
   * Runs `check` for the local `id` whose place under `root` is known only to
   * be somewhere inside `at`: any taint it records, other than one on the
   * whole root, becomes "something inside `at` may change".
   */
  const widenedTo = (
    id: AnyNode,
    root: B1Root,
    at: string[],
    check: () => void,
  ): void => {
    if (contexts.includes(id)) {
      // The local flows back into its own initializer: give up on it.
      record(taintKey(root, null));
      return;
    }
    const outer = record;
    const wholeRoot = taintKey(root, null);
    let reached = false;
    record = (key) => {
      if (key === wholeRoot) outer(key);
      else reached = true;
    };
    contexts.push(id);
    try {
      check();
    } finally {
      contexts.pop();
      record = outer;
    }
    if (reached) outer(taintKey(root, at, "in"));
  };
  /**
   * Runs `check` for `{ ...x }` (`container`), followed as `x` at `at`: the
   * copy's own properties are new, so replacing or deleting one of them
   * (`copy.k = …`, exactly one key below `at`) changes nothing stored and is
   * dropped. Everything deeper is shared with `x` and kept.
   */
  const asCopy = (
    container: AnyNode,
    root: B1Root,
    at: readonly string[],
    check: () => void,
  ): void => {
    if (contexts.includes(container)) {
      // The copy flows back into itself: give up on it.
      record(taintKey(root, null));
      return;
    }
    const outer = record;
    const own = `set|${root}:${at.length > 0 ? `${at.join(".")}.` : ""}`;
    record = (key) => {
      const rest = key.startsWith(own) ? key.slice(own.length) : null;
      if (rest !== null && rest !== "" && !rest.includes(".")) return;
      outer(key);
    };
    contexts.push(container);
    try {
      check();
    } finally {
      contexts.pop();
      record = outer;
    }
  };
  /** Checks every use of the value `node` evaluates to (a traced object). */
  const checkUse = (
    start: AnyNode,
    root: B1Root,
    path: readonly string[] | null,
  ): void => {
    const taint = (at: readonly string[] | null): void => {
      record(
        taintKey(
          root,
          at?.some((key) => UNSAFE_OBJECT_KEYS.has(key)) ? null : at,
          "in",
        ),
      );
    };
    const replaced = (at: readonly string[] | null): void => {
      record(
        taintKey(
          root,
          at?.some((key) => UNSAFE_OBJECT_KEYS.has(key)) ? null : at,
          "set",
        ),
      );
    };
    const visitKey = `${root}|${contextKey()}|${path === null ? "*" : JSON.stringify(path)}`;
    const seen = visited.get(start) ?? new Set<string>();
    if (seen.has(visitKey)) return;
    if (seen.size >= MAX_VISITS_PER_NODE) return taint(null);
    seen.add(visitKey);
    visited.set(start, seen);
    const { node, parent } = parentSkippingTs(start);
    if (!parent) return taint(path);
    switch (parent.type) {
      case "MemberExpression":
      case "OptionalMemberExpression": {
        if (parent.object !== node) return; // used as a computed key: a read
        const key = staticKey(parent);
        const child = path && key !== null ? [...path, key] : null;
        const grand = oracle.parentOf(parent);
        if (
          (grand?.type === "AssignmentExpression" && grand.left === parent) ||
          grand?.type === "UpdateExpression" ||
          (grand?.type === "UnaryExpression" && grand.operator === "delete") ||
          ((grand?.type === "ForInStatement" ||
            grand?.type === "ForOfStatement") &&
            grand.left === parent) ||
          isPatternTarget(parent)
        ) {
          // `x.key = …` (or `({ a: x.key } = …)`): this property changes.
          return replaced(child ?? path);
        }
        if (isCall(grand) && grand.callee === parent) {
          // `x.method()`: anything the method does to `x`.
          return taint(path);
        }
        return checkUse(parent, root, child);
      }
      case "VariableDeclarator": {
        if (parent.init !== node) return taint(path);
        const idPattern = parent.id;
        if (!idPattern) return taint(path);
        const ids: AnyNode[] = [];
        const collect = (pattern: AnyNode | null | undefined) => {
          if (!pattern) return;
          if (pattern.type === "Identifier") ids.push(pattern);
          else if (pattern.type === "ObjectPattern")
            for (const p of pattern.properties ?? [])
              collect(p.type === "RestElement" ? p.argument : p.value);
          else if (pattern.type === "ArrayPattern")
            for (const e of pattern.elements ?? []) collect(e);
          else if (pattern.type === "AssignmentPattern") collect(pattern.left);
          else if (pattern.type === "RestElement") collect(pattern.argument);
        };
        collect(idPattern);
        for (const id of ids) {
          const binding = oracle.bindingOf(id);
          if (!binding) {
            taint(path);
            continue;
          }
          const located = taintPathTo(idPattern, id) ?? {
            keys: [],
            exact: false,
          };
          const idPath = path ? [...path, ...located.keys] : null;
          const checkAt = (at: readonly string[] | null) => () => {
            for (const reference of binding.references) {
              if (binding.violations.includes(reference)) continue;
              checkUse(reference, root, at);
            }
          };
          if (located.exact || idPath === null) checkAt(idPath)();
          else widenedTo(id, root, idPath, checkAt(idPath));
          // The taints this local caused before `taintPathTo` (at its
          // initializer's path when `patternPathTo` refuses the pattern) are
          // kept, so this pass is never narrower than it was.
          const before = patternPathTo(idPattern, id);
          const beforePath =
            path && before && "keys" in before
              ? [...path, ...before.keys]
              : path;
          if (
            JSON.stringify(beforePath) !== JSON.stringify(idPath) ||
            !located.exact
          ) {
            checkAt(beforePath)();
          }
        }
        return;
      }
      case "JSXSpreadAttribute":
      case "SpreadElement": {
        if (parent.type === "SpreadElement") {
          const container = oracle.parentOf(parent);
          if (container?.type !== "ObjectExpression") return taint(path);
          // `{ ...x }`: a shallow copy whose nested values are x's own, so
          // `copy.hero.title = …` changes x. Follow the copy as x.
          if (path === null) return checkUse(container, root, path);
          return asCopy(container, root, path, () =>
            checkUse(container, root, path),
          );
        }
        // A component's props: a shallow copy. Its own properties are new;
        // values nested inside them are shared and can still be changed by
        // the component, so claims are limited to `slot.field` leaves (see
        // claims).
        return;
      }
      case "JSXExpressionContainer": {
        const holder = oracle.parentOf(parent);
        if (holder?.type === "JSXAttribute") {
          const element = oracle.parentOf(holder);
          const name =
            element?.type === "JSXOpeningElement" ? element.name : null;
          const host =
            name?.type === "JSXIdentifier" && /^[a-z]/.test(name.name ?? "");
          // A host attribute is read by React; a component prop is handed
          // to code that may change it.
          return host ? undefined : taint(path);
        }
        // A child expression: rendered, not changed.
        return holder?.type === "JSXElement" || holder?.type === "JSXFragment"
          ? undefined
          : taint(path);
      }
      case "TemplateLiteral":
      case "BinaryExpression":
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "SwitchStatement":
      case "SwitchCase":
      case "ExpressionStatement":
        return;
      case "UnaryExpression":
        return parent.operator === "delete" ? replaced(path) : undefined;
      case "LogicalExpression":
      case "AwaitExpression":
        return checkUse(parent, root, path);
      case "ConditionalExpression":
        return parent.test === node ? undefined : checkUse(parent, root, path);
      case "SequenceExpression": {
        const last = parent.expressions?.[parent.expressions.length - 1];
        return last === node ? checkUse(parent, root, path) : undefined;
      }
      case "CallExpression":
      case "OptionalCallExpression":
        // `morph.pages.isHidden(page, "hero")` reads the page and keeps
        // nothing of it.
        return isSdkHiddenCheck(ctx, parent) && parent.callee !== node
          ? undefined
          : taint(path);
      default:
        // Call or `new` argument, assignment value, return, array element,
        // object property value, export, throw …: the object reaches code
        // this analysis does not follow.
        return taint(path);
    }
  };

  // `content`: every reference must be `content("literal")`.
  if (ctx.contentBinding) {
    for (const reference of ctx.contentBinding.references) {
      const parent = oracle.parentOf(reference);
      if (isCall(parent) && parent.callee === reference) {
        const args = parent.arguments ?? [];
        if (args.length === 1 && args[0]?.type === "StringLiteral") {
          checkUse(parent, "content", [args[0].value]);
        } else {
          taints.add(taintKey("content", null));
        }
      } else {
        taints.add(taintKey("content", null));
      }
    }
  }
  // `morph.pages.get("/")` is another supported root. Its returned object is
  // followed through locals and destructuring just like `content("slot")`;
  // writes through any alias must taint the affected section field before a
  // later JSX prop can be advertised as an editable CMS field.
  if (ctx.morphBinding) {
    for (const reference of ctx.morphBinding.references) {
      const namespace = oracle.parentOf(reference);
      const method = namespace ? oracle.parentOf(namespace) : null;
      const call = method ? oracle.parentOf(method) : null;
      const args = isCall(call) ? (call.arguments ?? []) : [];
      const named =
        isMember(namespace) &&
        namespace.object === reference &&
        isMember(method) &&
        method.object === namespace &&
        isCall(call) &&
        call.callee === method
          ? `${staticKey(namespace)}.${staticKey(method)}`
          : null;
      if (
        call &&
        (named === "layouts.get" ||
          (named === "pages.get" &&
            args.length > 0 &&
            args[0]?.type !== "SpreadElement" &&
            (args[0]?.type !== "StringLiteral" ||
              normalizePagePath(args[0].value))))
      ) {
        // Which page is read does not matter here: the taints of every page
        // are kept together, so a layout's read of the request's own page
        // (`Astro.url.pathname`), or of the layout beside it, is followed
        // like a literal one. A claim still needs the literal path
        // (`resolveOrigin`).
        checkUse(call, "page", []);
      } else if (named === null || !SDK_READS_BESIDE_PAGES.has(named)) {
        taints.add(taintKey("page", null));
      }
    }
  }
  // `Route`: `Route.useLoaderData()` is the root; other hooks that cannot
  // reach the data are fine; anything else may hand the data out.
  if (ctx.routeBinding) {
    for (const reference of ctx.routeBinding.references) {
      const parent = oracle.parentOf(reference);
      const grand = parent ? oracle.parentOf(parent) : null;
      const hook =
        isMember(parent) && parent.object === reference
          ? staticKey(parent)
          : null;
      if (
        hook === "useLoaderData" &&
        isCall(grand) &&
        grand.callee === parent
      ) {
        if ((grand.arguments ?? []).length === 0) checkUse(grand, "loader", []);
        else taints.add(taintKey("loader", null));
      } else if (
        hook &&
        ROUTE_HOOKS_WITHOUT_DATA.has(hook) &&
        isCall(grand) &&
        grand.callee === parent
      ) {
        continue;
      } else {
        taints.add(taintKey("loader", null));
      }
    }
  }
}

/**
 * What the analysis needs to know of a module other than the route, short of
 * its use of the content module. A function of the module's own content: no
 * path, no other file and no route is part of it.
 */
type ModuleFacts = Readonly<{
  /** False for one that cannot be parsed: its effects are unknown. */
  parsed: boolean;
  /** Every module it can execute: imports, re-exports, `import()`, `require`. */
  executes: readonly string[];
  /** An `import()` or `require` of something other than a literal. */
  unboundedDynamicImport: boolean;
  /** The sources of its `import … from` statements, type-only ones included. */
  importSources: readonly string[];
  /** It imports a router API that reads loader data (or all of the router). */
  importsLoaderDataApi: boolean;
  /** See `changesPrototypes`. */
  changesPrototypes: boolean;
}>;

const UNPARSED_MODULE: ModuleFacts = {
  parsed: false,
  executes: [],
  unboundedDynamicImport: false,
  importSources: [],
  importsLoaderDataApi: false,
  changesPrototypes: false,
};

/**
 * Text `changesPrototypes` cannot answer yes without: the names it looks for,
 * or a backslash, which can spell one of them in an identifier or a string.
 */
const MAY_CHANGE_PROTOTYPES = /prototype|PrototypeOf|__proto__|__define|\\/;

function readModuleFacts(
  content: string,
  result: ThemeSourceAstResult,
  backend: B1ScopeBackend,
): ModuleFacts {
  if (!result.ok) return UNPARSED_MODULE;
  const { ast } = result;
  const importSources: string[] = [];
  let importsLoaderDataApi = false;
  for (const statement of ast.program.body ?? []) {
    if (statement.type !== "ImportDeclaration") continue;
    importSources.push(statement.source.value);
    if (statement.source.value !== ROUTER_MODULE) continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.type === "ImportNamespaceSpecifier") {
        importsLoaderDataApi = true;
      }
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = moduleExportName(specifier.imported);
      if (imported && LOADER_DATA_APIS.has(imported)) {
        importsLoaderDataApi = true;
      }
    }
  }
  return {
    parsed: true,
    ...executedModules(ast),
    importSources,
    importsLoaderDataApi,
    changesPrototypes:
      MAY_CHANGE_PROTOTYPES.test(content) && changesPrototypes(ast, backend(ast)),
  };
}

/**
 * The facts of modules already read, keyed by SHA-256 digest across requests:
 * a save changes one module and leaves the rest of the Theme as it was.
 * Keying by digest prevents pinning full source strings in Worker memory.
 */
const factsByDigest = new Map<string, ModuleFacts>();
const MAX_FACTS_ENTRIES = 1024;

function factsKeyFor(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function rememberFacts(digest: string, facts: ModuleFacts): void {
  if (factsByDigest.has(digest)) return;
  factsByDigest.set(digest, facts);
  if (factsByDigest.size > MAX_FACTS_ENTRIES) {
    const oldest = factsByDigest.keys().next().value;
    if (oldest !== undefined) factsByDigest.delete(oldest);
  }
}

type ReachableThemeModules = Readonly<{
  paths: ReadonlySet<string>;
  /** An unresolved dynamic import could execute any local Theme module. */
  unboundedDynamicImport: boolean;
  /** A reachable script could not be parsed, so its effects are unknown. */
  unparseable: boolean;
}>;

/** The modules running `ast` can execute, by the specifiers it names. */
function executedModules(
  ast: ParsedThemeAst,
): Pick<ModuleFacts, "executes" | "unboundedDynamicImport"> {
  const specifiers: string[] = [];
  let unboundedDynamicImport = false;
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);

    if (
      node.type === "ImportDeclaration" &&
      node.importKind !== "type" &&
      typeof node.source?.value === "string"
    ) {
      specifiers.push(node.source.value);
    } else if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      typeof node.source?.value === "string"
    ) {
      specifiers.push(node.source.value);
    } else if (node.type === "ImportExpression") {
      const source = node.source;
      if (source?.type === "StringLiteral") specifiers.push(source.value);
      else unboundedDynamicImport = true;
    } else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Import"
    ) {
      const source = node.arguments?.[0];
      if (source?.type === "StringLiteral") specifiers.push(source.value);
      else unboundedDynamicImport = true;
    } else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require"
    ) {
      const source = node.arguments?.[0];
      if (source?.type === "StringLiteral") specifiers.push(source.value);
      else unboundedDynamicImport = true;
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments"
      ) {
        continue;
      }
      visit(value);
    }
  };
  visit(ast.program);
  return { executes: [...new Set(specifiers)], unboundedDynamicImport };
}

/**
 * The root values in two route modules are not the same object just because
 * they use the same slot name. Only modules the current route can execute can
 * receive its values (an opaque call in the route itself is already tainted
 * by `collectTaints`). The root route is included because TanStack mounts it
 * around every route even though the generated route tree is not authored
 * source and therefore is not in this import graph.
 */
function reachableThemeModules(
  routeFile: string,
  files: readonly B1SourceFile[],
  filePaths: ReadonlySet<string>,
  factsFor: (path: string, content: string) => ModuleFacts,
  profile: B1FrameworkProfile,
): ReachableThemeModules {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const paths = new Set<string>();
  const pending = [routeFile];
  for (const implicit of profile.implicitModules) {
    if (byPath.has(implicit)) pending.push(implicit);
  }
  let unboundedDynamicImport = false;
  let unparseable = false;

  while (pending.length > 0) {
    const path = pending.pop()!;
    if (paths.has(path) || !profile.isFollowedModule(path)) continue;
    paths.add(path);
    const file = byPath.get(path);
    if (!file) continue;

    const facts = factsFor(file.path, file.content);
    if (!facts.parsed) {
      unparseable = true;
      continue;
    }
    if (facts.unboundedDynamicImport) unboundedDynamicImport = true;
    for (const specifier of facts.executes) {
      const target = resolveThemeSourceImport(path, specifier, filePaths);
      if (target && !paths.has(target)) pending.push(target);
    }
  }

  return { paths, unboundedDynamicImport, unparseable };
}

// ---------------------------------------------------------------------------
// The resolver: an expression's symbolic origin.

type Origin =
  | Readonly<{
      kind: "root";
      root: B1Root;
      path: readonly string[];
      sourceRoute?: string;
    }>
  | Readonly<{
      kind: "derived";
      root: B1Root;
      slot: string;
      sourceRoute?: string;
      reason: string;
    }>
  | Readonly<{ kind: "literal" }>
  | Readonly<{ kind: "unknown"; reason: string }>;

function deriveOrigin(
  ctx: ModuleContext,
  expressions: readonly AnyNode[],
  seen: Set<B1Binding>,
  reason: string,
): Origin {
  const origins = expressions.map((expression) =>
    resolveOrigin(ctx, expression, new Set(seen)),
  );
  if (origins.some((origin) => origin.kind === "unknown")) {
    return { kind: "unknown", reason: `${reason} includes an untraced value` };
  }
  const sources = origins.flatMap((origin) =>
    origin.kind === "root"
      ? origin.path.length > 0
        ? [{ root: origin.root, sourceRoute: origin.sourceRoute, slot: origin.path[0]! }]
        : []
      : origin.kind === "derived"
        ? [{ root: origin.root, sourceRoute: origin.sourceRoute, slot: origin.slot }]
        : [],
  );
  const unique = new Map(
    sources.map(
      (source) =>
        [`${source.root}:${source.sourceRoute ?? ""}:${source.slot}`, source] as const,
    ),
  );
  if (unique.size === 0) return { kind: "literal" };
  if (unique.size !== 1) {
    return { kind: "unknown", reason: `${reason} combines multiple sections` };
  }
  const [{ root, sourceRoute, slot }] = [...unique.values()];
  return { kind: "derived", root, sourceRoute, slot, reason };
}

function resolveOrigin(
  ctx: ModuleContext,
  expression: AnyNode,
  seen: Set<B1Binding> = new Set(),
): Origin {
  const node = unwrapTs(expression);
  if (!node) return { kind: "unknown", reason: "no expression" };
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
      return { kind: "literal" };
    case "TemplateLiteral":
      return (node.expressions ?? []).length === 0
        ? { kind: "literal" }
        : deriveOrigin(
            ctx,
            node.expressions,
            seen,
            "a template literal composes its value",
          );
    case "BinaryExpression":
      return deriveOrigin(
        ctx,
        [node.left, node.right],
        seen,
        "an expression composes its value",
      );
    case "ConditionalExpression":
      return deriveOrigin(
        ctx,
        [node.consequent, node.alternate],
        seen,
        "a conditional chooses its value",
      );
    case "LogicalExpression":
      return deriveOrigin(
        ctx,
        [node.left, node.right],
        seen,
        "a logical expression chooses its value",
      );
    case "CallExpression": {
      const callee = node.callee;
      if (
        callee?.type === "Identifier" &&
        ctx.contentBinding &&
        ctx.oracle.bindingOf(callee) === ctx.contentBinding
      ) {
        const args = node.arguments ?? [];
        return args.length === 1 && args[0]?.type === "StringLiteral"
          ? { kind: "root", root: "content", path: [args[0].value] }
          : { kind: "unknown", reason: "content() with a computed slot" };
      }
      if (
        isMember(callee) &&
        staticKey(callee) === "useLoaderData" &&
        callee.object?.type === "Identifier" &&
        ctx.routeBinding &&
        ctx.oracle.bindingOf(callee.object) === ctx.routeBinding &&
        (node.arguments ?? []).length === 0
      ) {
        return ctx.loaderOrigin
          ? { kind: "root", root: "loader", path: [] }
          : {
              kind: "unknown",
              reason: "the route's loader is not proven to return the page",
            };
      }
      if (
        isMember(callee) &&
        staticKey(callee) === "get" &&
        isMember(callee.object) &&
        staticKey(callee.object) === "pages" &&
        callee.object.object?.type === "Identifier" &&
        ctx.morphBinding &&
        ctx.oracle.bindingOf(callee.object.object) === ctx.morphBinding
      ) {
        const args = node.arguments ?? [];
        if (args.length !== 1 || args[0]?.type !== "StringLiteral") {
          return {
            kind: "unknown",
            reason: "morph.pages.get() with a computed path",
          };
        }
        const sourceRoute = normalizePagePath(args[0].value);
        return sourceRoute
          ? { kind: "root", root: "page", path: [], sourceRoute }
          : {
              kind: "unknown",
              reason: "morph.pages.get() with a non-static page path",
            };
      }
      return {
        kind: "unknown",
        reason: "a call to code this analysis does not follow",
      };
    }
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const key = staticKey(node);
      if (key === null)
        return { kind: "unknown", reason: "a computed member key" };
      const object = resolveOrigin(ctx, node.object, seen);
      if (object.kind !== "root") {
        return object.kind === "literal"
          ? { kind: "unknown", reason: "a member of a literal" }
          : object;
      }
      return { ...object, path: [...object.path, key] };
    }
    case "Identifier": {
      if (ctx.oracle.hasDirectEval)
        return { kind: "unknown", reason: "direct eval" };
      const binding = ctx.oracle.bindingOf(node);
      if (!binding)
        return {
          kind: "unknown",
          reason: `"${node.name}" is not declared here`,
        };
      if (seen.has(binding)) return { kind: "unknown", reason: "a cycle" };
      if (binding.violations.length > 0) {
        return { kind: "unknown", reason: `"${node.name}" is reassigned` };
      }
      if (
        (binding.kind !== "const" &&
          binding.kind !== "let" &&
          binding.kind !== "var") ||
        binding.declaration?.type !== "VariableDeclarator" ||
        !binding.declaration.init
      ) {
        return {
          kind: "unknown",
          reason: `"${node.name}" is a ${binding.kind}, not a traced local`,
        };
      }
      const located = patternPathTo(binding.declaration.id, binding.identifier);
      if (!located)
        return { kind: "unknown", reason: "binding not found in its pattern" };
      if ("reason" in located)
        return { kind: "unknown", reason: located.reason };
      const init = resolveOrigin(
        ctx,
        binding.declaration.init,
        new Set(seen).add(binding),
      );
      if (init.kind !== "root") {
        return located.keys.length === 0
          ? init
          : { kind: "unknown", reason: "a member of an untraced value" };
      }
      return { ...init, path: [...init.path, ...located.keys] };
    }
    case "AwaitExpression":
      return resolveOrigin(ctx, node.argument, seen);
    default:
      return { kind: "unknown", reason: `${node.type} is not traced` };
  }
}

function fieldValue(origin: Origin, taints: TaintSet): B1PropValue {
  if (origin.kind === "literal") return { kind: "literal" };
  if (origin.kind === "derived") {
    if (isTainted(taints, origin.root, [origin.slot])) {
      return unknown(
        `"${origin.slot}" may be changed by code before it renders`,
      );
    }
    return { ...origin, kind: "derived" };
  }
  if (origin.kind === "unknown") return unknown(origin.reason);
  if (isTainted(taints, origin.root, origin.path)) {
    return unknown(
      `"${origin.path.join(".")}" may be changed by code before it renders`,
    );
  }
  if (origin.path.length !== 2) {
    return unknown(
      origin.path.length < 2
        ? "the value is a whole section or page, not one field"
        : "a nested value inside a field is not a B1 claim",
    );
  }
  return {
    kind: "field",
    root: origin.root,
    slot: origin.path[0]!,
    field: origin.path[1]!,
    ...(origin.sourceRoute ? { sourceRoute: origin.sourceRoute } : {}),
  };
}

// ---------------------------------------------------------------------------

function componentTarget(
  ctx: ModuleContext,
  opening: Extract<AnyNode, { type: "JSXOpeningElement" }>,
  filePaths: ReadonlySet<string>,
): { path: string | null; exportName: string | null } {
  const none = { path: null, exportName: null };
  const name = opening.name;
  if (name?.type !== "JSXIdentifier") return none;
  const binding = ctx.oracle.bindingOf(name);
  if (!binding || binding.violations.length > 0) return none;
  if (binding.kind === "import" && binding.declaration) {
    const specifierNode = binding.declaration;
    if (
      specifierNode.type !== "ImportDefaultSpecifier" &&
      specifierNode.type !== "ImportSpecifier" &&
      specifierNode.type !== "ImportNamespaceSpecifier"
    ) {
      return none;
    }
    const declaration = ctx.oracle.parentOf(specifierNode);
    if (declaration?.type !== "ImportDeclaration") return none;
    const specifier = declaration.source.value;
    const exportName =
      specifierNode.type === "ImportDefaultSpecifier"
        ? "default"
        : specifierNode.type === "ImportSpecifier"
          ? moduleExportName(specifierNode.imported)
          : null;
    return {
      path: exportName
        ? resolveThemeSourceImport(ctx.path, specifier, filePaths)
        : null,
      exportName,
    };
  }
  return none;
}

function declaredFieldsOf(
  componentPath: string | null,
  contentByPath: ReadonlyMap<string, string>,
  parsedAstFor: (path: string, content: string) => ParsedThemeAst | null,
): string[] {
  if (!componentPath) return [];
  const source = contentByPath.get(componentPath);
  if (source === undefined) return [];
  const sidecarPath = contentFieldsSidecarPath(componentPath);
  const sidecar = sidecarPath ? contentByPath.get(sidecarPath) : undefined;
  const parsed = readComponentContentFields({
    path: componentPath,
    source,
    sidecar,
    parsedSourceAst: parsedAstFor(componentPath, source),
    parsedSidecarAst:
      typeof sidecar === "string" && sidecarPath
        ? parsedAstFor(sidecarPath, sidecar)
        : undefined,
  });
  return parsed.declaration === "valid" ? Object.keys(parsed.fields ?? {}) : [];
}

/** Whether a call site renders exactly once where it stands. */
function isDirectPosition(
  ctx: ModuleContext,
  element: AnyNode,
  sourceSlots: readonly string[],
): boolean {
  const parent = ctx.oracle.parentOf(element);
  if (parent?.type === "JSXElement" || parent?.type === "JSXFragment")
    return true;
  if (parent?.type === "ReturnStatement") return true;

  // Morph's supported visibility guard is the only conditional that still
  // identifies one section instance: the same static slot must be used by
  // both the imported guard and the content() spread. Arbitrary conditions
  // remain non-direct because the call site may not render as one instance.
  if (
    parent?.type !== "LogicalExpression" ||
    parent.operator !== "&&" ||
    parent.right !== element ||
    sourceSlots.length !== 1 ||
    !ctx.sectionHiddenBinding
  ) {
    return false;
  }
  let guard = unwrapTs(parent.left);
  if (guard.type !== "UnaryExpression" || guard.operator !== "!") return false;
  guard = unwrapTs(guard.argument);
  if (
    !isCall(guard) ||
    guard.callee?.type !== "Identifier" ||
    ctx.oracle.bindingOf(guard.callee) !== ctx.sectionHiddenBinding ||
    (guard.arguments ?? []).length !== 1 ||
    guard.arguments[0]?.type !== "StringLiteral"
  ) {
    return false;
  }
  return guard.arguments[0].value === sourceSlots[0];
}

const FUNCTION_SCOPE_NODE_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/**
 * The preview injector captures a conditional spread once by wrapping its JSX
 * element in a synchronous arrow. An `await` or `yield` whose lexical owner is
 * outside that element would become nested under the new arrow and stop
 * parsing. Do not report such a spread as a field source; the server uses this
 * same analysis when it re-derives write provenance.
 *
 * Nested functions are separate lexical owners and remain valid inside the
 * wrapper, so their bodies do not make the surrounding JSX unsafe.
 */
function hasSuspensionOutsideNestedFunction(node: AnyNode): boolean {
  const visit = (value: unknown, isRoot = false): boolean => {
    if (Array.isArray(value)) return value.some((child) => visit(child));
    if (!value || typeof value !== "object") return false;

    const candidate = value as Record<string, unknown>;
    const type = candidate.type;
    if (typeof type !== "string") return false;
    if (!isRoot && FUNCTION_SCOPE_NODE_TYPES.has(type)) return false;
    if (type === "AwaitExpression" || type === "YieldExpression") return true;

    return Object.entries(candidate).some(
      ([key, child]) =>
        key !== "loc" &&
        key !== "leadingComments" &&
        key !== "trailingComments" &&
        visit(child),
    );
  };

  return visit(node, true);
}

function propsAtCallSite(
  ctx: ModuleContext,
  opening: Extract<AnyNode, { type: "JSXOpeningElement" }>,
  declared: readonly string[],
  taints: TaintSet,
  hasSuspension: boolean,
): Record<string, B1PropValue> {
  const state = new Map<string, B1PropValue>();
  let wildcard: B1PropValue = { kind: "unset" };
  const valueOf = (prop: string) => state.get(prop) ?? wildcard;
  const interest = new Set<string>(declared);
  for (const attribute of opening.attributes ?? []) {
    if (
      attribute.type === "JSXAttribute" &&
      attribute.name?.type === "JSXIdentifier"
    ) {
      interest.add(attribute.name.name);
    }
  }

  for (const attribute of opening.attributes ?? []) {
    if (attribute.type === "JSXAttribute") {
      if (attribute.name?.type !== "JSXIdentifier") continue;
      const name = attribute.name.name;
      const value = attribute.value;
      let resolved: B1PropValue;
      if (value === null || value === undefined) resolved = { kind: "literal" };
      else if (value.type === "StringLiteral") resolved = { kind: "literal" };
      else if (value.type === "JSXExpressionContainer") {
        resolved = fieldValue(resolveOrigin(ctx, value.expression), taints);
      } else resolved = unknown("a JSX element as a prop value");
      state.set(name, resolved);
      continue;
    }
    if (attribute.type !== "JSXSpreadAttribute") continue;
    const origin = resolveOrigin(ctx, attribute.argument);
    if (
      typeof attribute.start !== "number" ||
      typeof attribute.end !== "number"
    ) {
      const reason = "a spread attribute has no source range";
      for (const prop of interest) state.set(prop, unknown(reason));
      wildcard = unknown(reason);
      continue;
    }
    const range = { start: attribute.start, end: attribute.end };
    if (origin.kind !== "root") {
      const reason =
        origin.kind === "unknown"
          ? `an untraced spread can set any prop (${origin.reason})`
          : "a spread of a literal";
      for (const prop of interest) state.set(prop, unknown(reason));
      wildcard = unknown(reason);
      continue;
    }
    if (
      origin.path.length !== 1 ||
      isTainted(taints, origin.root, origin.path)
    ) {
      const reason =
        origin.path.length !== 1
          ? "a spread of something other than one section"
          : `"${origin.path.join(".")}" may be changed by code before it renders`;
      for (const prop of interest) state.set(prop, unknown(reason));
      wildcard = unknown(reason);
      continue;
    }
    if (hasSuspension) {
      const reason =
        "capturing this spread would change the scope of an await or yield expression in the JSX element";
      for (const prop of interest) state.set(prop, unknown(reason));
      wildcard = unknown(reason);
      continue;
    }
    const slot = origin.path[0]!;
    const spreadValue = (prop: string): B1PropValue => {
      const field: B1PropValue = {
        kind: "field",
        root: origin.root,
        slot,
        field: prop,
        ...(origin.sourceRoute ? { sourceRoute: origin.sourceRoute } : {}),
        viaSpread: { spread: range, otherwiseLabel: "" },
      };
      if (isTainted(taints, origin.root, [slot, prop])) {
        return unknown(
          `"${slot}.${prop}" may be changed by code before it renders`,
        );
      }
      const previous = valueOf(prop);
      // Nothing earlier: if the section has no such key the prop stays
      // undefined and the component default shows, which is how an unset
      // field displays everywhere else (c1).
      if (previous.kind === "unset") return field;
      // Which of two spreads wins depends on both objects' keys; one runtime
      // condition is all the prototype labels.
      if (
        previous.kind === "spread-field" ||
        (previous.kind === "field" && previous.viaSpread !== undefined)
      ) {
        return unknown("two spreads may each set this prop");
      }
      return {
        kind: "spread-field",
        root: origin.root,
        slot,
        field: prop,
        ...(origin.sourceRoute ? { sourceRoute: origin.sourceRoute } : {}),
        spread: range,
        otherwise: previous,
      };
    };
    for (const prop of interest) state.set(prop, spreadValue(prop));
    wildcard = {
      kind: "unknown",
      reason: "set by a spread; not a declared field",
    };
  }
  const out: Record<string, B1PropValue> = {};
  for (const prop of interest) out[prop] = valueOf(prop);
  return out;
}

function claimFor(value: B1PropValue): B1Claim {
  switch (value.kind) {
    case "field":
      return {
        kind: "claim",
        slot: value.slot,
        field: value.field,
        ...(value.sourceRoute ? { sourceRoute: value.sourceRoute } : {}),
        conditional: value.viaSpread
          ? {
              spread: value.viaSpread.spread,
              otherwiseLabel: value.viaSpread.otherwiseLabel,
              requiresOwnKey: false,
            }
          : null,
      };
    case "spread-field": {
      const otherwise = claimFor(value.otherwise);
      return {
        kind: "claim",
        slot: value.slot,
        field: value.field,
        ...(value.sourceRoute ? { sourceRoute: value.sourceRoute } : {}),
        conditional: {
          spread: value.spread,
          // Filled in by `resolveSections` once the instance's section is known.
          otherwiseLabel:
            otherwise.kind === "claim" && otherwise.slot === value.slot
              ? otherwise.field
              : "",
          requiresOwnKey: true,
        },
      };
    }
    case "literal":
      return { kind: "none", state: "literal", reason: "written in the code" };
    case "derived":
      return { kind: "none", state: "derived", reason: value.reason };
    case "unset":
      return {
        kind: "none",
        state: "unset",
        reason: "not set here; the component default shows",
      };
    case "unknown":
      return { kind: "none", state: "unknown", reason: value.reason };
  }
}

/**
 * The bindings and loader proof of one route (or layout) module. Shared by
 * the field-provenance analysis and the slot-use analysis, so both read the
 * same `content`, `morph`, `isSectionHidden` and `Route` bindings.
 */
function createRouteModuleContext(args: {
  ast: ParsedThemeAst;
  backend: B1ScopeBackend;
  path: string;
  files: readonly B1SourceFile[];
  filePaths: ReadonlySet<string>;
  parsedSourceFor: (path: string, content: string) => ThemeSourceAstResult;
  profile?: B1FrameworkProfile;
}): {
  ctx: ModuleContext;
  route: ReturnType<typeof routeBindingOf>;
  contentAliases: number;
} {
  const profile = args.profile ?? START_B1_PROFILE;
  const oracle = args.backend(args.ast);
  const partial = { ast: args.ast, oracle, path: args.path };
  const { binding: contentBinding, aliases } = contentImportBinding(
    partial,
    args.filePaths,
    profile,
  );
  const morphBinding = morphImportBinding(partial, args.filePaths, profile);
  const sectionHiddenBinding = sectionHiddenImportBinding(
    partial,
    args.filePaths,
    profile,
  );
  const route: ReturnType<typeof routeBindingOf> =
    "injected" in profile.routePath
      ? {
          binding: null,
          componentName: null,
          routePath: profile.routePath.injected,
        }
      : routeBindingOf(partial);
  const routeName = route.binding?.name ?? null;
  const loaderOrigin =
    routeName !== null &&
    provenLoaderOrigin(
      partial,
      args.files,
      routeName,
      route.componentName,
      args.parsedSourceFor,
    );
  return {
    ctx: {
      ...partial,
      contentBinding,
      morphBinding,
      sectionHiddenBinding,
      routeBinding: route.binding,
      loaderOrigin,
      routePath: route.routePath,
    },
    route,
    contentAliases: aliases,
  };
}

/**
 * Analyses one route module of a Theme.
 *
 * `backend` picks the scope oracle; the result must not depend on it (tested).
 */
export function analyzeB1Route(
  files: readonly B1SourceFile[],
  routeFile: string,
  backend: B1ScopeBackend = buildHandScopeOracle,
  parsedModules?: B1ParsedModules,
  sharedSourceParser?: (
    path: string,
    content: string,
  ) => ThemeSourceAstResult,
  /** The content fields of these same files, when the caller holds them. */
  sharedCapabilities?: () => ThemeContentCapabilityResolution,
): B1RouteAnalysis {
  return analyzeRouteModule(
    files,
    routeFile,
    backend,
    parsedModules,
    sharedSourceParser && sharedAnalysisSourceParser(sharedSourceParser),
    START_B1_PROFILE,
    sharedCapabilities,
  );
}

/** The parts of a route registry record the Astro analysis takes. */
export type B1AstroRoute = Readonly<{
  /** The route's URL path (`astroRouteRegistry`), e.g. `/about`. */
  path: string;
  /** The page file, e.g. `src/pages/about.astro`. */
  sourcePath: string;
  dynamic: boolean;
}>;

/**
 * Analyses one Astro page with the Astro profile: the same analysis as
 * `analyzeB1Route`, on the parser projection of the page
 * (`projectAstroTemplate`), with
 *
 * - `morph` trusted only from `@morph/sdk/astro` (`ASTRO_TRUSTED_MORPH_SOURCE`);
 * - the route path the caller read from the route registry, not from the
 *   source (a dynamic route has none, so no page Document field is claimed);
 * - Astro's direct-position rule and built-in `<Fragment>` (see the profile).
 *
 * `projections` holds the page's and, keyed by path, those of the `.astro`
 * modules it imports: reachability follows `.astro` imports, and an `.astro`
 * module is read only through its projection. One that is reachable without
 * a projection (or whose projection is of other content) cannot be read, so
 * every root is tainted, exactly as for an unparseable script module.
 */
export function analyzeB1AstroRoute(args: {
  files: readonly B1SourceFile[];
  route: B1AstroRoute;
  projections: ReadonlyMap<string, AstroProjection>;
  backend?: B1ScopeBackend;
  sharedCapabilities?: () => ThemeContentCapabilityResolution;
}): B1RouteAnalysis {
  const routeFile = normalizeThemeSourcePath(args.route.sourcePath);
  const contentByPath = new Map(
    args.files.map((file) => [
      normalizeThemeSourcePath(file.path),
      file.content,
    ]),
  );
  const parsedModules = new Map<string, ParsedThemeAst>();
  for (const [path, projection] of args.projections) {
    const normalized = normalizeThemeSourcePath(path);
    if (contentByPath.get(normalized) === projection.source) {
      parsedModules.set(normalized, projection.ast);
    }
  }
  const routeProjection = [...args.projections].find(
    ([path, projection]) =>
      normalizeThemeSourcePath(path) === routeFile &&
      parsedModules.get(routeFile) === projection.ast,
  )?.[1];
  if (!routeProjection) {
    return {
      routeFile,
      instances: [],
      taints: [],
      loaderOrigin: false,
      diagnostics: [`${routeFile} has no parser projection of its content`],
    };
  }
  // `dynamic` is authoritative, and the path goes through the same
  // normalisation as `morph.pages.get()`'s argument. A bracket is an Astro
  // route parameter whatever the record says, so it never names a static
  // page here (Astro only: Start's `normalizePagePath` is left as it is, Q6).
  const routePath =
    args.route.dynamic || /[[\]]/.test(args.route.path)
      ? null
      : normalizePagePath(args.route.path);
  const fallback = createAnalysisSourceParser(
    args.files.map((file) => {
      const path = normalizeThemeSourcePath(file.path);
      return path === file.path ? file : { path, content: file.content };
    }),
    parsedModules,
  );
  const projected = (
    path: string,
    content: string,
  ): ThemeSourceAstResult | null => {
    const normalized = normalizeThemeSourcePath(path);
    if (!ASTRO_MODULE.test(normalized)) return null;
    const ast = parsedModules.get(normalized);
    return ast && contentByPath.get(normalized) === content
      ? { ok: true, ast }
      : {
          ok: false,
          reason: "syntax",
          message: `${normalized}: an .astro module is read only through its parser projection`,
        };
  };
  const parser: AnalysisSourceParser = {
    read: (path, content) =>
      projected(path, content) ?? fallback.read(path, content),
    scan: (path, content) =>
      projected(path, content) ?? fallback.scan(path, content),
    keep: fallback.keep,
  };
  const analysis = analyzeRouteModule(
    args.files,
    routeFile,
    args.backend ?? buildHandScopeOracle,
    parsedModules,
    parser,
    astroB1Profile({
      template: routeProjection.template as AnyNode,
      routePath,
    }),
    args.sharedCapabilities,
  );
  return routePath === null
    ? {
        ...analysis,
        diagnostics: [
          ...analysis.diagnostics,
          `${routeFile} has no static route path; page fields are not claimed`,
        ],
      }
    : analysis;
}

function analyzeRouteModule(
  files: readonly B1SourceFile[],
  routeFile: string,
  backend: B1ScopeBackend,
  parsedModules: B1ParsedModules | undefined,
  sharedParser: AnalysisSourceParser | undefined,
  profile: B1FrameworkProfile,
  sharedCapabilities?: () => ThemeContentCapabilityResolution,
): B1RouteAnalysis {
  const normalizedRoute = normalizeThemeSourcePath(routeFile);
  const normalizedFiles = files.map((file) => ({
    path: normalizeThemeSourcePath(file.path),
    content: file.content,
    source: file,
  }));
  const filePaths = new Set(normalizedFiles.map((file) => file.path));
  const contentByPath = new Map(
    normalizedFiles.map((file) => [file.path, file.content]),
  );
  const sourceParser =
    sharedParser ??
    createAnalysisSourceParser(
      normalizedFiles.map(({ path, content }) => ({ path, content })),
      parsedModules,
    );
  const parsedSourceFor = sourceParser.read;
  const parsedAstFor = (path: string, content: string) => {
    const result = parsedSourceFor(path, content);
    return result.ok ? result.ast : null;
  };
  const contentCapabilities =
    sharedCapabilities?.() ??
    resolveThemeContentCapabilitiesFromFiles(normalizedFiles, {
      parsedAstFor,
    });
  const manifestSourceByRef = readComponentSourcePaths(
    contentByPath.get("morph.theme.json") ?? null,
  );
  const componentRefBySource = new Map(
    [...manifestSourceByRef].map(([componentRef, sourcePath]) => [
      normalizeThemeSourcePath(sourcePath),
      componentRef,
    ]),
  );
  const diagnostics: string[] = [];
  const routeSource = contentByPath.get(normalizedRoute);
  const routeEntry = normalizedFiles.find(
    (file) => file.path === normalizedRoute,
  );
  const routeAstResult = routeEntry
    ? parsedSourceFor(routeEntry.path, routeEntry.content)
    : null;
  const ast =
    parsedModules?.get(normalizedRoute) ??
    (routeAstResult?.ok ? routeAstResult.ast : null);
  if (!ast || routeSource === undefined) {
    const parseMessage =
      routeAstResult && !routeAstResult.ok ? routeAstResult.message : null;
    return {
      routeFile: normalizedRoute,
      instances: [],
      taints: [],
      loaderOrigin: false,
      diagnostics: [parseMessage ?? `${normalizedRoute} could not be parsed`],
    };
  }
  const { ctx, contentAliases } = createRouteModuleContext({
    ast,
    backend,
    path: normalizedRoute,
    files: normalizedFiles,
    filePaths,
    parsedSourceFor,
    profile,
  });
  const { loaderOrigin } = ctx;
  if (contentAliases > 1)
    diagnostics.push("content is imported more than once");
  const hasRouteRoot =
    ctx.contentBinding !== null ||
    ctx.morphBinding !== null ||
    ctx.loaderOrigin ||
    ctx.sectionHiddenBinding !== null;

  // Taints from this route and the modules it can actually reach. A separate
  // route's `content("hero")` call is a different request-root object; a
  // global scan by slot name would let unrelated page code disable this
  // route's bindings.
  const taints: TaintSet = new Set();
  collectTaints(ctx, taints);
  // A module that can change what a property read returns (an inherited
  // getter, a replaced prototype) can make any traced path stand for any
  // other. Prototypes are shared, so this holds for every module the route
  // reaches, whether or not it reads content itself.
  const taintEveryRoot = () => {
    taints.add(taintKey("content", null));
    taints.add(taintKey("loader", null));
    taints.add(taintKey("page", null));
  };
  if (changesPrototypes(ast, ctx.oracle)) taintEveryRoot();
  if (hasRouteRoot) {
    /** Whether it imports from where `content` or `morph` come from. */
    const readsContentModule = (path: string, facts: ModuleFacts) =>
      facts.importSources.some(
        (source) =>
          profile.isContentModuleSource(path, source, filePaths) ||
          profile.isMorphSource(path, source, filePaths),
      );
    const factsOf = new Map<string, ModuleFacts>();
    const factsFor = (path: string, content: string): ModuleFacts => {
      const known = factsOf.get(path);
      if (known) return known;
      // An `.astro` module's AST is its projection's, not its content's alone,
      // and another scope oracle's answers are not this one's.
      const shared =
        backend === buildHandScopeOracle && !ASTRO_MODULE.test(path);
      const digest = shared ? factsKeyFor(content) : null;
      let facts = digest ? factsByDigest.get(digest) : undefined;
      if (!facts) {
        const result = sourceParser.scan(path, content);
        facts = readModuleFacts(content, result, backend);
        if (digest) rememberFacts(digest, facts);
        if (readsContentModule(path, facts)) {
          sourceParser.keep(path, content, result);
        }
      }
      factsOf.set(path, facts);
      return facts;
    };
    const reachable = reachableThemeModules(
      normalizedRoute,
      normalizedFiles,
      filePaths,
      factsFor,
      profile,
    );
    if (reachable.unboundedDynamicImport || reachable.unparseable) {
      taints.add(taintKey("content", null));
      taints.add(taintKey("loader", null));
      taints.add(taintKey("page", null));
    }
    for (const file of normalizedFiles) {
      if (
        file.path === normalizedRoute ||
        !reachable.paths.has(file.path) ||
        !profile.isFollowedModule(file.path)
      ) {
        continue;
      }
      if (file.path === profile.trustedContentModule) continue;
      const facts = factsFor(file.path, file.content);
      if (!facts.parsed) continue;
      if (facts.changesPrototypes) taintEveryRoot();
      const parsedModule = () => {
        const result = parsedSourceFor(file.path, file.content);
        return result.ok ? result.ast : null;
      };
      const other = readsContentModule(file.path, facts)
        ? parsedModule()
        : null;
      if (other) {
        const otherPartial = {
          ast: other,
          oracle: backend(other),
          path: file.path,
        };
        const otherContent = contentImportBinding(
          otherPartial,
          filePaths,
          profile,
        );
        const otherMorph = morphImportBinding(otherPartial, filePaths, profile);
        if (otherContent.aliases > 1) taints.add(taintKey("content", null));
        if (
          otherContent.binding ||
          (profile.scansMorphOnlyModules && otherMorph)
        ) {
          collectTaints(
            {
              ...otherPartial,
              contentBinding: otherContent.binding,
              morphBinding: otherMorph,
              sectionHiddenBinding: null,
              routeBinding: null,
              loaderOrigin: false,
              routePath: null,
            },
            taints,
          );
        }
      }
      const reachesLoaderData =
        facts.importsLoaderDataApi ||
        facts.importSources.some(
          (source) =>
            resolveThemeSourceImport(file.path, source, filePaths) ===
            normalizedRoute,
        );
      if (reachesLoaderData) {
        // Only this route's own loader data matters; a module that can reach
        // router state can reach it.
        const root =
          file.path === "src/routes/__root.tsx" ? parsedModule() : null;
        if (!root || rootReadsLoaderData(root)) {
          taints.add(taintKey("loader", null));
        }
      }
    }
  }

  // Call sites.
  const instances: Array<
    Omit<B1Instance, "section" | "claims"> & { direct: boolean; pageInputKind?: "input" | "fallback" | null }
  > = [];
  const nameCounts = new Map<string, number>();
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node.type === "JSXElement") {
      const opening = node.openingElement;
      const name = opening?.name;
      if (
        name?.type === "JSXIdentifier" &&
        /^[A-Z]/.test(name.name) &&
        !profile.isBuiltInElement(ctx.oracle, name)
      ) {
        const nameIndex = nameCounts.get(name.name) ?? 0;
        nameCounts.set(name.name, nameIndex + 1);
        const target = componentTarget(ctx, opening, filePaths);
        const componentRef = target.path
          ? componentRefBySource.get(target.path)
          : undefined;
        const capability = target.path
          ? (contentCapabilities.sourceScan.capabilities[target.path] ??
            (componentRef
              ? contentCapabilities.capabilities[componentRef]
              : undefined))
          : undefined;
        const declared = capability
          ? Object.keys(capability.fields)
          : declaredFieldsOf(target.path, contentByPath, parsedAstFor);
        const sourceSlots = (opening.attributes ?? []).flatMap(
          (attribute: AnyNode) => {
            if (attribute.type !== "JSXSpreadAttribute") return [];
            const origin = resolveOrigin(ctx, attribute.argument);
            return origin.kind === "root" && origin.path.length === 1
              ? [origin.path[0]!]
              : [];
          },
        );
        const sourceRoots = (opening.attributes ?? []).flatMap(
          (attribute: AnyNode) => {
            if (attribute.type !== "JSXSpreadAttribute") return [];
            const origin = resolveOrigin(ctx, attribute.argument);
            return origin.kind === "root" && origin.path.length === 1
              ? [origin.root]
              : [];
          },
        );
        const hasUntracedSpread = (opening.attributes ?? []).some(
          (attribute: AnyNode) => {
            if (attribute.type !== "JSXSpreadAttribute") return false;
            const origin = resolveOrigin(ctx, attribute.argument);
            return (
              origin.kind !== "root" ||
              origin.path.length !== 1 ||
              isTainted(taints, origin.root, origin.path)
            );
          },
        );
        if (typeof node.start !== "number" || typeof node.end !== "number") {
          return;
        }
        instances.push({
          routeFile: normalizedRoute,
          start: node.start,
          end: node.end,
          nameIndex,
          componentName: name.name,
          componentPath: target.path,
          componentExport: target.exportName,
          declaredFields: declared,
          hasDeclaredCallsiteProps: (opening.attributes ?? []).some(
            (attribute: AnyNode) =>
              attribute.type === "JSXAttribute" &&
              attribute.name?.type === "JSXIdentifier" &&
              declared.includes(attribute.name.name),
          ),
          sourceSlots: [...new Set(sourceSlots)],
          sourceRoots: [...new Set(sourceRoots)],
          hasUntracedSpread,
          props: propsAtCallSite(
            ctx,
            opening,
            declared,
            taints,
            hasSuspensionOutsideNestedFunction(node),
          ),
          pageInputKind: profile.pageInputKind?.(ctx, node),
          direct: profile.isDirectPosition(ctx, node, [
            ...new Set(sourceSlots),
          ]),
        });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "leadingComments" ||
        key === "trailingComments"
      )
        continue;
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(profile.instanceRoot(ast));

  // Sections: one slot per instance, one instance per slot.
  const slotUses = new Map<string, number>();
  const sectionOf = (instance: (typeof instances)[number]): string | null => {
    // Section identity and field provenance are separate proofs. An explicit,
    // unique section root still identifies this structural instance even if
    // a later untraced spread may override its props; propsAtCallSite marks
    // those fields unknown, so the wrapper can be selected/reordered without
    // advertising a field write that the source cannot prove. Multiple known
    // roots remain ambiguous and are refused below. Loader spreads retain the
    // existing stricter rule: if any spread at the call site is untraced, the
    // route value no longer proves that this element belongs to the section.
    if (
      instance.hasUntracedSpread &&
      instance.sourceRoots.includes("loader")
    ) {
      return null;
    }
    if (instance.sourceSlots.length > 1) return null;
    if (instance.sourceSlots.length === 1) {
      const slot = instance.sourceSlots[0]!;
      return isValidThemeContentSlotId(slot) ? slot : null;
    }
    const slots = new Set<string>();
    for (const field of instance.declaredFields) {
      const value = instance.props[field];
      if (
        value?.kind === "field" ||
        value?.kind === "spread-field" ||
        value?.kind === "derived"
      )
        slots.add(value.slot);
    }
    if (slots.size === 1) return [...slots][0]!;
    if (slots.size === 0) return null;
    return null;
  };
  const withSections = instances.map((instance) => {
    // A uniquely sourced call site still identifies which Document section
    // this rendered node came from inside a conditional or repeat. `direct`
    // remains a separate requirement for per-field edit claims below: a
    // repeated/conditional runtime instance is not one statically unique
    // field-edit target.
    const section = instance.componentPath ? sectionOf(instance) : null;
    if (section !== null) {
      slotUses.set(section, (slotUses.get(section) ?? 0) + 1);
    }
    return { instance, section };
  });

  const finished: B1Instance[] = withSections.map(({ instance, section }) => {
    const claims: Record<string, B1Claim> = {};
    for (const field of instance.declaredFields) {
      const value = instance.props[field] ?? { kind: "unset" as const };
      let claim = claimFor(value);
      if (claim.kind === "claim") {
        if (!instance.direct && !instance.pageInputKind) {
          claim = {
            kind: "none",
            state: "unknown",
            reason: "rendered inside a conditional or a loop: not one instance",
          };
        } else if (!instance.declaredFields.includes(claim.field)) {
          claim = {
            kind: "none",
            state: "unknown",
            reason: `"${claim.field}" is not a field the component declares`,
          };
        } else if (
          claim.sourceRoute !== undefined &&
          claim.sourceRoute !== ctx.routePath
        ) {
          claim = {
            kind: "none",
            state: "unknown",
            reason: "the page Document path does not match this route",
          };
        } else if ((slotUses.get(claim.slot) ?? 0) > 1) {
          claim = {
            kind: "none",
            state: "unknown",
            reason: `section "${claim.slot}" feeds more than one instance`,
          };
        } else if (claim.slot !== section) {
          claim = {
            kind: "none",
            state: "unknown",
            reason: `the instance is section "${section}"; a field of "${claim.slot}" needs a per-element section identity (protocol gap)`,
          };
        }
      }
      claims[field] = claim;
    }
    const { direct: _direct, pageInputKind, ...rest } = instance;
    const pageInput =
      pageInputKind &&
      Object.values(claims).some((claim) => claim.kind === "claim")
        ? { kind: pageInputKind, claims }
        : undefined;
    return {
      ...rest,
      section:
        section !== null && (slotUses.get(section) ?? 0) === 1 ? section : null,
      ...(pageInput ? { pageInput } : {}),
      claims: pageInput ? {} : claims,
    };
  });

  return {
    routeFile: normalizedRoute,
    instances: finished,
    taints: [...taints].sort(),
    loaderOrigin,
    diagnostics,
  };
}

/**
 * The starter's root route imports router APIs for its shell. It reaches the
 * page's loader data only through `useLoaderData`/match APIs; the shell's own
 * use of `useRouterState` etc. is checked by name, conservatively.
 */
function rootReadsLoaderData(ast: ParsedThemeAst): boolean {
  let reads = false;
  const visit = (node: AnyNode) => {
    if (reads || !node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === "Identifier" && /loaderData/i.test(node.name))
      reads = true;
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(ast.program);
  if (reads) return true;
  // Any router-state API is enough to reach every match's loader data.
  for (const statement of ast.program.body ?? []) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== ROUTER_MODULE
    )
      continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = moduleExportName(specifier.imported);
      if (imported && LOADER_DATA_APIS.has(imported)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Component side: which prop a host element of the component shows.

export type B1ComponentElement = Readonly<{
  /** Babel source offset of the host element in the component source. */
  start: number;
  /** `line:column` (1-based column) of the opening tag, as `data-morph-loc` writes it. */
  loc: string;
  prop: string;
}>;

/**
 * Host elements of a component whose single child expression is provably a
 * prop the component received (its first parameter's destructured property,
 * default allowed, never reassigned; or `props.x` of a never-reassigned
 * `props`). Scope-correct: a shadowing local of the same name is not the prop.
 */
export function componentPropElements(
  source: string,
  exportName: "default" | string,
  backend: B1ScopeBackend = buildHandScopeOracle,
  parsedAst?: ParsedThemeAst,
): { elements: B1ComponentElement[]; threadable: boolean; fn: AnyNode | null } {
  const ast = parsedAst ?? parseModule(source);
  if (!ast) return { elements: [], threadable: false, fn: null };
  const oracle = backend(ast);
  let fn: AnyNode | null = null;
  for (const statement of ast.program.body ?? []) {
    if (
      exportName === "default" &&
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "FunctionDeclaration"
    ) {
      fn = statement.declaration;
    }
    if (
      exportName !== "default" &&
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration?.type === "FunctionDeclaration" &&
      statement.declaration.id?.name === exportName
    ) {
      fn = statement.declaration;
    }
  }
  if (!fn) return { elements: [], threadable: false, fn: null };
  const first = fn.params?.[0];
  const pattern = first?.type === "AssignmentPattern" ? first.left : first;
  const threadable = pattern?.type === "ObjectPattern";

  const propOf = (expression: AnyNode): string | null => {
    const node = unwrapTs(expression);
    if (node?.type === "Identifier") {
      const binding = oracle.bindingOf(node);
      if (
        !binding ||
        binding.kind !== "param" ||
        binding.declaration !== fn ||
        binding.violations.length > 0 ||
        !threadable
      ) {
        return null;
      }
      const located = patternPathTo(pattern, binding.identifier);
      // A default is the component's own fallback for an unset prop: the
      // value shown is still the prop's whenever the prop is set.
      if (located && "keys" in located && located.keys.length === 1)
        return located.keys[0]!;
      if (located && "reason" in located && /default/.test(located.reason)) {
        const property = (pattern.properties ?? []).find(
          (p): p is Extract<AnyNode, { type: "ObjectProperty" }> =>
            p.type === "ObjectProperty" &&
            p.value?.type === "AssignmentPattern" &&
            p.value.left === binding.identifier,
        );
        const key = property ? moduleExportName(property.key) : null;
        return typeof key === "string" && property && !property.computed
          ? key
          : null;
      }
      return null;
    }
    if (isMember(node) && node.object?.type === "Identifier" && !threadable) {
      const binding = oracle.bindingOf(node.object);
      if (
        binding?.kind === "param" &&
        binding.declaration === fn &&
        binding.violations.length === 0
      ) {
        return staticKey(node);
      }
    }
    return null;
  };

  const elements: B1ComponentElement[] = [];
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === "JSXElement") {
      const name = node.openingElement?.name;
      if (name?.type === "JSXIdentifier" && /^[a-z]/.test(name.name)) {
        const meaningful = (node.children ?? []).filter(
          (child: AnyNode) =>
            !(child.type === "JSXText" && child.value.trim() === ""),
        );
        if (
          meaningful.length === 1 &&
          meaningful[0].type === "JSXExpressionContainer"
        ) {
          const prop = propOf(meaningful[0].expression);
          const position = node.openingElement.loc?.start;
          if (prop && position && typeof node.start === "number") {
            elements.push({
              start: node.start,
              loc: `${position.line}:${position.column + 1}`,
              prop,
            });
          }
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(fn.body);
  return { elements, threadable, fn };
}

// ---------------------------------------------------------------------------
// Slot uses: where a section's stored value is evaluated (M3 Hide).

/**
 * One place a module evaluates a section's value.
 *
 * Unlike a claim this is not about which prop shows which field: it answers
 * "does anything read this section, and where". Hiding a section removes its
 * values from what the page receives, so every place listed here would read
 * `undefined` while it is hidden.
 */
export type B1SlotUse = Readonly<{
  slot: string;
  root: B1Root;
  /** Source range of the expression (or declarator) that reads it. */
  start: number;
  end: number;
  line: number;
  /** Lexically inside a JSX element or fragment. */
  inJsx: boolean;
  /**
   * How the value is reached:
   * - `content-call`: `content("slot")` itself;
   * - `page-member`: `<page>.slot`, on a local that holds the whole page;
   * - `member`: a member read below one of those;
   * - `binding`: bound to a local or a destructuring pattern (the declarator);
   * - `alias`: read through such a local;
   * - `spread`: spread into a JSX element.
   */
  via:
    "content-call" | "page-member" | "member" | "binding" | "alias" | "spread";
  /**
   * The local holding the whole page this read went through, for `page-member`
   * and `member` reads that never passed through an alias of the section.
   */
  pageLocal: string | null;
}>;

/** A root (or one section of it) handed to code this analysis does not follow. */
export type B1RootEscape = Readonly<{
  root: B1Root;
  /** The section that escapes, or null when the whole root does. */
  slot: string | null;
  start: number;
  end: number;
  line: number;
  reason: string;
}>;

/** Where a capitalised JSX element stands in its parent. */
export type B1ElementPosition =
  | "child"
  | "return"
  | "arrow-body"
  /** `!isSectionHidden("slot") && <El/>`, the Starter's own guard. */
  | "guarded"
  | "other";

export type B1SlotUseAnalysis = Readonly<{
  moduleFile: string;
  uses: readonly B1SlotUse[];
  escapes: readonly B1RootEscape[];
  loaderOrigin: boolean;
  /**
   * The declaration this module imports `content` from, if it does: its
   * specifier, where the declaration ends (for an added import beside it),
   * and whether it ends with its own semicolon (a Theme may omit them).
   */
  contentImport: Readonly<{
    source: string;
    end: number;
    semicolon: boolean;
  }> | null;
  /** Capitalised JSX elements by start offset. */
  elements: ReadonlyMap<
    number,
    Readonly<{
      end: number;
      position: B1ElementPosition;
      guardSlot: string | null;
      /** An await or yield of the enclosing function inside the element. */
      suspends: boolean;
      /** For a `guarded` element: the range of the whole check around it. */
      guard: Readonly<{ start: number; end: number }> | null;
      /**
       * The element's `key` expression, when it has one, and whether it can
       * be evaluated a second time with the same result (a name, a
       * property path of names, or a literal, on one line).
       */
      key: Readonly<{
        start: number;
        end: number;
        repeatable: boolean;
        /** A JSX string attribute's value, decoded: its spelling is not JavaScript. */
        literal?: string;
      }> | null;
    }>
  >;
  diagnostics: readonly string[];
}>;

function enclosingFunction(
  oracle: B1ScopeOracle,
  node: AnyNode,
): AnyNode | null {
  for (let at = oracle.parentOf(node); at; at = oracle.parentOf(at)) {
    if (FUNCTION_SCOPE_NODE_TYPES.has(at.type)) return at;
  }
  return null;
}

/**
 * Whether `node` is what the route's own (proven) loader returns: the body of
 * a `createServerFn().handler(fn)` function, or of the `loader` option itself.
 * Only asked once the product's loader proof holds; the loader data is then
 * followed from `Route.useLoaderData()` instead.
 */
function isLoaderReturn(oracle: B1ScopeOracle, node: AnyNode): boolean {
  const parent = oracle.parentOf(node);
  const returned =
    parent?.type === "ReturnStatement" ||
    (parent?.type === "ArrowFunctionExpression" && parent.body === node);
  if (!returned) return false;
  const fn = enclosingFunction(oracle, node);
  if (!fn) return false;
  const holder = oracle.parentOf(fn);
  if (
    isCall(holder) &&
    holder.arguments?.[0] === fn &&
    isMember(holder.callee) &&
    staticKey(holder.callee) === "handler"
  ) {
    return true;
  }
  return (
    holder?.type === "ObjectProperty" &&
    holder.value === fn &&
    !holder.computed &&
    moduleExportName(holder.key) === "loader"
  );
}

function topLevelPatternKey(pattern: AnyNode, target: AnyNode): string | null {
  if (pattern?.type !== "ObjectPattern") return null;
  for (const property of pattern.properties ?? []) {
    if (property.type === "RestElement") continue;
    if (!patternPathTo(property.value, target)) continue;
    if (property.computed) {
      return property.key?.type === "StringLiteral" ? property.key.value : null;
    }
    return moduleExportName(property.key);
  }
  return null;
}

function collectSlotUses(
  ctx: ModuleContext,
  uses: B1SlotUse[],
  escapes: B1RootEscape[],
): void {
  const { oracle } = ctx;
  const lineOf = (node: AnyNode) => node.loc?.start.line ?? 0;
  const insideJsx = (node: AnyNode) => {
    for (let at = oracle.parentOf(node); at; at = oracle.parentOf(at)) {
      if (at.type === "JSXElement" || at.type === "JSXFragment") return true;
    }
    return false;
  };
  const skipTs = (start: AnyNode) => {
    let cursor = start;
    let parent = oracle.parentOf(cursor);
    while (
      parent &&
      isTransparentExpression(parent) &&
      parent.expression === cursor
    ) {
      cursor = parent;
      parent = oracle.parentOf(cursor);
    }
    return { node: cursor, parent };
  };
  const escape = (
    node: AnyNode,
    root: B1Root,
    slot: string | null,
    reason: string,
  ) => {
    if (typeof node.start !== "number" || typeof node.end !== "number") return;
    escapes.push({
      root,
      slot,
      start: node.start,
      end: node.end,
      line: lineOf(node),
      reason,
    });
  };
  const use = (
    node: AnyNode,
    root: B1Root,
    path: readonly string[],
    via: B1SlotUse["via"],
    pageLocal: string | null,
  ) => {
    if (path.length === 0) return;
    if (typeof node.start !== "number" || typeof node.end !== "number") return;
    uses.push({
      slot: path[0]!,
      root,
      start: node.start,
      end: node.end,
      line: lineOf(node),
      inJsx: insideJsx(node),
      via,
      pageLocal: via === "page-member" || via === "member" ? pageLocal : null,
    });
  };

  const visited = new Set<AnyNode>();
  /**
   * Follows the value `start` evaluates to. `pageLocal` is the local holding
   * the whole root when `start` is a reference to it; `via` is how `start`
   * itself was reached.
   */
  const follow = (
    start: AnyNode,
    root: B1Root,
    path: readonly string[],
    via: B1SlotUse["via"],
    pageLocal: string | null,
  ): void => {
    if (visited.has(start)) return;
    visited.add(start);
    use(start, root, path, via, pageLocal);
    const slot = path[0] ?? null;
    const { node, parent } = skipTs(start);
    if (!parent) return escape(node, root, slot, "no parent");
    switch (parent.type) {
      case "MemberExpression":
      case "OptionalMemberExpression": {
        // A computed key: the value is read, not handed on.
        if (parent.object !== node) return;
        const key = staticKey(parent);
        if (key === null) {
          if (path.length === 0) {
            return escape(parent, root, null, "a computed member key");
          }
          return use(parent, root, path, "member", pageLocal);
        }
        const child = [...path, key];
        // Below an alias stays an alias; below `content("x")` or a page
        // member it is a member read of the same chain.
        const childVia: B1SlotUse["via"] =
          via === "alias" || via === "spread"
            ? "alias"
            : via === "content-call"
              ? "member"
              : path.length === 0
                ? "page-member"
                : "member";
        const grand = oracle.parentOf(parent);
        if (
          (grand?.type === "AssignmentExpression" && grand.left === parent) ||
          grand?.type === "UpdateExpression" ||
          (grand?.type === "UnaryExpression" && grand.operator === "delete") ||
          ((grand?.type === "ForInStatement" ||
            grand?.type === "ForOfStatement") &&
            grand.left === parent)
        ) {
          // Written, not read; still a place that touches the section.
          return use(parent, root, child, childVia, pageLocal);
        }
        if (isCall(grand) && grand.callee === parent) {
          if (path.length === 0) {
            return escape(parent, root, null, "a method is called on it");
          }
          return use(parent, root, child, childVia, pageLocal);
        }
        return follow(parent, root, child, childVia, pageLocal);
      }
      case "VariableDeclarator": {
        if (parent.init !== node) return escape(node, root, slot, "declared");
        const pattern = parent.id;
        if (pattern?.type === "Identifier") {
          const binding = oracle.bindingOf(pattern);
          if (!binding || binding.violations.length > 0) {
            return escape(
              parent,
              root,
              slot,
              "assigned to a local that changes",
            );
          }
          use(parent, root, path, "binding", null);
          for (const reference of binding.references) {
            follow(
              reference,
              root,
              path,
              path.length === 0 ? "member" : "alias",
              path.length === 0 ? pattern.name : null,
            );
          }
          return;
        }
        if (pattern?.type !== "ObjectPattern") {
          return escape(parent, root, slot, "destructured as an array");
        }
        const ids: AnyNode[] = [];
        const collect = (value: AnyNode | null | undefined) => {
          if (!value) return;
          if (value.type === "Identifier") ids.push(value);
          else if (value.type === "ObjectPattern")
            for (const p of value.properties ?? [])
              collect(p.type === "RestElement" ? p.argument : p.value);
          else if (value.type === "ArrayPattern")
            for (const e of value.elements ?? []) collect(e);
          else if (value.type === "AssignmentPattern") collect(value.left);
          else if (value.type === "RestElement") collect(value.argument);
        };
        collect(pattern);
        for (const id of ids) {
          const located = patternPathTo(pattern, id);
          if (!located || "reason" in located) {
            escape(
              parent,
              root,
              slot ?? topLevelPatternKey(pattern, id),
              located && "reason" in located
                ? located.reason
                : "not found in its pattern",
            );
            continue;
          }
          const full = [...path, ...located.keys];
          const binding = oracle.bindingOf(id);
          if (!binding || binding.violations.length > 0) {
            escape(
              parent,
              root,
              full[0] ?? null,
              "destructured into a local that changes",
            );
            continue;
          }
          use(parent, root, full, "binding", null);
          for (const reference of binding.references) {
            follow(
              reference,
              root,
              full,
              full.length === 0 ? "member" : "alias",
              full.length === 0 && id.type === "Identifier" ? id.name : null,
            );
          }
        }
        return;
      }
      case "JSXSpreadAttribute":
        if (path.length === 0) {
          return escape(
            node,
            root,
            null,
            "the whole page is spread into an element",
          );
        }
        return use(node, root, path, "spread", null);
      case "SpreadElement":
        return escape(node, root, slot, "copied into another value");
      case "JSXExpressionContainer":
        if (path.length === 0) {
          return escape(
            node,
            root,
            null,
            "the whole page is handed to an element",
          );
        }
        return;
      case "TemplateLiteral":
      case "BinaryExpression":
      case "UnaryExpression":
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "SwitchStatement":
      case "SwitchCase":
      case "ExpressionStatement":
        return;
      case "LogicalExpression":
      case "AwaitExpression":
        return follow(parent, root, path, via, pageLocal);
      case "ConditionalExpression":
        return parent.test === node
          ? undefined
          : follow(parent, root, path, via, pageLocal);
      case "SequenceExpression": {
        const last = parent.expressions?.[parent.expressions.length - 1];
        return last === node
          ? follow(parent, root, path, via, pageLocal)
          : undefined;
      }
      default:
        // A call argument, a return, an array element, a property value…:
        // the value reaches code this analysis does not follow. A field
        // value read this way is already listed where it is read; a whole
        // page or a whole section cannot be followed any further.
        if (path.length === 0) {
          if (
            root === "page" &&
            ctx.loaderOrigin &&
            isLoaderReturn(oracle, node)
          ) {
            return;
          }
          return escape(
            node,
            root,
            null,
            "handed to code Morph does not follow",
          );
        }
        if (path.length === 1) {
          return escape(
            node,
            root,
            slot,
            "the section is handed to code Morph does not follow",
          );
        }
        return;
    }
  };

  if (ctx.contentBinding) {
    for (const reference of ctx.contentBinding.references) {
      const parent = oracle.parentOf(reference);
      const args = isCall(parent) ? (parent.arguments ?? []) : [];
      if (
        isCall(parent) &&
        parent.callee === reference &&
        args.length === 1 &&
        args[0]?.type === "StringLiteral"
      ) {
        follow(parent, "content", [args[0].value], "content-call", null);
      } else {
        escape(
          reference,
          "content",
          null,
          "content() is used other than with one literal slot",
        );
      }
    }
  }
  if (ctx.morphBinding) {
    for (const reference of ctx.morphBinding.references) {
      const pages = oracle.parentOf(reference);
      const get = pages ? oracle.parentOf(pages) : null;
      const call = get ? oracle.parentOf(get) : null;
      const args = isCall(call) ? (call.arguments ?? []) : [];
      if (
        isMember(pages) &&
        pages.object === reference &&
        staticKey(pages) === "pages" &&
        isMember(get) &&
        get.object === pages &&
        staticKey(get) === "get" &&
        isCall(call) &&
        call.callee === get &&
        args.length === 1 &&
        args[0]?.type === "StringLiteral"
      ) {
        follow(call, "page", [], "member", null);
      } else {
        escape(
          reference,
          "page",
          null,
          'morph is used other than as morph.pages.get("/path")',
        );
      }
    }
  }
  if (ctx.routeBinding && ctx.loaderOrigin) {
    for (const reference of ctx.routeBinding.references) {
      const parent = oracle.parentOf(reference);
      const grand = parent ? oracle.parentOf(parent) : null;
      const hook =
        isMember(parent) && parent.object === reference
          ? staticKey(parent)
          : null;
      if (
        hook === "useLoaderData" &&
        isCall(grand) &&
        grand.callee === parent
      ) {
        if ((grand.arguments ?? []).length === 0) {
          follow(grand, "loader", [], "member", null);
        } else {
          escape(grand, "loader", null, "useLoaderData() with a selector");
        }
      } else if (
        hook &&
        ROUTE_HOOKS_WITHOUT_DATA.has(hook) &&
        isCall(grand) &&
        grand.callee === parent
      ) {
        continue;
      } else {
        escape(
          reference,
          "loader",
          null,
          "Route is used other than for its hooks",
        );
      }
    }
  }
}

function elementPositions(ctx: ModuleContext): B1SlotUseAnalysis["elements"] {
  const { oracle } = ctx;
  const out = new Map<
    number,
    {
      end: number;
      position: B1ElementPosition;
      guardSlot: string | null;
      suspends: boolean;
      guard: { start: number; end: number } | null;
      key: {
        start: number;
        end: number;
        repeatable: boolean;
        literal?: string;
      } | null;
    }
  >();
  const repeatable = (node: AnyNode): boolean => {
    const value = unwrapTs(node);
    if (!value) return false;
    if (
      value.type === "Identifier" ||
      value.type === "StringLiteral" ||
      value.type === "NumericLiteral" ||
      value.type === "ThisExpression"
    ) {
      return true;
    }
    if (value.type === "TemplateLiteral") {
      return (value.expressions ?? []).every(repeatable);
    }
    if (value.type === "MemberExpression" || value.type === "OptionalMemberExpression") {
      return (
        repeatable(value.object) &&
        (!value.computed ||
          value.property?.type === "StringLiteral" ||
          value.property?.type === "NumericLiteral")
      );
    }
    return false;
  };
  const keyOf = (opening: AnyNode) => {
    const attributes: AnyNode[] =
      (opening as { attributes?: AnyNode[] } | null)?.attributes ?? [];
    const attribute = attributes.find(
      (candidate: AnyNode) =>
        candidate.type === "JSXAttribute" &&
        candidate.name?.type === "JSXIdentifier" &&
        candidate.name.name === "key",
    );
    if (!attribute) return null;
    const value = (
      attribute as unknown as {
        value?: { type?: string; expression?: unknown } | null;
      }
    ).value;
    const expression = (
      value?.type === "JSXExpressionContainer" ? value.expression : value
    ) as AnyNode | null | undefined;
    if (
      !expression ||
      typeof expression.start !== "number" ||
      typeof expression.end !== "number"
    ) {
      return { start: 0, end: 0, repeatable: false };
    }
    if (value?.type === "StringLiteral") {
      return {
        start: expression.start as number,
        end: expression.end as number,
        repeatable: true,
        literal: String((expression as { value?: unknown }).value ?? ""),
      };
    }
    return {
      start: expression.start as number,
      end: expression.end as number,
      repeatable:
        repeatable(expression) &&
        expression.loc?.start?.line === expression.loc?.end?.line,
    };
  };
  const guardSlotOf = (
    parent: AnyNode | null,
    element: AnyNode,
  ): string | null => {
    if (
      parent?.type !== "LogicalExpression" ||
      parent.operator !== "&&" ||
      parent.right !== element ||
      !ctx.sectionHiddenBinding
    ) {
      return null;
    }
    let guard = unwrapTs(parent.left);
    if (guard.type !== "UnaryExpression" || guard.operator !== "!") return null;
    guard = unwrapTs(guard.argument);
    if (
      !isCall(guard) ||
      guard.callee?.type !== "Identifier" ||
      oracle.bindingOf(guard.callee) !== ctx.sectionHiddenBinding ||
      (guard.arguments ?? []).length !== 1 ||
      guard.arguments[0]?.type !== "StringLiteral"
    ) {
      return null;
    }
    return guard.arguments[0].value;
  };
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (
      node.type === "JSXElement" &&
      node.openingElement?.name?.type === "JSXIdentifier" &&
      /^[A-Z]/.test(node.openingElement.name.name) &&
      typeof node.start === "number" &&
      typeof node.end === "number"
    ) {
      // Parentheses are not nodes in this AST. A type wrapper around an
      // element leaves it "other".
      const parent = oracle.parentOf(node);
      const guardSlot = guardSlotOf(parent, node);
      const position: B1ElementPosition =
        parent?.type === "JSXElement" || parent?.type === "JSXFragment"
          ? "child"
          : parent?.type === "ReturnStatement"
            ? "return"
            : parent?.type === "ArrowFunctionExpression" && parent.body === node
              ? "arrow-body"
              : guardSlot !== null
                ? "guarded"
                : "other";
      out.set(node.start, {
        end: node.end,
        position,
        guardSlot,
        suspends: hasSuspensionOutsideNestedFunction(node),
        guard:
          position === "guarded" &&
          typeof parent?.start === "number" &&
          typeof parent?.end === "number"
            ? { start: parent.start as number, end: parent.end as number }
            : null,
        key: keyOf(node.openingElement),
      });
    }
    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments"
      ) {
        continue;
      }
      if (value && typeof value === "object") visit(value);
    }
  };
  visit(ctx.ast.program);
  return out;
}

/**
 * Every place one module evaluates a section's value, through the same roots
 * and bindings as `analyzeB1Route` (`content("slot")`, the proven loader's
 * `Route.useLoaderData()`, `morph.pages.get("/path")`), and every place a
 * root is handed to code this analysis does not follow.
 *
 * Read-only and conservative: it never says a use is safe, only where it is.
 * The Hide capability (`theme-hide-capability.ts`) decides from it.
 */
export function analyzeB1SlotUses(
  files: readonly B1SourceFile[],
  moduleFile: string,
  options: Readonly<{
    backend?: B1ScopeBackend;
    sharedSourceParser?: (
      path: string,
      content: string,
    ) => ThemeSourceAstResult;
  }> = {},
): B1SlotUseAnalysis {
  const normalizedModule = normalizeThemeSourcePath(moduleFile);
  const normalizedFiles = files.map((file) => ({
    path: normalizeThemeSourcePath(file.path),
    content: file.content,
  }));
  const filePaths = new Set(normalizedFiles.map((file) => file.path));
  const parsedSourceFor =
    options.sharedSourceParser ??
    createAnalysisSourceParser(normalizedFiles).read;
  const entry = normalizedFiles.find((file) => file.path === normalizedModule);
  const parsed = entry ? parsedSourceFor(entry.path, entry.content) : null;
  if (!entry || !parsed?.ok) {
    return {
      moduleFile: normalizedModule,
      uses: [],
      escapes: [],
      loaderOrigin: false,
      contentImport: null,
      elements: new Map(),
      diagnostics: [
        parsed && !parsed.ok
          ? parsed.message
          : `${normalizedModule} could not be parsed`,
      ],
    };
  }
  const { ctx, contentAliases } = createRouteModuleContext({
    ast: parsed.ast,
    backend: options.backend ?? buildHandScopeOracle,
    path: normalizedModule,
    files: normalizedFiles,
    filePaths,
    parsedSourceFor,
  });
  const diagnostics: string[] = [];
  if (contentAliases > 1) {
    diagnostics.push("content is imported more than once");
  }
  if (ctx.oracle.hasDirectEval) diagnostics.push("direct eval");
  const uses: B1SlotUse[] = [];
  const escapes: B1RootEscape[] = [];
  collectSlotUses(ctx, uses, escapes);

  let contentImport: B1SlotUseAnalysis["contentImport"] = null;
  if (ctx.contentBinding) {
    for (const statement of parsed.ast.program.body ?? []) {
      if (
        statement.type === "ImportDeclaration" &&
        (statement.specifiers ?? []).some(
          (specifier: AnyNode) =>
            specifier.type === "ImportSpecifier" &&
            ctx.oracle.bindingOf(specifier.local) === ctx.contentBinding,
        )
      ) {
        contentImport =
          typeof statement.end === "number"
            ? {
                source: statement.source.value,
                end: statement.end,
                semicolon: entry.content[statement.end - 1] === ";",
              }
            : null;
      }
    }
  }
  return {
    moduleFile: normalizedModule,
    uses,
    escapes,
    loaderOrigin: ctx.loaderOrigin,
    contentImport,
    elements: elementPositions(ctx),
    diagnostics,
  };
}
