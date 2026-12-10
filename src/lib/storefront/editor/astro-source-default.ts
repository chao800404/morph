import {
  declarationCounts,
  normalizeThemeSourcePath,
  resolveThemeSourceImport,
  walk,
} from "../ast/theme-content-binding";
import { astroPropsObjectPattern } from "../ast/object-position-binding";
import {
  parseAstroTemplate,
  type AstroParserBinding,
} from "../source-language/astro-parser-client";
import {
  projectAstroTemplate,
  type AstroProjection,
} from "../source-language/astro-source-language";
import {
  attributeOverride,
  describeSourceDefaultRefusal,
  importedComponentCallSites,
  type ProvenSourceDefaultPatch,
  type SourceDefaultRefusal,
} from "./source-default-control";
import { patchStringLiteralAt } from "./source-default-node";
import { parseSource, type AnyNode } from "./text-promotion";

/**
 * D2 row 31, `source-default-control.ts` on an `.astro` component: whether
 * the value a declared field shows is the component's own default,
 *
 *     const { label = "Read more" } = Astro.props;
 *
 * and, when it is, the edit that rewrites that string literal.
 *
 * The same contract as Start (content binding contract, ROADMAP 1.2): proven
 * per field only when every place in the workspace that renders the
 * component is a plain element that passes neither an attribute of that name
 * nor a spread that could carry it. The same call-site rules decide it
 * (`importedComponentCallSites`, `attributeOverride`), asked of each
 * `.astro` module's projection: its frontmatter imports and its template as
 * JSX, at the source's own offsets. What cannot be proven is controlled by
 * code: never guessed at, never written.
 *
 * `.astro` cannot be read without the parser Worker, so every reading here
 * goes through `project`; a module it cannot read leaves the call sites
 * unknown. The Inspector's answer (`analyzeAstroSourceDefaults`, in Core's
 * binding view) and the write (`proveAndPatchAstroSourceDefault`) ask the
 * same functions and cannot disagree.
 */

/** One `.astro` module's projection, or null when it cannot be read now. */
export type AstroModuleReader = (
  path: string,
  source: string,
) => Promise<AstroProjection | null>;

/**
 * A reader over the parser binding, answering from `known` (projections of
 * the same snapshot already made) first. At most `limit` modules are sent to
 * the parser, which has one slot: past that every module is unreadable, and
 * the caller's answer is "unknown", never a guess.
 */
export function astroModuleReader(args: {
  binding: AstroParserBinding | null | undefined;
  known?: ReadonlyMap<string, AstroProjection>;
  limit?: number;
}): AstroModuleReader {
  const made = new Map<string, AstroProjection | null>();
  let asked = 0;
  const limit = args.limit ?? ASTRO_SOURCE_DEFAULT_PARSE_LIMIT;
  return async (path, source) => {
    const known = args.known?.get(path);
    if (known && known.source === source) return known;
    const key = `${path}\u0000${source}`;
    if (made.has(key)) return made.get(key) ?? null;
    if (asked >= limit) return null;
    asked += 1;
    const outcome = await parseAstroTemplate(args.binding, source);
    const projection =
      outcome.status === "confirmed"
        ? projectAstroTemplate(source, outcome.result)
        : null;
    const result = projection?.ok ? projection : null;
    made.set(key, result);
    return result;
  };
}

/** How many modules one question may send to the parser. */
export const ASTRO_SOURCE_DEFAULT_PARSE_LIMIT = 48;

const SCRIPT_FILE = /\.(tsx|ts|jsx|js|mjs|cjs|mts|cts)$/;
/** Loads modules by pattern: what it reaches cannot be read from a name. */
const GLOB_LOADER = /import\.meta\.glob|Astro\.glob/;

type DefaultLiteral = Readonly<{
  value: string;
  /** The literal's range in the source, quotes included. */
  start: number;
  end: number;
  quote: string;
}>;

/**
 * The string literal default `fieldKey` has in the component's frontmatter
 * destructure, or null: no single `const { … } = Astro.props`, no default
 * for the field, a default that is not a plain string literal, or a local
 * the frontmatter declares twice or assigns again (the literal is then not
 * what the template shows).
 */
function astroDefaultLiteral(
  projection: AstroProjection,
  fieldKey: string,
): DefaultLiteral | null {
  const ast = projection.ast as AnyNode;
  const declarations = declarationCounts(ast);
  const pattern = astroPropsObjectPattern(ast, declarations);
  if (!pattern) return null;
  const matches = (pattern.properties ?? []).filter(
    (property: AnyNode) =>
      property?.type === "ObjectProperty" &&
      !property.computed &&
      ((property.key?.type === "Identifier" &&
        property.key.name === fieldKey) ||
        (property.key?.type === "StringLiteral" &&
          property.key.value === fieldKey)),
  );
  if (matches.length !== 1) return null;
  // A rest element could not hold the key (it is named), but a pattern this
  // does not read in full is not one to rewrite a default in.
  if (
    (pattern.properties ?? []).some(
      (property: AnyNode) =>
        property?.type !== "ObjectProperty" &&
        property?.type !== "RestElement",
    )
  ) {
    return null;
  }
  const value = matches[0].value;
  if (
    value?.type !== "AssignmentPattern" ||
    value.left?.type !== "Identifier" ||
    value.right?.type !== "StringLiteral"
  ) {
    return null;
  }
  const local = value.left.name as string;
  if (declarations.get(local) !== 1) return null;
  let rewritten = false;
  walk(ast.program, (node) => {
    if (
      (node?.type === "AssignmentExpression" &&
        node.left?.type === "Identifier" &&
        node.left.name === local) ||
      (node?.type === "UpdateExpression" &&
        node.argument?.type === "Identifier" &&
        node.argument.name === local)
    ) {
      rewritten = true;
    }
  });
  if (rewritten) return null;
  const literal = value.right;
  const { start, end } = literal as { start?: number; end?: number };
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    typeof literal.value !== "string" ||
    projection.synthetic.has(literal)
  ) {
    return null;
  }
  // The range must be this very literal in the source: a quote at each end,
  // and the text between them the literal Babel read.
  const text = projection.source.slice(start, end);
  const quote = text[0];
  if (
    (quote !== '"' && quote !== "'") ||
    text.length < 2 ||
    text[text.length - 1] !== quote ||
    literal.extra?.raw !== text
  ) {
    return null;
  }
  return { value: literal.value, start, end, quote };
}

type CallSites = { unknown: true } | { unknown: false; elements: AnyNode[] };

const UNKNOWN: CallSites = { unknown: true };

/** Whether a script module imports, re-exports or loads the component. */
function scriptModuleReaches(
  ast: AnyNode,
  filePath: string,
  componentPath: string,
  filePaths: ReadonlySet<string>,
): boolean {
  const fileName = componentPath.split("/").pop()!;
  const names = (specifier: unknown): boolean => {
    if (typeof specifier !== "string") return false;
    if (specifier.startsWith(".")) {
      return (
        resolveThemeSourceImport(filePath, specifier, filePaths) ===
        componentPath
      );
    }
    // An alias or a package path this cannot resolve: by its file name.
    return specifier.split("/").pop() === fileName;
  };
  let reaches = false;
  walk(ast.program, (node) => {
    if (reaches) return;
    if (
      (node?.type === "ImportDeclaration" ||
        node?.type === "ExportNamedDeclaration" ||
        node?.type === "ExportAllDeclaration" ||
        node?.type === "ImportExpression") &&
      names(node.source?.value)
    ) {
      reaches = true;
    }
    if (
      node?.type === "CallExpression" &&
      (node.callee?.type === "Import" ||
        (node.callee?.type === "Identifier" &&
          node.callee.name === "require")) &&
      names(node.arguments?.[0]?.value)
    ) {
      reaches = true;
    }
  });
  return reaches;
}

/**
 * Every element in the workspace that renders the component, or unknown.
 *
 * Unknown when any module loads modules by pattern (`import.meta.glob`,
 * `Astro.glob`), the component renders itself (`Astro.self`), a script
 * module imports or re-exports it (where it then renders cannot be read
 * here), any other kind of file names it, a module naming it cannot be read,
 * or nothing renders it at all.
 */
async function astroCallSites(args: {
  files: readonly Readonly<{ path: string; content?: string | null }>[];
  componentPath: string;
  componentSource: string;
  project: AstroModuleReader;
}): Promise<CallSites> {
  const { componentPath } = args;
  const fileName = componentPath.split("/").pop()!;
  const filePaths = new Set(
    args.files.map((file) => normalizeThemeSourcePath(file.path)),
  );
  if (/\bAstro\s*\.\s*self\b/.test(args.componentSource)) return UNKNOWN;
  const elements: AnyNode[] = [];
  for (const file of args.files) {
    const path = normalizeThemeSourcePath(file.path);
    const content = file.content;
    if (typeof content !== "string") continue;
    if (!path.startsWith("src/")) continue;
    const isAstro = path.endsWith(".astro");
    const isScript = SCRIPT_FILE.test(path);
    if ((isAstro || isScript) && GLOB_LOADER.test(content)) return UNKNOWN;
    if (path === componentPath) continue;
    if (!content.includes(fileName)) continue;
    if (isAstro) {
      const projection = await args.project(path, content);
      if (!projection) return UNKNOWN;
      const found = importedComponentCallSites(
        projection.ast as AnyNode,
        path,
        componentPath,
        filePaths,
      );
      if (found.unknown) return UNKNOWN;
      elements.push(...found.elements);
      continue;
    }
    if (isScript) {
      const ast = parseSource(content);
      if (!ast) return UNKNOWN;
      if (scriptModuleReaches(ast, path, componentPath, filePaths)) {
        return UNKNOWN;
      }
      continue;
    }
    // Markdown, MDX, JSON, anything else that names the file.
    return UNKNOWN;
  }
  return elements.length === 0 ? UNKNOWN : { unknown: false, elements };
}

function overrideAmong(
  elements: readonly AnyNode[],
  fieldKey: string,
): SourceDefaultRefusal | null {
  let passed = false;
  for (const element of elements) {
    const override = attributeOverride(element, fieldKey);
    if (override === "spread-by-caller") return "spread-by-caller";
    if (override === "passed-by-caller") passed = true;
  }
  return passed ? "passed-by-caller" : null;
}

export type AstroSourceDefaultControl =
  | Readonly<{ status: "default"; value: string; start: number; end: number }>
  | Readonly<{ status: "code-controlled"; reason: SourceDefaultRefusal }>;

/**
 * For each field, whether the value on screen is the `.astro` component's
 * own default, and so whether rewriting that default is an edit of what the
 * author sees. The Inspector's answer; the write proves it again.
 */
export async function analyzeAstroSourceDefaults(input: {
  files: readonly Readonly<{ path: string; content?: string | null }>[];
  componentSourcePath: string;
  fieldKeys: readonly string[];
  project: AstroModuleReader;
}): Promise<Record<string, AstroSourceDefaultControl>> {
  const refuseAll = (reason: SourceDefaultRefusal) =>
    Object.fromEntries(
      input.fieldKeys.map((key) => [
        key,
        { status: "code-controlled", reason } as const,
      ]),
    );
  const componentPath = normalizeThemeSourcePath(input.componentSourcePath);
  const componentSource = input.files.find(
    (file) => normalizeThemeSourcePath(file.path) === componentPath,
  )?.content;
  if (typeof componentSource !== "string" || !componentPath.endsWith(".astro")) {
    return refuseAll("call-site-unknown");
  }
  if (input.fieldKeys.length === 0) return {};
  const projection = await input.project(componentPath, componentSource);
  if (!projection) return refuseAll("call-site-unknown");
  const literals = new Map(
    input.fieldKeys.map((key) => [key, astroDefaultLiteral(projection, key)]),
  );
  // No field has a default to rewrite: the call sites are not asked.
  if ([...literals.values()].every((literal) => literal === null)) {
    return refuseAll("no-default");
  }
  const sites = await astroCallSites({
    files: input.files,
    componentPath,
    componentSource,
    project: input.project,
  });
  const result: Record<string, AstroSourceDefaultControl> = {};
  for (const key of input.fieldKeys) {
    const literal = literals.get(key) ?? null;
    if (sites.unknown) {
      result[key] = { status: "code-controlled", reason: "call-site-unknown" };
      continue;
    }
    const override = overrideAmong(sites.elements, key);
    result[key] = override
      ? { status: "code-controlled", reason: override }
      : literal
        ? {
            status: "default",
            value: literal.value,
            start: literal.start,
            end: literal.end,
          }
        : { status: "code-controlled", reason: "no-default" };
  }
  return result;
}

export type AstroProvenSourceDefaultPatch =
  | Readonly<{
      status: "ok";
      noop: boolean;
      currentDefaultValue: string;
      nextContent: string;
    }>
  | Extract<ProvenSourceDefaultPatch, { status: "refused" }>;

const refused = (
  error: Extract<ProvenSourceDefaultPatch, { status: "refused" }>["error"],
  message: string,
): AstroProvenSourceDefaultPatch => ({ status: "refused", error, message });

/**
 * `proveAndPatchSourceDefault` for an `.astro` component. Re-proves on one
 * workspace snapshot that:
 *
 * 1. the component's frontmatter states a string literal default for
 *    `fieldKey` (`astroDefaultLiteral`);
 * 2. every call site in the workspace leaves `fieldKey` out and spreads
 *    nothing (`astroCallSites`);
 * 3. `expectedCurrentDefault` is the default the source states now;
 * 4. replacing exactly the literal's range gives an `.astro` file the parser
 *    reads again, whose same destructure states `value` at the same place.
 *
 * The caller holds the snapshot's source generation and the file's id and
 * version around this, and saves `nextContent` under them.
 */
export async function proveAndPatchAstroSourceDefault(input: {
  files: readonly Readonly<{ path: string; content?: string | null }>[];
  componentSourcePath: string;
  fieldKey: string;
  expectedCurrentDefault: string;
  value: string;
  project: AstroModuleReader;
}): Promise<AstroProvenSourceDefaultPatch> {
  const componentPath = normalizeThemeSourcePath(input.componentSourcePath);
  const componentSource = input.files.find(
    (file) => normalizeThemeSourcePath(file.path) === componentPath,
  )?.content;
  if (typeof componentSource !== "string") {
    return refused(
      "SOURCE_DEFAULT_MISSING",
      `Source file "${componentPath}" is missing.`,
    );
  }
  const projection = await input.project(componentPath, componentSource);
  if (!projection) {
    return refused(
      "SOURCE_DEFAULT_UNREADABLE",
      `"${componentPath}" could not be read by the .astro parser right now.`,
    );
  }
  const literal = astroDefaultLiteral(projection, input.fieldKey);
  if (!literal) {
    return refused(
      "SOURCE_DEFAULT_MISSING",
      describeSourceDefaultRefusal("no-default"),
    );
  }
  const sites = await astroCallSites({
    files: input.files,
    componentPath,
    componentSource,
    project: input.project,
  });
  if (sites.unknown) {
    return refused(
      "SOURCE_DEFAULT_CALL_SITE_UNKNOWN",
      describeSourceDefaultRefusal("call-site-unknown"),
    );
  }
  const override = overrideAmong(sites.elements, input.fieldKey);
  if (override === "spread-by-caller") {
    return refused(
      "SOURCE_DEFAULT_SPREAD_BY_CALLER",
      describeSourceDefaultRefusal("spread-by-caller"),
    );
  }
  if (override === "passed-by-caller") {
    return refused(
      "SOURCE_DEFAULT_PASSED_BY_CALLER",
      describeSourceDefaultRefusal("passed-by-caller"),
    );
  }
  if (literal.value !== input.expectedCurrentDefault) {
    return refused(
      "SOURCE_DEFAULT_STALE",
      "The component's default value changed since it was selected. Reload or select the element again.",
    );
  }
  if (input.value === literal.value) {
    return {
      status: "ok",
      noop: true,
      currentDefaultValue: literal.value,
      nextContent: componentSource,
    };
  }
  const nextContent = patchStringLiteralAt(
    componentSource,
    literal,
    input.value,
  );
  const patched = await input.project(componentPath, nextContent);
  const patchedLiteral = patched
    ? astroDefaultLiteral(patched, input.fieldKey)
    : null;
  if (
    !patchedLiteral ||
    patchedLiteral.value !== input.value ||
    patchedLiteral.start !== literal.start ||
    // Nothing outside the literal moved or changed.
    nextContent.slice(0, literal.start) !==
      componentSource.slice(0, literal.start) ||
    nextContent.slice(patchedLiteral.end) !== componentSource.slice(literal.end)
  ) {
    return refused(
      "SOURCE_DEFAULT_UNREADABLE",
      "Patched source default failed AST verification.",
    );
  }
  return {
    status: "ok",
    noop: false,
    currentDefaultValue: literal.value,
    nextContent,
  };
}
