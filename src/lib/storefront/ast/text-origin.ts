/**
 * Where a text the page computes was written.
 *
 * `<h2>{title}</h2>` holds no text of its own, yet very often its text stands
 * in one place an author can name: a constant above, a row of a list, a data
 * file, or the use of the component it is in. This follows an element's
 * expressions back to that literal, so that Design edits it there.
 *
 * Only what the source proves is followed: constants, their literal members,
 * lists and their rows, imports of the Theme's own files, and props as the
 * element's own use gives them. A call of the Theme's own function is what the
 * function returns, and a value read by a key that varies is any of them (a copy
 * table by language). A sum of several values, a spread or a name that can change
 * ends the search, and the text stays read-only with its line named. Where
 * several literals remain (a condition, a list, languages), the one the page
 * shows is taken, and none when two are the same.
 *
 * An `.astro` file is parsed only on the server, so what its own source says
 * travels as `TextReference`s beside its elements; the files it imports are
 * followed in the editor, as a component's are. What it reads of `Astro.props`
 * is followed to the uses of the component on the page (`AstroComponentUse`).
 */
import { parseExpression } from "@babel/parser";

import { parseSource } from "../editor/text-promotion";
import {
  escapeAstroAttribute,
  escapeAstroText,
  readAstroEntities,
  resolveThemeImport,
  themeImportAliases,
  type AstroElement,
} from "./astro-element-source";
import type { ThemePathAliasConfig } from "../compiler/theme-path-aliases";

export type TextLiteral = Readonly<{
  /** What is replaced: a literal with its quotes, or a run of JSX text. */
  start: number;
  end: number;
  value: string;
  kind: "string" | "template" | "json" | "jsx" | "attribute";
}>;

/**
 * A step into a value: a property, a place in a list, each of what it holds,
 * or what it answers when called.
 */
type Step = string | number;
const EACH = "*";
const CALLED = "()";

/** One value an expression can have, as far as one file says. */
export type TextReference =
  | (TextLiteral & Readonly<{ from: "literal" }>)
  | Readonly<{
      from: "import";
      specifier: string;
      name: string;
      steps: readonly Step[];
      /** The import's own literal, for a picture it names. */
      at?: readonly [start: number, end: number];
    }>
  /** Read of `Astro.props`: what each use of the component gives. */
  | Readonly<{ from: "prop"; steps: readonly Step[] }>
  | Readonly<{
      from: "fields";
      fields: Readonly<Record<string, readonly TextReference[] | null>>;
    }>
  | Readonly<{
      from: "rows";
      rows: readonly (readonly TextReference[] | null)[];
      /** The list and its rows in the source. */
      start: number;
      end: number;
      spans: readonly (readonly [start: number, end: number])[];
    }>;

/** One use of an imported component in an `.astro` file. */
export type AstroComponentUse = Readonly<{
  specifier: string;
  name: string;
  /** Its name in the file, where it stands, and where each prop is given. */
  tag: string;
  start: number;
  places: Readonly<Record<string, number>>;
  /** Props may also come from a spread, which is not read. */
  spread: boolean;
  /** Null for a value the file does not prove. */
  props: Readonly<Record<string, readonly TextReference[] | null>>;
}>;

export type TextExpression = Readonly<{
  /** The braces' content in the element's own source. */
  start: number;
  end: number;
  /** Null when the source does not prove where it comes from. */
  references: readonly TextReference[] | null;
  /** Given to a component as a prop, which may or may not show it. */
  given?: true;
}>;

export type ComputedText = Readonly<{
  /** Where the expression stands, for its place in Code. */
  line: number;
  column: number;
  expression: string;
  origin: (PlacedLiteral & Readonly<{ line: number }>) | null;
  /** Without an origin: the several places that say this very text. */
  candidates?: readonly PlacedLiteral[];
}>;

export type PlacedLiteral = TextLiteral &
  Readonly<{
    path: string;
    /** Which entry of a table read by a varying key it was found under. */
    branches?: readonly string[];
    /** It says the very text the page shows. */
    seen?: true;
  }>;

export type Node = { type: string; start: number; end: number } & Record<
  string,
  any
>;

export type Module = Readonly<{
  path: string;
  source: string;
  program: Node;
  parents: ReadonlyMap<Node, Node>;
}>;

/** The parsed sources, by path. */
export type ModuleCache = Map<string, Module | null>;

/**
 * The uses and rows above an element, inside out: `src/a.tsx:3:5@0`, and
 * `#key` after it where React was given one.
 */
export type RenderPath = readonly string[];

export type Value = Readonly<{
  branches?: readonly string[];
  /** A list whose rows are drawn at other places than they are written. */
  moved?: true;
}> &
  Known;

type Known =
  | Readonly<{ kind: "node"; node: Node; module: Module; above: RenderPath }>
  | Readonly<{ kind: "prop"; steps: readonly Step[]; module: Module }>
  | Readonly<{ kind: "literal"; literal: TextLiteral; module: Module }>
  | Readonly<{ kind: "use"; element: Node; module: Module; above: RenderPath }>
  | Readonly<{
      kind: "import";
      specifier: string;
      name: string;
      steps: readonly Step[];
      module: Module;
      at?: readonly [start: number, end: number];
    }>
  /** An object or a list, as the server described it. */
  | Readonly<{
      kind: "given";
      reference: Extract<TextReference, { from: "fields" | "rows" }>;
      module: Module;
    }>
  | Readonly<{ kind: "absent" }>;

/** Null: not proven. Never an empty list. */
export type Values = readonly Value[] | null;

/** What the uses of `.astro` components say, by the file they stand in. */
export type ComponentUses = ReadonlyMap<string, readonly AstroComponentUse[]>;

const MAX_DEPTH = 40;
const MAX_VALUES = 2000;
/** How deep an object or a list given to a component is described. */
const MAX_NESTED = 4;
const MAX_REFERENCES = 4000;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

export const isFunction = (node: Node | undefined): boolean =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression" ||
  node?.type === "FunctionDeclaration";

function moduleOf(path: string, source: string, program: Node): Module {
  const parents = new Map<Node, Node>();
  const stack: Node[] = [program];
  while (stack.length > 0) {
    const node = stack.pop()!;
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key.endsWith("Comments")) continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!isNode(child) || parents.has(child)) continue;
        parents.set(child, node);
        stack.push(child);
      }
    }
  }
  return { path, source, program, parents };
}

function unwrapped(node: Node): Node {
  let inner = node;
  while (
    /^(?:TSAsExpression|TSSatisfiesExpression|TSNonNullExpression|TSTypeAssertion|ParenthesizedExpression)$/.test(
      inner.type,
    )
  ) {
    inner = inner.expression;
  }
  // `Object.freeze(value)` is the value.
  if (
    inner.type === "CallExpression" &&
    inner.arguments.length === 1 &&
    inner.callee.type === "MemberExpression" &&
    inner.callee.object.name === "Object" &&
    inner.callee.property.name === "freeze"
  ) {
    return unwrapped(inner.arguments[0]);
  }
  return inner;
}

export const keyOf = (property: Node): string | null =>
  property.computed
    ? null
    : (property.key?.name ??
      (property.key?.type === "StringLiteral" ? property.key.value : null));

/** Calls that change the places of a list's rows where it stands. */
const MOVES_ROWS =
  /^(?:sort|reverse|splice|shift|unshift|copyWithin|fill|pop)$/;

/** Lists these make hold the same rows, though not at the same places. */
const SAME_ROWS = new Set([
  "filter",
  "slice",
  "sort",
  "toSorted",
  "reverse",
  "toReversed",
]);

const PICTURE = /\.(?:avif|gif|jpe?g|png|svg|webp)(?:\?[^/]*)?$/i;
/** Whether an import or an address names a picture. */
export const namesPicture = (address: string) => PICTURE.test(address);

export class Resolver {
  private depth = 0;

  constructor(
    /** Null within one file: what it imports is answered as a reference. */
    private readonly read: ((path: string) => string | undefined) | null,
    private readonly uses: ComponentUses = new Map(),
    /** Given to read many texts of the same sources without parsing again. */
    private readonly modules: ModuleCache = new Map(),
  ) {}

  /** Some use gives a value that could not be read. */
  partial = false;
  private described = 0;
  private config: ThemePathAliasConfig | undefined;

  private get aliases(): ThemePathAliasConfig {
    return (this.config ??= themeImportAliases((path) => this.read?.(path)));
  }

  hold(module: Module): Module {
    this.modules.set(module.path, module);
    return module;
  }

  load(path: string): Module | null {
    const held = this.modules.get(path);
    if (held !== undefined) return held;
    const source = this.read?.(path);
    let program: Node | null = null;
    if (source !== undefined && path.endsWith(".json")) {
      try {
        program = parseExpression(source) as unknown as Node;
      } catch {
        program = null;
      }
    } else if (source !== undefined && /\.[cm]?[jt]sx?$/.test(path)) {
      program = (parseSource(source) as unknown as { program?: Node } | null)
        ?.program as Node | null;
    }
    const module = program ? moduleOf(path, source!, program) : null;
    this.modules.set(path, module);
    return module;
  }

  /** The values of an expression. */
  evaluate(expression: Node, module: Module, above: RenderPath): Values {
    if (this.depth >= MAX_DEPTH) return null;
    this.depth += 1;
    try {
      const node = unwrapped(expression);
      switch (node.type) {
        case "Identifier":
          return this.named(node.name, node, module, above);
        case "MemberExpression":
        case "OptionalMemberExpression": {
          const step = node.computed
            ? node.property.type === "StringLiteral" ||
              node.property.type === "NumericLiteral"
              ? node.property.value
              : EACH
            : node.property.name;
          if (step === undefined) return null;
          if (
            !this.read &&
            step === "props" &&
            node.object.type === "Identifier" &&
            node.object.name === "Astro"
          ) {
            return [{ kind: "prop", steps: [], module }];
          }
          return this.step(this.evaluate(node.object, module, above), step);
        }
        case "ConditionalExpression":
          return this.either(
            this.evaluate(node.consequent, module, above),
            this.evaluate(node.alternate, module, above),
          );
        case "LogicalExpression": {
          if (node.operator === "&&") {
            return this.evaluate(node.right, module, above);
          }
          return this.orElse(
            this.evaluate(node.left, module, above),
            () => this.evaluate(node.right, module, above),
            node.operator === "||",
          );
        }
        case "ArrayExpression": {
          // `[...list]` has the same rows, as `list.slice()` does.
          const [only, ...more] = node.elements as (Node | null)[];
          return only?.type === "SpreadElement" && more.length === 0
            ? this.evaluate(only.argument, module, above)
            : [{ kind: "node", node, module, above }];
        }
        case "CallExpression":
        case "OptionalCallExpression": {
          const { callee } = node;
          if (
            /MemberExpression$/.test(callee.type) &&
            !callee.computed &&
            SAME_ROWS.has(callee.property.name)
          ) {
            const rows = this.evaluate(callee.object, module, above);
            return rows && rows.map((value) => ({ ...value, moved: true }));
          }
          return this.step(this.evaluate(callee, module, above), CALLED);
        }
        default:
          return [{ kind: "node", node, module, above }];
      }
    } finally {
      this.depth -= 1;
    }
  }

  either(first: Values, second: Values): Values {
    if (!first || !second) return null;
    const all = [...first, ...second];
    return all.length > MAX_VALUES ? null : all;
  }

  private orElse(values: Values, other: () => Values, empty: boolean): Values {
    if (!values) return null;
    const isEmpty = (value: Value) =>
      value.kind === "absent" ||
      (value.kind === "node" &&
        (value.node.type === "NullLiteral" ||
          (value.node.type === "Identifier" &&
            value.node.name === "undefined") ||
          (empty &&
            value.node.type === "StringLiteral" &&
            value.node.value === "")));
    if (values.some((value) => value.kind === "import")) return null;
    const kept = values.filter((value) => !isEmpty(value));
    // A use may leave a prop out, so its default stands beside it.
    if (values.some((value) => value.kind === "prop")) {
      return this.either(kept, other());
    }
    if (kept.length === values.length) return kept;
    const rest = other();
    return kept.length === 0 ? rest : this.either(kept, rest);
  }

  /** What each value has at `step`. */
  step(values: Values, step: Step): Values {
    if (!values) return null;
    const found: Value[] = [];
    for (const value of values) {
      const next = this.stepOne(value, step);
      if (!next) return null;
      const { branches } = value;
      found.push(
        ...(branches
          ? next.map((inner) => ({
              ...inner,
              branches: [...branches, ...(inner.branches ?? [])],
            }))
          : next),
      );
      if (found.length > MAX_VALUES) return null;
    }
    return found.length > 0 ? found : null;
  }

  private stepOne(value: Value, step: Step): Values {
    if (value.kind === "import" || value.kind === "prop") {
      return [{ ...value, steps: [...value.steps, step] }];
    }
    if (value.kind === "use") {
      return step === CALLED || step === EACH
        ? null
        : this.prop(value, String(step));
    }
    if (value.kind === "given") {
      const { reference, module } = value;
      if (step === CALLED) return null;
      if (reference.from === "fields") {
        if (step === EACH) return null;
        return Object.hasOwn(reference.fields, step)
          ? this.fromReferences(reference.fields[step]!, module)
          : [{ kind: "absent" }];
      }
      return step === EACH
        ? reference.rows.reduce<Values>(
            (all, row) => this.either(all, this.fromReferences(row, module)),
            [],
          )
        : this.fromReferences(reference.rows[Number(step)] ?? null, module);
    }
    if (value.kind !== "node") return null;
    const { node, module, above } = value;
    if (step === CALLED) {
      return isFunction(node) ? this.returned(node, module) : null;
    }
    if (node.type === "ObjectExpression") {
      const properties = node.properties as Node[];
      if (properties.some((property) => property.type !== "ObjectProperty")) {
        return null;
      }
      if (step === EACH) {
        return properties.reduce<Values>((all, property) => {
          const found = this.evaluate(property.value, module, above);
          const branch = `${module.path}:${node.start}=${keyOf(property)}`;
          return this.either(
            all,
            found &&
              found.map((entry) => ({
                ...entry,
                branches: [branch, ...(entry.branches ?? [])],
              })),
          );
        }, []);
      }
      const named = properties.filter(
        (property) => keyOf(property) === String(step),
      );
      if (properties.some((property) => keyOf(property) === null)) return null;
      if (named.length === 0) return [{ kind: "absent" }];
      return named.length === 1
        ? this.evaluate(named[0]!.value, module, above)
        : null;
    }
    if (node.type === "ArrayExpression") {
      const rows = node.elements as (Node | null)[];
      if (rows.some((row) => !row || row.type === "SpreadElement")) return null;
      if (step !== EACH) {
        const row = rows[Number(step)];
        return row ? this.evaluate(row, module, above) : null;
      }
      return rows.reduce<Values>(
        (all, row) => this.either(all, this.evaluate(row!, module, above)),
        [],
      );
    }
    return null;
  }

  /** What the server described, to go on from here. */
  fromReferences(
    references: readonly TextReference[] | null,
    module: Module,
  ): Values {
    return (
      references &&
      references.map((reference): Value => {
        switch (reference.from) {
          case "import":
            return { kind: "import", module, ...reference };
          case "prop":
            return { kind: "prop", module, steps: reference.steps };
          case "literal":
            return { kind: "literal", module, literal: reference };
          default:
            return { kind: "given", module, reference };
        }
      })
    );
  }

  /** What a function of the Theme answers; what it is given is not followed. */
  private returned(fn: Node, module: Module): Values {
    if (fn.async || fn.generator) return null;
    if (fn.body.type !== "BlockStatement") {
      return this.evaluate(fn.body, module, []);
    }
    const answers: Node[] = [];
    for (const node of module.parents.keys()) {
      if (
        node.type === "ReturnStatement" &&
        owningFunction(node, module) === fn
      ) {
        answers.push(node);
      }
    }
    return answers.length === 0
      ? null
      : answers.reduce<Values>(
          (all, { argument }) =>
            argument
              ? this.either(all, this.evaluate(argument, module, []))
              : all,
          [],
        );
  }

  /** What the use of a component gives it. */
  private prop(
    { element, module, above }: Extract<Value, { kind: "use" }>,
    name: string,
  ): Values {
    const opening = element.openingElement as Node;
    const attributes = opening.attributes as Node[];
    if (attributes.some(({ type }) => type === "JSXSpreadAttribute")) {
      return null;
    }
    const given = attributes.filter(
      (attribute) => attribute.name?.name === name,
    );
    if (given.length > 1) return null;
    if (given.length === 0) {
      return name === "children"
        ? this.children(element, module, above)
        : [{ kind: "absent" }];
    }
    return this.given(given[0]!, module, above);
  }

  /** The value of one attribute. */
  given(attribute: Node, module: Module, above: RenderPath): Values {
    const value = attribute.value as Node | null;
    if (value?.type === "JSXExpressionContainer") {
      return this.evaluate(value.expression, module, above);
    }
    if (value?.type !== "StringLiteral") return null;
    const text = readAstroEntities(
      module.source.slice(value.start + 1, value.end - 1),
    );
    return text === null
      ? null
      : [
          {
            kind: "literal",
            module,
            literal: {
              start: value.start,
              end: value.end,
              value: text,
              kind: "attribute",
            },
          },
        ];
  }

  private children(element: Node, module: Module, above: RenderPath): Values {
    const written = (element.children as Node[]).filter(
      (child) =>
        !(child.type === "JSXText" && /^\s*$/.test(child.value)) &&
        !(
          child.type === "JSXExpressionContainer" &&
          child.expression.type === "JSXEmptyExpression"
        ),
    );
    if (written.length === 0) return [{ kind: "absent" }];
    const only = written[0]!;
    if (written.length > 1) return null;
    if (only.type === "JSXExpressionContainer") {
      return this.evaluate(only.expression, module, above);
    }
    if (only.type !== "JSXText") return null;
    const raw = module.source.slice(only.start, only.end);
    const start = only.start + /^\s*/.exec(raw)![0].length;
    const end = only.end - /\s*$/.exec(raw)![0].length;
    const text = readAstroEntities(module.source.slice(start, end));
    return text === null
      ? null
      : [
          {
            kind: "literal",
            module,
            literal: {
              start,
              end,
              value: text.replace(/\s+/g, " "),
              kind: "jsx",
            },
          },
        ];
  }

  /** The values of a name where `from` reads it. */
  private named(
    name: string,
    from: Node,
    module: Module,
    above: RenderPath,
  ): Values {
    let inside: Node = from;
    for (
      let node = module.parents.get(from);
      node;
      inside = node, node = module.parents.get(node)
    ) {
      if (isFunction(node)) {
        const params = node.params as Node[];
        const index = params.findIndex((param) => bindsName(param, name));
        // A default value reads what stands before it; not followed.
        if (index >= 0) {
          return params.includes(inside)
            ? null
            : this.bound(
                params[index]!,
                name,
                () => this.argument(node!, index, module, above),
                module,
                above,
              );
        }
        if (node.id?.name === name && node.type === "FunctionExpression") {
          return null;
        }
      } else if (/^For(?:Of|In)?Statement$|^CatchClause$/.test(node.type)) {
        const head = node.left ?? node.init ?? node.param;
        const each =
          node.type === "ForOfStatement" &&
          head.kind === "const" &&
          inside !== node.right
            ? (head.declarations[0].id as Node)
            : null;
        if (each && bindsName(each, name)) {
          const list = node.right as Node;
          return this.bound(
            each,
            name,
            () => this.step(this.evaluate(list, module, above), EACH),
            module,
            above,
          );
        }
        if (isNode(head) && declares(head, name)) return null;
      } else if (node.type === "BlockStatement" || node.type === "Program") {
        for (const statement of node.body as Node[]) {
          if (!declares(statement, name)) continue;
          return this.declared(statement, name, module, above);
        }
      }
    }
    return null;
  }

  private declared(
    statement: Node,
    name: string,
    module: Module,
    above: RenderPath,
  ): Values {
    if (statement.type === "ImportDeclaration") {
      const specifier = (statement.specifiers as Node[]).find(
        (entry) => entry.local.name === name,
      )!;
      const imported =
        specifier.type === "ImportDefaultSpecifier"
          ? "default"
          : specifier.type === "ImportNamespaceSpecifier"
            ? "*"
            : (specifier.imported.name ?? specifier.imported.value);
      return this.imported(statement.source.value, imported, module, 0, [
        statement.source.start,
        statement.source.end,
      ]);
    }
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? (statement.declaration as Node)
        : statement;
    if (declaration.type === "FunctionDeclaration") {
      return [{ kind: "node", node: declaration, module, above: [] }];
    }
    if (declaration.type !== "VariableDeclaration") return null;
    if (declaration.kind !== "const") return null;
    const declarator = (declaration.declarations as Node[]).find((entry) =>
      bindsName(entry.id, name),
    )!;
    // An own declaration is drawn once: no row or use above it is its.
    const inner = isFunction(owningFunction(declarator, module)) ? above : [];
    return this.bound(
      declarator.id,
      name,
      () =>
        declarator.init ? this.evaluate(declarator.init, module, inner) : null,
      module,
      inner,
    );
  }

  /** What a pattern gives the name, of the value it takes apart. */
  private bound(
    pattern: Node,
    name: string,
    value: () => Values,
    module: Module,
    above: RenderPath,
  ): Values {
    if (pattern.type === "Identifier") return value();
    if (pattern.type === "AssignmentPattern") {
      return this.bound(
        pattern.left,
        name,
        () =>
          this.orElse(
            value(),
            () => this.evaluate(pattern.right, module, above),
            false,
          ),
        module,
        above,
      );
    }
    if (pattern.type === "ObjectPattern") {
      const property = (pattern.properties as Node[]).find((entry) =>
        bindsName(entry.type === "RestElement" ? entry : entry.value, name),
      );
      if (!property || property.type === "RestElement") return null;
      const key = keyOf(property);
      return key === null
        ? null
        : this.bound(
            property.value,
            name,
            () => this.step(value(), key),
            module,
            above,
          );
    }
    if (pattern.type === "ArrayPattern") {
      const index = (pattern.elements as (Node | null)[]).findIndex(
        (entry) => entry && bindsName(entry, name),
      );
      const entry = pattern.elements[index] as Node;
      return entry.type === "RestElement"
        ? null
        : this.bound(
            entry,
            name,
            () => this.step(value(), index),
            module,
            above,
          );
    }
    return null;
  }

  /** What a function of the source is called with. */
  private argument(
    fn: Node,
    index: number,
    module: Module,
    above: RenderPath,
  ): Values {
    const each = iterated(fn, module);
    if (each) {
      if (index !== each.item) return null;
      const rows = this.evaluate(each.list, module, above);
      if (this.keying.has(fn)) return this.step(rows, EACH);
      const row =
        this.keyedRow(each.around ?? fn, rows, module, above) ??
        (each.inOrder && this.inWrittenOrder(rows)
          ? this.drawnRow(fn, module, above)
          : null);
      return this.step(rows, row ?? EACH);
    }
    if (index !== 0) return null;
    const use = this.usedAt(fn, above);
    return use && [use];
  }

  private readonly keying = new Set<Node>();

  /**
   * Which row the key on the page stands for. The source says which value of
   * a row its key is, and the page which key was drawn, in whatever order,
   * so this holds however the list was sorted, cut or changed before.
   */
  private keyedRow(
    fn: Node,
    rows: Values,
    module: Module,
    above: RenderPath,
  ): number | null {
    const only = rows?.length === 1 ? rows[0]! : null;
    if (only?.kind !== "node" || only.node.type !== "ArrayExpression") {
      return null;
    }
    for (const entry of above) {
      const [location, , key] = splitEntry(entry);
      if (key === null) continue;
      const at = this.elementAt(location);
      if (
        at?.module !== module ||
        at.element.start < fn.start ||
        at.element.end > fn.end ||
        !returnedBy(fn, at.element, module)
      ) {
        continue;
      }
      const given = (at.element.openingElement.attributes as Node[]).filter(
        ({ name }) => name?.name === "key",
      );
      if (given.length !== 1 || this.keying.has(fn)) return null;
      this.keying.add(fn);
      let values: Values;
      try {
        values = this.given(given[0]!, module, above);
      } finally {
        this.keying.delete(fn);
      }
      const same = new Set<number>();
      for (const value of values ?? []) {
        if (value.kind !== "node" || value.module !== only.module) return null;
        const { node } = value;
        const said =
          node.type === "NumericLiteral"
            ? String(node.value)
            : literalOf(node, value.module)?.value;
        if (said === undefined) return null;
        if (said !== key) continue;
        same.add(
          (only.node.elements as (Node | null)[]).findIndex(
            (row) => row && node.start >= row.start && node.end <= row.end,
          ),
        );
      }
      const [row] = same;
      return same.size === 1 && row! >= 0 ? row! : null;
    }
    return null;
  }

  /**
   * Which row the element is of, where each of its places draws one row.
   * Null when that is not known; the text it shows then decides.
   */
  private drawnRow(
    fn: Node,
    module: Module,
    above: RenderPath,
  ): number | null {
    for (const entry of above) {
      const [location, index] = splitEntry(entry);
      const at = this.elementAt(location);
      if (
        at?.module === module &&
        at.element.start >= fn.start &&
        at.element.end <= fn.end &&
        returnedBy(fn, at.element, module)
      ) {
        return index;
      }
    }
    return null;
  }

  /**
   * Whether the first thing drawn for a list is its first row in the source.
   * Only then does the place of a thing on the page say which row it is.
   */
  private inWrittenOrder(values: Values): boolean {
    return (
      values !== null &&
      values.every(
        (value) =>
          !value.moved &&
          value.kind !== "import" &&
          (value.kind !== "node" || !this.changedInPlace().has(value.node)),
      )
    );
  }

  private changed: { modules: number; lists: Set<Node> } | null = null;

  /** The lists that the files read so far sort, cut or swap where they are. */
  private changedInPlace(): ReadonlySet<Node> {
    const modules = [...this.modules.values()].filter((module) => !!module);
    if (this.changed?.modules === modules.length) return this.changed.lists;
    const lists = new Set<Node>();
    this.changed = { modules: modules.length, lists };
    for (const module of modules) {
      for (const node of module.parents.keys()) {
        const target =
          /^(?:Optional)?CallExpression$/.test(node.type) &&
          /MemberExpression$/.test(node.callee.type) &&
          MOVES_ROWS.test(
            node.callee.property.name ?? node.callee.property.value ?? "",
          )
            ? (node.callee.object as Node)
            : null;
        const targets = target
          ? [target]
          : node.type === "AssignmentExpression"
            ? assignedRows(node.left)
            : [];
        for (const list of targets) {
          for (const value of this.evaluate(list, module, []) ?? []) {
            // A copy made first is what is changed, not the list.
            if (value.kind === "node" && !isCopy(list)) lists.add(value.node);
          }
        }
      }
    }
    return lists;
  }

  /**
   * The list in the source whose rows the element, or a component around it,
   * is drawn for. A list sorted or filtered first does not say its order.
   */
  mapped(
    element: Node,
    module: Module,
    above: RenderPath,
    /** The same, with the element itself where it is the use of a component. */
    drawnBy: RenderPath = above,
  ): MappedRows | null {
    let fn = owningFunction(element, module);
    let drawn = element;
    while (fn) {
      const each = forOfAround(drawn, fn, module) ?? iterated(fn, module);
      if (each) {
        const { list } = each;
        const around = each.around ?? fn;
        const rows = this.evaluate(list, module, above);
        const values = rows?.flatMap((value) =>
          value.kind === "import" ? (this.follow(value) ?? [value]) : [value],
        );
        const only = values?.length === 1 ? values[0]! : null;
        if (only?.kind !== "node" || only.node.type !== "ArrayExpression") {
          return null;
        }
        return {
          path: only.module.path,
          start: only.node.start,
          row: this.keyedRow(around, rows ?? null, module, drawnBy),
          whole: returnedBy(around, drawn, module),
        };
      }
      const use = this.usedAt(fn, above);
      if (use) {
        // A component's outermost element is the whole of what it draws.
        const whole = returnedBy(fn, drawn, module);
        const found = this.mapped(
          use.element,
          use.module,
          use.above,
          above.slice(-use.above.length - 1),
        );
        return found && { ...found, whole: whole && found.whole };
      }
      drawn = fn;
      fn = owningFunction(fn, module);
    }
    return null;
  }

  /** The use of the component `fn` that drew the element. */
  usedAt(
    fn: Node,
    above: RenderPath,
  ): Extract<Value, { kind: "use" }> | null {
    for (const [index, entry] of above.entries()) {
      const at = this.elementAt(splitEntry(entry)[0]);
      const name = at?.element.openingElement.name as Node | undefined;
      if (!at || !name || !/^[A-Z]|\./.test(tagOf(name))) continue;
      if (this.component(name, at.module) === fn) {
        return {
          kind: "use",
          element: at.element,
          module: at.module,
          above: above.slice(index + 1),
        };
      }
    }
    return null;
  }

  /** The function a tag's name stands for, if the Theme's source has it. */
  component(name: Node, module: Module): Node | null {
    return name.type === "JSXIdentifier"
      ? this.componentNamed(name.name, name, module)
      : null;
  }

  private componentNamed(
    name: string,
    from: Node,
    module: Module,
  ): Node | null {
    for (
      let node: Node | undefined = from;
      node;
      node = module.parents.get(node)
    ) {
      if (node.type !== "Program" && node.type !== "BlockStatement") continue;
      for (const statement of node.body as Node[]) {
        if (!declares(statement, name)) continue;
        return this.componentIn(statement, name, module);
      }
    }
    return null;
  }

  private componentIn(
    statement: Node,
    name: string,
    module: Module,
  ): Node | null {
    if (statement.type === "ImportDeclaration") {
      const specifier = (statement.specifiers as Node[]).find(
        (entry) => entry.local.name === name,
      )!;
      if (specifier.type === "ImportNamespaceSpecifier") return null;
      return this.exportedComponent(
        module,
        statement.source.value,
        specifier.type === "ImportDefaultSpecifier"
          ? "default"
          : (specifier.imported.name ?? specifier.imported.value),
      );
    }
    const declaration = (statement.declaration ?? statement) as Node;
    if (isFunction(declaration)) return declaration;
    if (declaration.type !== "VariableDeclaration") return null;
    const init = (declaration.declarations as Node[]).find((entry) =>
      bindsName(entry.id, name),
    )?.init as Node | undefined;
    return init ? this.functionOf(init, module) : null;
  }

  /** `memo(…)`, `forwardRef(…)` and the like hold the component itself. */
  private functionOf(expression: Node, module: Module): Node | null {
    const node = unwrapped(expression);
    if (isFunction(node)) return node;
    if (node.type === "Identifier") {
      return this.componentNamed(node.name, node, module);
    }
    if (node.type === "CallExpression" && isNode(node.arguments[0])) {
      const name = node.callee.name ?? node.callee.property?.name;
      return /^(?:memo|forwardRef|observer)$/.test(name ?? "")
        ? this.functionOf(node.arguments[0], module)
        : null;
    }
    return null;
  }

  private exportedComponent(
    from: Module,
    specifier: string,
    name: string,
    hops = 0,
  ): Node | null {
    const module = this.imports(from, specifier);
    if (!module || hops > 8) return null;
    const found = exportOf(module, name);
    if (!found) return null;
    if (found.kind === "from") {
      return this.exportedComponent(
        module,
        found.specifier,
        found.name,
        hops + 1,
      );
    }
    if (found.kind === "local") {
      return this.componentNamed(found.name, found.at, module);
    }
    return this.functionOf(found.node, module);
  }

  private imports(from: Module, specifier: string): Module | null {
    if (!this.read) return null;
    const path = resolveThemeImport(from.path, specifier, (candidate) =>
      this.modules.get(candidate) !== undefined
        ? this.modules.get(candidate) !== null
        : this.read!(candidate) !== undefined,
      this.aliases,
    );
    return path ? this.load(path) : null;
  }

  /** The values of what a file of the Theme exports. */
  imported(
    specifier: string,
    name: string,
    from: Module,
    hops = 0,
    at?: readonly [start: number, end: number],
  ): Values {
    // A package's own values are not the Theme's to change.
    // Which names those are, only who can read the Theme's config knows.
    if (hops > 8) return null;
    if (!this.read || (name === "default" && namesPicture(specifier))) {
      return [
        {
          kind: "import",
          specifier,
          name,
          steps: [],
          module: from,
          ...(at ? { at } : {}),
        },
      ];
    }
    const module = this.imports(from, specifier);
    if (!module) return null;
    if (module.path.endsWith(".json")) {
      const whole: Values = [
        { kind: "node", node: module.program, module, above: [] },
      ];
      return name === "default" || name === "*"
        ? whole
        : this.step(whole, name);
    }
    if (name === "*") {
      // `import * as data`: what is asked of it next is an export.
      return [{ kind: "import", specifier, name, steps: [], module: from }];
    }
    const found = exportOf(module, name);
    if (!found) return null;
    if (found.kind === "from") {
      return this.imported(found.specifier, found.name, module, hops + 1);
    }
    return found.kind === "local"
      ? this.named(found.name, found.at, module, [])
      : this.evaluate(found.node, module, []);
  }

  elementAt(
    location: string,
  ): Readonly<{ element: Node; module: Module }> | null {
    const match = /^(.+):(\d+):(\d+)$/.exec(location);
    const module = match && this.load(match[1]!);
    if (!module) return null;
    const start = offsetAt(module.source, Number(match[2]), Number(match[3]));
    const element = elementStartingAt(module, start);
    return element && { element, module };
  }

  /** Follows what one file could only name, and says which literals remain. */
  literals(values: Values): PlacedLiteral[] | null {
    if (!values) return null;
    const found: PlacedLiteral[] = [];
    for (const value of values) {
      const under = value.branches ? { branches: value.branches } : {};
      if (value.kind === "absent") continue;
      if (value.kind === "literal") {
        found.push({ ...value.literal, path: value.module.path, ...under });
        continue;
      }
      if (value.kind === "given") return null;
      if (value.kind === "import") {
        const inner = this.literals(this.follow(value));
        if (!inner) return null;
        found.push(...inner);
        continue;
      }
      if (value.kind === "use") return null;
      if (value.kind === "prop") {
        const given = this.givenByUses(value.module.path, value.steps, 0);
        if (!given) return null;
        found.push(...given);
        continue;
      }
      const literal = literalOf(value.node, value.module);
      // An empty or a boolean branch shows nothing.
      if (/^(?:Null|Boolean)Literal$/.test(value.node.type)) continue;
      if (!literal) return null;
      found.push({ ...literal, path: value.module.path, ...under });
    }
    return found;
  }

  /** What an import of a file of the Theme is; null for a picture. */
  follow(value: Extract<Value, { kind: "import" }>): Values {
    if (value.name === "default" && namesPicture(value.specifier)) return null;
    const [first, ...rest] = value.steps;
    const whole =
      value.name === "*"
        ? typeof first === "string" &&
          first !== EACH &&
          first !== CALLED &&
          this.read
          ? this.imported(value.specifier, first, value.module)
          : null
        : this.imported(value.specifier, value.name, value.module);
    const steps = value.name === "*" ? rest : value.steps;
    return steps.reduce<Values>((all, step) => this.step(all, step), whole);
  }

  /** What the uses of the component at `path` give at `steps`. */
  private givenByUses(
    path: string,
    steps: readonly Step[],
    depth: number,
  ): PlacedLiteral[] | null {
    const [name, ...rest] = steps;
    if (
      typeof name !== "string" ||
      name === EACH ||
      name === CALLED ||
      depth > 12
    ) {
      return null;
    }
    const found: PlacedLiteral[] = [];
    let used = false;
    for (const [file, uses] of this.uses) {
      for (const use of uses) {
        if (this.componentAt(file, use.specifier, use.name) !== path) continue;
        used = true;
        // A spread may give the prop, or another value for it.
        if (use.spread) this.partial = true;
        if (!Object.hasOwn(use.props, name)) continue;
        const given = this.referenced(file, use.props[name]!, rest, depth);
        if (given) found.push(...given);
        else this.partial = true;
      }
    }
    return used ? found : null;
  }

  private referenced(
    file: string,
    references: readonly TextReference[] | null,
    steps: readonly Step[],
    depth: number,
  ): PlacedLiteral[] | null {
    if (!references) return null;
    const found: PlacedLiteral[] = [];
    const [step, ...rest] = steps;
    for (const reference of references) {
      let given: PlacedLiteral[] | null = null;
      if (reference.from === "literal") {
        if (step !== undefined) return null;
        const { from: _, ...literal } = reference;
        given = [{ ...literal, path: file }];
      } else if (reference.from === "import") {
        given = this.literals([
          {
            kind: "import",
            specifier: reference.specifier,
            name: reference.name,
            steps: [...reference.steps, ...steps],
            module: unparsed(file),
          },
        ]);
      } else if (reference.from === "prop") {
        given = this.givenByUses(
          file,
          [...reference.steps, ...steps],
          depth + 1,
        );
      } else if (step === CALLED) {
        return null;
      } else if (reference.from === "fields" && step === EACH) {
        given = [];
        for (const field of Object.values(reference.fields)) {
          const of = this.referenced(file, field, rest, depth);
          if (of) given.push(...of);
          else this.partial = true;
        }
      } else if (reference.from === "fields" && step !== undefined) {
        if (!Object.hasOwn(reference.fields, step)) continue;
        given = this.referenced(file, reference.fields[step]!, rest, depth);
      } else if (reference.from === "rows" && step === EACH) {
        given = [];
        for (const row of reference.rows) {
          const of = this.referenced(file, row, rest, depth);
          if (of) given.push(...of);
          else this.partial = true;
        }
      } else if (reference.from === "rows" && step !== undefined) {
        const row = reference.rows[Number(step)];
        given = row ? this.referenced(file, row, rest, depth) : null;
      }
      if (!given) return null;
      found.push(...given);
    }
    return found;
  }

  /** The file a component is written in, and its name there. */
  componentSource(
    from: string,
    specifier: string,
    name: string,
    hops = 0,
  ): Readonly<{ path: string; source: string; name?: string }> | null {
    if (!this.read || hops > 8) return null;
    const path = resolveThemeImport(
      from,
      specifier,
      (candidate) => this.read?.(candidate) !== undefined,
      this.aliases,
    );
    if (!path) return null;
    if (path.endsWith(".astro")) {
      const source = this.read(path);
      return source !== undefined && name === "default"
        ? { path, source }
        : null;
    }
    const module = this.load(path);
    const found = module && exportOf(module, name);
    if (!module || !found) return null;
    if (found.kind === "from") {
      return this.componentSource(path, found.specifier, found.name, hops + 1);
    }
    return {
      path,
      source: module.source,
      ...(name === "default"
        ? {}
        : { name: found.kind === "local" ? found.name : name }),
    };
  }

  /** The `.astro` file an import names, through a file that exports it on. */
  componentAt(
    from: string,
    specifier: string,
    name: string,
    hops = 0,
  ): string | null {
    const path = resolveThemeImport(
      from,
      specifier,
      (candidate) => this.read?.(candidate) !== undefined,
      this.aliases,
    );
    if (!path || hops > 8) return null;
    if (path.endsWith(".astro")) return name === "default" ? path : null;
    const module = this.load(path);
    const found = module && exportOf(module, name);
    return found?.kind === "from"
      ? this.componentAt(path, found.specifier, found.name, hops + 1)
      : null;
  }

  /**
   * The same, kept as references for whoever can read other files; objects
   * and lists `nested` deep, for what a component is given.
   */
  references(values: Values, nested = 0): TextReference[] | null {
    if (!values) return null;
    const found: TextReference[] = [];
    for (const value of values) {
      this.described += 1;
      if (this.described > MAX_REFERENCES) return null;
      if (value.kind === "prop") {
        found.push({ from: "prop", steps: value.steps });
        continue;
      }
      if (value.kind === "node" && nested > 0) {
        const { node, module, above } = value;
        const read = (inner: Node) =>
          this.references(this.evaluate(inner, module, above), nested - 1);
        if (node.type === "ObjectExpression") {
          const properties = node.properties as Node[];
          if (
            properties.some(
              (property) =>
                property.type !== "ObjectProperty" || keyOf(property) === null,
            )
          ) {
            return null;
          }
          found.push({
            from: "fields",
            fields: Object.fromEntries(
              properties.map((property) => [
                keyOf(property)!,
                read(property.value),
              ]),
            ),
          });
          continue;
        }
        if (node.type === "ArrayExpression") {
          const rows = node.elements as (Node | null)[];
          if (rows.some((row) => !row || row.type === "SpreadElement")) {
            return null;
          }
          found.push({
            from: "rows",
            rows: rows.map((row) => read(row!)),
            start: node.start,
            end: node.end,
            spans: rows.map((row) => [row!.start, row!.end]),
          });
          continue;
        }
      }
      if (value.kind === "import") {
        const { specifier, name, steps, at } = value;
        found.push({
          from: "import",
          specifier,
          name,
          steps,
          ...(at && namesPicture(specifier) ? { at } : {}),
        });
        continue;
      }
      const literals = this.literals([value]);
      if (!literals) return null;
      for (const { start, end, value: text, kind } of literals) {
        found.push({ from: "literal", start, end, value: text, kind });
      }
    }
    return found;
  }
}

export const tagOf = (name: Node): string =>
  name.type === "JSXMemberExpression"
    ? `${tagOf(name.object)}.${name.property.name}`
    : String(name.name ?? "");

export const splitEntry = (
  entry: string,
): readonly [location: string, index: number, key: string | null] => {
  const at = entry.lastIndexOf("@");
  const [index, key] = entry.slice(at + 1).split("#");
  return [
    entry.slice(0, at),
    Number(index),
    key ? decodeURIComponent(key) : null,
  ];
};

function offsetAt(source: string, line: number, column: number): number {
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const end = source.indexOf("\n", start);
    if (end < 0) return -1;
    start = end + 1;
  }
  return start + column - 1;
}

function elementStartingAt(module: Module, start: number): Node | null {
  for (const node of module.parents.keys()) {
    if (node.type === "JSXElement" && node.start === start) return node;
  }
  return null;
}

function owningFunction(node: Node, module: Module): Node | undefined {
  let above = module.parents.get(node);
  while (above && !isFunction(above)) above = module.parents.get(above);
  return above;
}

/** `[...rows, <li />]` adds one thing; `[<dt />, <dd />]` are two. */
const severalIn = (list: Node) =>
  (list.elements as (Node | null)[]).filter(
    (entry) => entry?.type !== "SpreadElement",
  ).length > 1;

/** A new list with the rows of another. */
function isCopy(expression: Node): boolean {
  const node = unwrapped(expression);
  return (
    (node.type === "ArrayExpression" &&
      node.elements[0]?.type === "SpreadElement") ||
    (node.type === "CallExpression" &&
      /^(?:filter|slice|toSorted|toReversed)$/.test(
        node.callee.property?.name ?? "",
      )) ||
    (node.type === "CallExpression" &&
      /MemberExpression$/.test(node.callee.type) &&
      isCopy(node.callee.object))
  );
}

/** The lists `list[0] = …` and `[list[0], list[1]] = …` give a row. */
function assignedRows(target: Node | null): Node[] {
  if (!target) return [];
  if (target.type === "ArrayPattern") {
    return (target.elements as (Node | null)[]).flatMap(assignedRows);
  }
  return target.type === "MemberExpression" &&
    (target.computed || target.property.name === "length")
    ? [target.object]
    : [];
}

/** Whether `element` itself is what `fn` answers for a row. */
function returnedBy(fn: Node, element: Node, module: Module): boolean {
  let node: Node | undefined = module.parents.get(element);
  while (node && node !== fn) {
    // One of several things drawn for a row is not the row's.
    if (/^JSX(?:Element|Fragment)$|^ArrayExpression$/.test(node.type)) {
      if (node.type !== "ArrayExpression" || severalIn(node)) return false;
    }
    if (isFunction(node)) return false;
    node = module.parents.get(node);
  }
  return node === fn;
}

type Iteration = Readonly<{
  list: Node;
  /** Which argument of the function is the row. */
  item: number;
  /** One thing is drawn for each row, in their order. */
  inOrder: boolean;
  /** The loop itself, where it is no function. */
  around?: Node;
}>;

/** The list a function is called for each row of. */
function iterated(fn: Node, module: Module): Iteration | null {
  const call = module.parents.get(fn);
  if (
    !call ||
    !/^(?:Optional)?CallExpression$/.test(call.type) ||
    !/MemberExpression$/.test(call.callee.type) ||
    call.callee.computed
  ) {
    return null;
  }
  const { object, property } = call.callee;
  if (call.arguments[0] === fn) {
    if (property.name === "map") {
      return { list: object, item: 0, inOrder: true };
    }
    // A row may be given no place, or several.
    if (/^(?:flatMap|forEach)$/.test(property.name)) {
      return { list: object, item: 0, inOrder: false };
    }
    if (/^reduce(?:Right)?$/.test(property.name)) {
      return { list: object, item: 1, inOrder: false };
    }
  }
  return call.arguments[1] === fn &&
    property.name === "from" &&
    object.name === "Array"
    ? { list: call.arguments[0], item: 0, inOrder: true }
    : null;
}

/** The `for … of` inside `fn` that a thing of the source is drawn in. */
function forOfAround(
  inner: Node,
  fn: Node,
  module: Module,
): Iteration | null {
  for (
    let node = module.parents.get(inner);
    node && node !== fn;
    node = module.parents.get(node)
  ) {
    if (node.type === "ForOfStatement") {
      return { list: node.right, item: 0, inOrder: false, around: node };
    }
  }
  return null;
}

function bindsName(pattern: Node | null | undefined, name: string): boolean {
  if (!pattern) return false;
  switch (pattern.type) {
    case "Identifier":
      return pattern.name === name;
    case "AssignmentPattern":
      return bindsName(pattern.left, name);
    case "RestElement":
      return bindsName(pattern.argument, name);
    case "ObjectPattern":
      return (pattern.properties as Node[]).some((entry) =>
        bindsName(entry.type === "RestElement" ? entry : entry.value, name),
      );
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).some((entry) =>
        bindsName(entry, name),
      );
    default:
      return false;
  }
}

function declares(statement: Node, name: string): boolean {
  if (statement.type === "ImportDeclaration") {
    return (statement.specifiers as Node[]).some(
      (entry) => entry.local.name === name,
    );
  }
  const declaration = /^Export(?:Named|Default)Declaration$/.test(
    statement.type,
  )
    ? (statement.declaration as Node | null)
    : statement;
  if (declaration?.type === "VariableDeclaration") {
    return (declaration.declarations as Node[]).some((entry) =>
      bindsName(entry.id, name),
    );
  }
  return (
    /^(?:Function|Class|TSEnum)Declaration$/.test(declaration?.type ?? "") &&
    declaration!.id?.name === name
  );
}

function exportOf(
  module: Module,
  name: string,
):
  | Readonly<{ kind: "from"; specifier: string; name: string }>
  | Readonly<{ kind: "local"; name: string; at: Node }>
  | Readonly<{ kind: "node"; node: Node }>
  | null {
  for (const statement of (module.program.body ?? []) as Node[]) {
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      return { kind: "node", node: statement.declaration };
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration && declares(statement, name)) {
      return { kind: "local", name, at: statement };
    }
    for (const specifier of (statement.specifiers ?? []) as Node[]) {
      if (specifier.type !== "ExportSpecifier") continue;
      if ((specifier.exported.name ?? specifier.exported.value) !== name) {
        continue;
      }
      return statement.source
        ? {
            kind: "from",
            specifier: statement.source.value,
            name: specifier.local.name ?? specifier.local.value,
          }
        : { kind: "local", name: specifier.local.name, at: statement };
    }
  }
  return null;
}

export function literalOf(node: Node, module: Module): TextLiteral | null {
  if (node.type === "StringLiteral") {
    return {
      start: node.start,
      end: node.end,
      value: node.value,
      kind: module.path.endsWith(".json") ? "json" : "string",
    };
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    const value = node.quasis[0].value.cooked;
    return typeof value === "string"
      ? { start: node.start, end: node.end, value, kind: "template" }
      : null;
  }
  return null;
}

/** A file of which only the path is needed. */
export const unparsed = (path: string): Module =>
  moduleOf(path, "", { type: "Program", start: 0, end: 0, body: [] });

// --------------------------------------------------------------- expressions

export const holdsMarkup = (node: unknown): boolean =>
  isNode(node) &&
  (/^JSX(?:Element|Fragment)$/.test(node.type) ||
    Object.entries(node).some(
      ([key, value]) =>
        key !== "loc" &&
        !key.endsWith("Comments") &&
        (Array.isArray(value) ? value.some(holdsMarkup) : holdsMarkup(value)),
    ));

/** An element's own expressions that say a text, not more markup. */
export function textExpressions(element: { children: unknown }): Node[] {
  return (element.children as Node[])
    .filter((child) => child.type === "JSXExpressionContainer")
    .map((child) => child.expression as Node)
    .filter(
      (expression) =>
        expression.type !== "JSXEmptyExpression" && !holdsMarkup(expression),
    );
}

/** The attributes that may give a component a text it shows. */
const givenTexts = (element: Node): Node[] => {
  const tag = element.openingElement?.name as Node | undefined;
  const isComponent =
    tag?.type === "JSXMemberExpression" ||
    (tag?.type === "JSXIdentifier" && /^[A-Z]/.test(tag.name));
  return isComponent
    ? (element.openingElement.attributes as Node[]).filter(
        ({ type, value }) =>
          type === "JSXAttribute" &&
          (value?.type === "StringLiteral" ||
            (value?.type === "JSXExpressionContainer" &&
              !holdsMarkup(value.expression))),
      )
    : [];
};

/** The part of an attribute that says its value. */
export const givenValue = ({ value }: Node): Node =>
  value.type === "JSXExpressionContainer" ? value.expression : value;

/**
 * A prop is said to be the shown text only when it plainly is: all of it, or
 * several words of it. `size="m"` is in many a text.
 */
const isShownProp = (
  origin: Readonly<{ value: string }> | null,
  shown: string | null,
): boolean => {
  if (!origin || shown === null) return false;
  const value = plain(origin.value);
  return (
    value === plain(shown) ||
    (value.includes(" ") && plain(shown).includes(value))
  );
};

/**
 * What each element's expressions come from, as far as their own file says;
 * keyed by the element's start. For a source only the server can parse.
 */
export function readTextExpressions(
  source: string,
  root: unknown,
): Map<number, TextExpression[]> {
  const resolver = new Resolver(null);
  const module = moduleOf("", source, root as Node);
  const found = new Map<number, TextExpression[]>();
  for (const node of module.parents.keys()) {
    if (node.type !== "JSXElement") continue;
    const expressions = textExpressions(
      node as unknown as { children: unknown },
    );
    const given = givenTexts(node);
    if (
      expressions.length + given.length === 0 ||
      typeof node.start !== "number"
    ) {
      continue;
    }
    found.set(node.start, [
      ...expressions.map((expression) => ({
        start: expression.start,
        end: expression.end,
        references: resolver.references(
          resolver.evaluate(expression, module, []),
        ),
      })),
      ...given.flatMap((attribute) => {
        const { start, end } = givenValue(attribute);
        const references = resolver.references(
          resolver.given(attribute, module, []),
        );
        return references
          ? [{ start, end, references, given: true as const }]
          : [];
      }),
    ]);
  }
  return found;
}

/** The components an `.astro` source uses, and what it gives them. */
export function readComponentUses(
  projection: Readonly<{ source: string; ast: unknown }>,
): AstroComponentUse[] {
  const resolver = new Resolver(null);
  const { program } = projection.ast as { program: Node };
  const module = moduleOf("", projection.source, program);
  const imported = new Map<string, readonly [string, string]>();
  for (const node of module.parents.keys()) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") {
      continue;
    }
    for (const { type, local, imported: name } of node.specifiers as Node[]) {
      if (type === "ImportNamespaceSpecifier") continue;
      imported.set(local.name, [
        node.source.value,
        type === "ImportDefaultSpecifier"
          ? "default"
          : (name.name ?? name.value),
      ]);
    }
  }
  const uses: AstroComponentUse[] = [];
  for (const node of module.parents.keys()) {
    if (node.type !== "JSXElement") continue;
    const from = imported.get(node.openingElement.name.name);
    if (!from) continue;
    const attributes = node.openingElement.attributes as Node[];
    uses.push({
      specifier: from[0],
      name: from[1],
      tag: tagOf(node.openingElement.name),
      start: node.start,
      places: Object.fromEntries(
        attributes
          .filter(({ type, name }) => type === "JSXAttribute" && name?.name)
          .map(({ name, start }) => [String(name.name), start]),
      ),
      spread: attributes.some(({ type }) => type !== "JSXAttribute"),
      props: Object.fromEntries(
        attributes
          .filter(({ type, name }) => type === "JSXAttribute" && name?.name)
          .map((attribute) => [
            String(attribute.name.name),
            resolver.references(
              resolver.given(attribute, module, []),
              MAX_NESTED,
            ),
          ]),
      ),
    });
  }
  // Under another name it may be drawn anywhere, given anything.
  for (const [node, parent] of module.parents) {
    const from =
      node.type === "Identifier" && /^[A-Z]/.test(node.name)
        ? imported.get(node.name)
        : undefined;
    if (
      !from ||
      !parent ||
      /^Import|^TS/.test(parent.type) ||
      (parent.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed) ||
      (parent.type === "ObjectProperty" &&
        parent.key === node &&
        !parent.shorthand &&
        !parent.computed)
    ) {
      continue;
    }
    uses.push({
      specifier: from[0],
      name: from[1],
      tag: node.name,
      start: -1,
      places: {},
      spread: true,
      props: {},
    });
  }
  return uses;
}

/** Whether a text comes from what the component's uses give it. */
export const readsComponentProps = (element: AstroElement): boolean =>
  element.expressions?.some(({ references }) =>
    references?.some(({ from }) => from === "prop"),
  ) ?? false;

/** The elements of an `.astro` source, each with what its own source says. */
export function withTextExpressions(
  elements: readonly AstroElement[],
  projection: Readonly<{ source: string; ast: unknown }>,
): AstroElement[] {
  const expressions = readTextExpressions(
    projection.source,
    (projection.ast as { program: unknown }).program,
  );
  return elements.map((element) => {
    const own = expressions.get(element.start);
    return own ? { ...element, expressions: own } : element;
  });
}

const plain = (text: string) => text.replace(/[ \t\r\n\f]+/g, " ").trim();

/** Whether what is written at a literal's place is still that literal. */
export const isOriginText = (written: string, origin: PlacedLiteral) =>
  holdsTextLiteral(written, { ...origin, start: 0, end: written.length });

export const lineAt = (source: string, offset: number) =>
  source.slice(0, offset).split("\n").length;

/** The one literal the page shows, or null. */
function shownLiteral<Literal extends PlacedLiteral>(
  literals: readonly Literal[] | null,
  shown: string | null,
  /** Not every value is known: only the very text is taken. */
  partial = false,
): Literal | null {
  if (!literals || (partial && shown === null)) return null;
  // Emptied, a text is still where it was written, to be filled again.
  const empty = literals.filter(({ value }) => value === "");
  const places = new Set(literals.map(({ path, start }) => `${path}:${start}`));
  if (shown === "" ? empty.length > 0 : places.size === 1 && !partial) {
    const at = new Map(empty.map((entry) => [`${entry.path}:${entry.start}`, entry]));
    if (shown === "" || at.size === 1) {
      return at.size === 1 ? [...at.values()][0]! : null;
    }
  }
  if (shown === "") return null;
  const distinct = [
    ...new Map(
      literals
        .filter((literal) => plain(literal.value) !== "")
        .map((literal) => [`${literal.path}:${literal.start}`, literal]),
    ).values(),
  ];
  if (shown === null) return distinct.length === 1 ? distinct[0]! : null;
  const exact = distinct.filter(({ value }) => plain(value) === plain(shown));
  if (exact.length > 0) return exact.length === 1 ? exact[0]! : null;
  if (partial) return null;
  const held = distinct.filter(({ value }) =>
    plain(shown).includes(plain(value)),
  );
  return held.length === 1 ? held[0]! : null;
}

/** The places that all say the text, when it cannot be told which is shown. */
function sameLiterals(
  literals: readonly PlacedLiteral[] | null,
  shown: string | null,
): readonly PlacedLiteral[] {
  if (!literals || !shown || !plain(shown)) return [];
  const same = new Map(
    literals
      .filter(({ value }) => plain(value) === plain(shown))
      .map((literal) => [`${literal.path}:${literal.start}`, literal]),
  );
  return same.size > 1 ? [...same.values()] : [];
}

const described = (
  source: string,
  expression: Readonly<{ start: number; end: number }>,
  origin: PlacedLiteral | null,
  read: (path: string) => string | undefined,
  shown: string | null,
  candidates: readonly PlacedLiteral[] = [],
): ComputedText => {
  const lineStart = source.lastIndexOf("\n", expression.start - 1) + 1;
  return {
    line: lineAt(source, expression.start),
    column: expression.start - lineStart + 1,
    expression: plain(source.slice(expression.start, expression.end)).slice(
      0,
      80,
    ),
    origin: origin && {
      ...origin,
      ...(shown !== null && plain(shown) && plain(origin.value) === plain(shown)
        ? { seen: true as const }
        : {}),
      line: lineAt(read(origin.path) ?? "", origin.start),
    },
    ...(!origin && candidates.length > 0 ? { candidates } : {}),
  };
};

/** The list whose rows an element is drawn for. */
export type MappedRows = Readonly<{
  path: string;
  /** Where the list starts in its file. */
  start: number;
  /** The row its key stands for; null when that is not known. */
  row: number | null;
  /** Whether the element is all that is drawn for a row. */
  whole: boolean;
}>;

/** The list whose rows the element at `key` is drawn for, if one is written. */
export function mappedRows(input: {
  path: string;
  key: string;
  read: ReadFile;
  renderPath: RenderPath;
  modules?: ModuleCache;
}): MappedRows | null {
  const { path, read, renderPath } = input;
  const resolver = new Resolver(read, undefined, input.modules);
  const module = resolver.load(path);
  const [line, column] = input.key.split(":").map(Number);
  const element =
    module &&
    elementStartingAt(module, offsetAt(module.source, line!, column!));
  return module && element
    ? resolver.mapped(element, module, renderPath)
    : null;
}

type ReadFile = (path: string) => string | undefined;

/** The computed texts of a component source's element at `key`. */
export function componentComputedTexts(input: {
  path: string;
  key: string;
  read: ReadFile;
  /** What the preview says drew the element, itself first. */
  renderPath: RenderPath;
  /** The element's own text as the page shows it; null when not said. */
  shown: string | null;
  /** Shared by the calls for one state of the sources. */
  modules?: ModuleCache;
}): ComputedText[] {
  const { path, read, renderPath, shown } = input;
  const resolver = new Resolver(read, undefined, input.modules);
  const module = resolver.load(path);
  const [line, column] = input.key.split(":").map(Number);
  const element =
    module &&
    elementStartingAt(module, offsetAt(module.source, line!, column!));
  if (!module || !element) return [];
  const texts = textExpressions(element as unknown as { children: unknown });
  const found = [
    ...texts.map((expression) => {
      const literals = resolver.literals(
        resolver.evaluate(expression, module, renderPath),
      );
      return described(
        module.source,
        expression,
        shownLiteral(literals, shown),
        read,
        shown,
        sameLiterals(literals, shown),
      );
    }),
    ...givenTexts(element)
      .map((attribute) =>
        described(
          module.source,
          givenValue(attribute),
          shownLiteral(
            resolver.literals(resolver.given(attribute, module, renderPath)),
            shown,
          ),
          read,
          shown,
        ),
      )
      .filter(({ origin }) => isShownProp(origin, shown)),
  ];
  // Where nothing is shown, only what was emptied is a text.
  return shown === "" ? found.filter(({ origin }) => origin) : found;
}

/** The computed texts of an `.astro` element, from what the server read. */
export function astroComputedTexts(input: {
  path: string;
  expressions: readonly TextExpression[];
  read: ReadFile;
  /** The uses of components in the files of the page. */
  uses?: ComponentUses;
  shown: string | null;
  modules?: ModuleCache;
}): ComputedText[] {
  const { path, expressions, read, uses, shown } = input;
  const source = read(path);
  if (source === undefined) return [];
  const found = expressions.flatMap((expression) => {
    const resolver = new Resolver(read, uses, input.modules);
    const literals = resolver.literals(
      resolver.fromReferences(expression.references, unparsed(path)),
    );
    const origin = shownLiteral(literals, shown, resolver.partial);
    return expression.given && !isShownProp(origin, shown)
      ? []
      : [
          described(
            source,
            expression,
            origin,
            read,
            shown,
            resolver.partial ? [] : sameLiterals(literals, shown),
          ),
        ];
  });
  return shown === "" ? found.filter(({ origin }) => origin) : found;
}

/** `source` with the text a literal says replaced, in the way it is written. */
export function writeTextLiteral(
  source: string,
  literal: TextLiteral,
  value: string,
): string {
  const written = source.slice(literal.start, literal.end);
  const quote = written[0]!;
  const text =
    literal.kind === "jsx"
      ? // Nothing between the tags would give the component nothing.
        escapeAstroText(value) || '{""}'
      : literal.kind === "attribute"
        ? `"${escapeAstroAttribute(value)}"`
        : literal.kind === "json"
          ? JSON.stringify(value)
          : literal.kind === "template"
            ? `\`${value.replace(/[\\`]|\$(?=\{)/g, "\\$&")}\``
            : `${quote}${JSON.stringify(value)
                .slice(1, -1)
                .replace(/\\"/g, '"')
                .replaceAll(quote, `\\${quote}`)}${quote}`;
  return source.slice(0, literal.start) + text + source.slice(literal.end);
}

/** Whether `source` still says at its place what `literal` was read as. */
export function holdsTextLiteral(
  source: string,
  literal: TextLiteral,
): boolean {
  const written = source.slice(literal.start, literal.end);
  if (literal.kind === "jsx") {
    return readAstroEntities(written)?.replace(/\s+/g, " ") === literal.value;
  }
  if (literal.kind === "attribute") {
    return (
      /^(["'])[\s\S]*\1$/.test(written) &&
      readAstroEntities(written.slice(1, -1)) === literal.value
    );
  }
  try {
    const node = parseExpression(written) as unknown as Node;
    return (
      (node.type === "StringLiteral" && node.value === literal.value) ||
      (node.type === "TemplateLiteral" &&
        node.quasis.length === 1 &&
        node.quasis[0].value.cooked === literal.value)
    );
  } catch {
    return false;
  }
}
