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
 * element's own use gives them. A call, a sum of several values, a spread or a
 * name that can change ends the search, and the text stays read-only with its
 * line named. Where several literals remain (a condition, a list), the one the
 * page shows is taken, and none when two are the same.
 *
 * An `.astro` file is parsed only on the server, so what its own source says
 * travels as `TextReference`s beside its elements; the files it imports are
 * followed in the editor, as a component's are.
 */
import { parseExpression } from "@babel/parser";

import { parseSource } from "../editor/text-promotion";
import {
  escapeAstroAttribute,
  escapeAstroText,
  readAstroEntities,
  resolveThemeImport,
  type AstroElement,
} from "./astro-element-source";

export type TextLiteral = Readonly<{
  /** What is replaced: a literal with its quotes, or a run of JSX text. */
  start: number;
  end: number;
  value: string;
  kind: "string" | "template" | "json" | "jsx" | "attribute";
}>;

/** A step into a value: a property, a place in a list, or each of its rows. */
type Step = string | number;
const EACH = "*";

/** One value an expression can have, as far as one file says. */
export type TextReference =
  | (TextLiteral & Readonly<{ from: "literal" }>)
  | Readonly<{
      from: "import";
      specifier: string;
      name: string;
      steps: readonly Step[];
    }>;

export type TextExpression = Readonly<{
  /** The braces' content in the element's own source. */
  start: number;
  end: number;
  /** Null when the source does not prove where it comes from. */
  references: readonly TextReference[] | null;
}>;

export type ComputedText = Readonly<{
  /** Where the expression stands, for its place in Code. */
  line: number;
  column: number;
  expression: string;
  origin: (TextLiteral & Readonly<{ path: string; line: number }>) | null;
}>;

type Node = { type: string; start: number; end: number } & Record<string, any>;

type Module = Readonly<{
  path: string;
  source: string;
  program: Node;
  parents: ReadonlyMap<Node, Node>;
}>;

/** The uses and rows above an element, inside out: `src/a.tsx:3:5@0`. */
type RenderPath = readonly string[];

type Value =
  | Readonly<{ kind: "node"; node: Node; module: Module; above: RenderPath }>
  | Readonly<{ kind: "literal"; literal: TextLiteral; module: Module }>
  | Readonly<{ kind: "use"; element: Node; module: Module; above: RenderPath }>
  | Readonly<{
      kind: "import";
      specifier: string;
      name: string;
      steps: readonly Step[];
      module: Module;
    }>
  | Readonly<{ kind: "absent" }>;

/** Null: not proven. Never an empty list. */
type Values = readonly Value[] | null;

const MAX_DEPTH = 40;
const MAX_VALUES = 500;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

const isFunction = (node: Node | undefined): node is Node =>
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

const keyOf = (property: Node): string | null =>
  property.computed
    ? null
    : (property.key?.name ??
      (property.key?.type === "StringLiteral" ? property.key.value : null));

/** Lists these make hold the same rows, though not at the same places. */
const SAME_ROWS = new Set([
  "filter",
  "slice",
  "sort",
  "toSorted",
  "reverse",
  "toReversed",
]);

class Resolver {
  private readonly modules = new Map<string, Module | null>();
  private depth = 0;

  constructor(
    /** Null within one file: what it imports is answered as a reference. */
    private readonly read: ((path: string) => string | undefined) | null,
  ) {}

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
              : null
            : node.property.name;
          if (step === null || step === undefined) return null;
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
        case "CallExpression":
        case "OptionalCallExpression": {
          const { callee } = node;
          if (
            /MemberExpression$/.test(callee.type) &&
            !callee.computed &&
            SAME_ROWS.has(callee.property.name)
          ) {
            return this.evaluate(callee.object, module, above);
          }
          return null;
        }
        default:
          return [{ kind: "node", node, module, above }];
      }
    } finally {
      this.depth -= 1;
    }
  }

  private either(first: Values, second: Values): Values {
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
    if (kept.length === values.length) return kept;
    const rest = other();
    return kept.length === 0 ? rest : this.either(kept, rest);
  }

  /** What each value has at `step`. */
  private step(values: Values, step: Step): Values {
    if (!values) return null;
    const found: Value[] = [];
    for (const value of values) {
      const next = this.stepOne(value, step);
      if (!next) return null;
      found.push(...next);
      if (found.length > MAX_VALUES) return null;
    }
    return found.length > 0 ? found : null;
  }

  private stepOne(value: Value, step: Step): Values {
    if (value.kind === "import") {
      return [{ ...value, steps: [...value.steps, step] }];
    }
    if (value.kind === "use") return this.prop(value, String(step));
    if (value.kind !== "node") return null;
    const { node, module, above } = value;
    if (node.type === "ObjectExpression") {
      const properties = node.properties as Node[];
      if (properties.some((property) => property.type !== "ObjectProperty")) {
        return null;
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
    const value = given[0]!.value as Node | null;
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
                () =>
                  index === 0 ? this.argument(node!, module, above) : null,
                module,
                above,
              );
        }
        if (node.id?.name === name && node.type === "FunctionExpression") {
          return null;
        }
      } else if (/^For(?:Of|In)?Statement$|^CatchClause$/.test(node.type)) {
        const head = node.left ?? node.init ?? node.param;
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
      return this.imported(statement.source.value, imported, module);
    }
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? (statement.declaration as Node)
        : statement;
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

  /** The first argument a function of the source is called with. */
  private argument(fn: Node, module: Module, above: RenderPath): Values {
    const call = module.parents.get(fn);
    if (
      call &&
      /^(?:Optional)?CallExpression$/.test(call.type) &&
      call.arguments[0] === fn &&
      /MemberExpression$/.test(call.callee.type) &&
      !call.callee.computed &&
      /^(?:map|flatMap)$/.test(call.callee.property.name)
    ) {
      const list = call.callee.object as Node;
      const rows = this.evaluate(list, module, above);
      const row = this.drawnRow(fn, list, module, above);
      return this.step(rows, row ?? EACH);
    }
    const use = this.usedAt(fn, module, above);
    return use && [use];
  }

  /**
   * Which row of `list` the element is of, where each of its places draws one
   * row. Null when that is not known; the text it shows then decides.
   */
  private drawnRow(
    fn: Node,
    list: Node,
    module: Module,
    above: RenderPath,
  ): number | null {
    if (/CallExpression$/.test(unwrapped(list).type)) return null;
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

  /** The use of the component `fn` that drew the element. */
  private usedAt(
    fn: Node,
    module: Module,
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
  private component(name: Node, module: Module): Node | null {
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
    );
    return path ? this.load(path) : null;
  }

  /** The values of what a file of the Theme exports. */
  imported(specifier: string, name: string, from: Module, hops = 0): Values {
    // A package's own values are not the Theme's to change.
    if (!/^[.@~#/]|^src\//.test(specifier) || hops > 8) return null;
    if (!this.read) {
      return [{ kind: "import", specifier, name, steps: [], module: from }];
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

  private elementAt(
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
  literals(values: Values): (TextLiteral & { path: string })[] | null {
    if (!values) return null;
    const found: (TextLiteral & { path: string })[] = [];
    for (const value of values) {
      if (value.kind === "absent") continue;
      if (value.kind === "literal") {
        found.push({ ...value.literal, path: value.module.path });
        continue;
      }
      if (value.kind === "import") {
        const [first, ...rest] = value.steps;
        const whole =
          value.name === "*"
            ? typeof first === "string" && first !== EACH && this.read
              ? this.imported(value.specifier, first, value.module)
              : null
            : this.imported(value.specifier, value.name, value.module);
        const steps = value.name === "*" ? rest : value.steps;
        const inner = this.literals(
          steps.reduce<Values>((all, step) => this.step(all, step), whole),
        );
        if (!inner) return null;
        found.push(...inner);
        continue;
      }
      if (value.kind === "use") return null;
      const literal = literalOf(value.node, value.module);
      // An empty or a boolean branch shows nothing.
      if (/^(?:Null|Boolean)Literal$/.test(value.node.type)) continue;
      if (!literal) return null;
      found.push({ ...literal, path: value.module.path });
    }
    return found;
  }

  /** The same, kept as references for whoever can read other files. */
  references(values: Values): TextReference[] | null {
    if (!values) return null;
    const found: TextReference[] = [];
    for (const value of values) {
      if (value.kind === "import") {
        const { specifier, name, steps } = value;
        found.push({ from: "import", specifier, name, steps });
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

const tagOf = (name: Node): string =>
  name.type === "JSXMemberExpression"
    ? `${tagOf(name.object)}.${name.property.name}`
    : String(name.name ?? "");

const splitEntry = (entry: string): readonly [string, number] => {
  const at = entry.lastIndexOf("@");
  return [entry.slice(0, at), Number(entry.slice(at + 1))];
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

/** Whether `element` itself is what `fn` answers for a row. */
function returnedBy(fn: Node, element: Node, module: Module): boolean {
  let node: Node | undefined = module.parents.get(element);
  while (node && node !== fn) {
    if (node.type === "JSXElement" || node.type === "JSXFragment") return false;
    if (isFunction(node)) return false;
    node = module.parents.get(node);
  }
  return node === fn;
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

function literalOf(node: Node, module: Module): TextLiteral | null {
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

// --------------------------------------------------------------- expressions

const holdsMarkup = (node: unknown): boolean =>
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
    if (expressions.length === 0 || typeof node.start !== "number") continue;
    found.set(
      node.start,
      expressions.map((expression) => ({
        start: expression.start,
        end: expression.end,
        references: resolver.references(
          resolver.evaluate(expression, module, []),
        ),
      })),
    );
  }
  return found;
}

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

const lineAt = (source: string, offset: number) =>
  source.slice(0, offset).split("\n").length;

/** The one literal the page shows, or null. */
function shownLiteral<Literal extends TextLiteral & { path: string }>(
  literals: readonly Literal[] | null,
  shown: string | null,
): Literal | null {
  if (!literals) return null;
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
  const held = distinct.filter(({ value }) =>
    plain(shown).includes(plain(value)),
  );
  return held.length === 1 ? held[0]! : null;
}

const described = (
  source: string,
  expression: Readonly<{ start: number; end: number }>,
  origin: (TextLiteral & { path: string }) | null,
  read: (path: string) => string | undefined,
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
      line: lineAt(read(origin.path) ?? "", origin.start),
    },
  };
};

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
}): ComputedText[] {
  const { path, read, renderPath, shown } = input;
  // Nothing of its own is shown: what an expression says is an element.
  if (shown === "") return [];
  const resolver = new Resolver(read);
  const module = resolver.load(path);
  const [line, column] = input.key.split(":").map(Number);
  const element =
    module &&
    elementStartingAt(module, offsetAt(module.source, line!, column!));
  if (!module || !element) return [];
  return textExpressions(element as unknown as { children: unknown }).map(
    (expression) =>
      described(
        module.source,
        expression,
        shownLiteral(
          resolver.literals(resolver.evaluate(expression, module, renderPath)),
          shown,
        ),
        read,
      ),
  );
}

/** The computed texts of an `.astro` element, from what the server read. */
export function astroComputedTexts(input: {
  path: string;
  expressions: readonly TextExpression[];
  read: ReadFile;
  shown: string | null;
}): ComputedText[] {
  const { path, expressions, read, shown } = input;
  if (shown === "") return [];
  const source = read(path);
  if (source === undefined) return [];
  const resolver = new Resolver(read);
  const module = resolver.hold(
    moduleOf(path, source, { type: "Program", start: 0, end: 0, body: [] }),
  );
  return expressions.map((expression) =>
    described(
      source,
      expression,
      shownLiteral(
        expression.references &&
          resolver.literals(
            expression.references.map((reference): Value =>
              reference.from === "import"
                ? { kind: "import", module, ...reference }
                : { kind: "literal", module, literal: reference },
            ),
          ),
        shown,
      ),
      read,
    ),
  );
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
      ? escapeAstroText(value)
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
