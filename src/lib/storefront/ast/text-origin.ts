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
  contentEntries,
  contentLoaderFiles,
  holdsYamlText,
  readContentData,
  sameEntry,
  UNREAD,
  yamlText,
} from "./content-data";
import { readHtmlRuns, writeHtmlRun, type HtmlRun } from "./html-text-runs";
import {
  astroPropText,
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
  kind:
    | "string"
    | "template"
    | "json"
    | "jsx"
    | "attribute"
    /** A component's in an `.astro` file, which is given it as written. */
    | "prop"
    | "yaml";
  /** The literal holds markup, and this is one run of text in it. */
  run?: HtmlRun;
  /** The code also goes by it: an address, an id, a name of a table. */
  fixed?: true;
}>;

/** One text of the source: a literal, or a run of the markup it holds. */
export const textPlaceId = ({
  path,
  start,
  run,
}: Readonly<{ path: string; start: number; run?: HtmlRun }>) =>
  `${path}@${start}${run ? `+${run.start}` : ""}`;

/**
 * A step into a value: a property, a place in a list, each of what it holds,
 * or what it answers when called.
 */
type Step = string | number;
const EACH = "*";
const CALLED = "()";
/** A call, with the texts the source itself says it is given. */
const calledWith = (given: readonly (string | null)[]): string =>
  given.some((text) => text !== null)
    ? `${CALLED}${JSON.stringify(given)}`
    : CALLED;
const isCall = (step: Step | undefined): boolean =>
  typeof step === "string" && step.startsWith(CALLED);
/** What a request's middleware gives every page, as a module of its own. */
const LOCALS = "astro:locals";
/** Where an Astro site asks for its content files. */
const CONTENT = "astro:content";
const MIDDLEWARE = ["src/middleware", "src/middleware/index"].flatMap((path) =>
  ["ts", "js", "mts", "mjs"].map((end) => `${path}.${end}`),
);

/** An object whose values another one takes over. */
export type SpreadReference = Readonly<{
  /** Null where the file does not say. */
  of: readonly TextReference[] | null;
  /** The names given before it, which it may give another value. */
  over: readonly string[];
}>;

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
      /** The objects it also takes its values of, as they are written. */
      spreads?: readonly SpreadReference[];
    }>
  /** A list made of another one: what any of its rows is. */
  | Readonly<{ from: "each"; row: readonly TextReference[] | null }>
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
  /** Props may also come from a spread. */
  spread: boolean;
  /** What is spread, as far as the file says. */
  spreads?: readonly SpreadReference[];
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
  /** Put on the page as markup. */
  html?: true;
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
      reference: Extract<TextReference, { from: "fields" | "rows" | "each" }>;
      module: Module;
    }>
  /** The list a function makes of another one. */
  | Readonly<{
      kind: "mapped";
      fn: Node;
      module: Module;
      above: RenderPath;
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
/** Steps taken for one question: what takes more is not proven. */
const MAX_WORK = 200_000;
/** Files read for what a site's middleware sets. */
const MAX_MIDDLEWARE = 40;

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
  if (inner.type === "AwaitExpression") return unwrapped(inner.argument);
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

const named = (node: Node | undefined): string | null =>
  node?.type === "StringLiteral" ? node.value : null;

/** The names an object literal says; null where it may have others. */
function namesSaid(node: Node | undefined): string[] | null {
  if (node?.type !== "ObjectExpression") return null;
  const names = (node.properties as Node[]).map((property) =>
    property.type === "SpreadElement" ? null : keyOf(property),
  );
  return names.every((name) => name !== null) ? (names as string[]) : null;
}

/** The objects a node gives other values, and under which names. */
function valuesGiven(
  node: Node,
): Readonly<{ target: Node; names: readonly string[] | null }>[] {
  const member = (to: Node | undefined) => {
    if (!to || !/MemberExpression$/.test(to.type)) return [];
    const name = to.computed ? named(to.property) : to.property.name;
    return [{ target: to.object as Node, names: name ? [name] : null }];
  };
  if (node.type === "AssignmentExpression") return member(node.left);
  if (
    node.type === "UpdateExpression" ||
    (node.type === "UnaryExpression" && node.operator === "delete")
  ) {
    return member(node.argument);
  }
  if (
    node.type !== "CallExpression" ||
    node.callee.type !== "MemberExpression" ||
    node.callee.computed ||
    node.callee.object.type !== "Identifier" ||
    node.arguments.length === 0
  ) {
    return [];
  }
  const [target, ...given] = node.arguments as Node[];
  switch (`${node.callee.object.name}.${node.callee.property.name}`) {
    case "Object.assign": {
      const names = given.map(namesSaid);
      return [
        {
          target: target!,
          names: names.every((said) => said !== null) ? names.flat() : null,
        },
      ];
    }
    case "Object.defineProperties":
      return [{ target: target!, names: namesSaid(given[0]) }];
    case "Object.defineProperty":
    case "Reflect.defineProperty":
    case "Reflect.deleteProperty":
    case "Reflect.set": {
      const name = named(given[0]);
      return [{ target: target!, names: name === null ? null : [name] }];
    }
    default:
      return [];
  }
}

/** Whether two ways into a value can meet: one is, or is a part of, the other. */
const mayMeet = (one: readonly Step[], other: readonly Step[]): boolean =>
  one.every(
    (step, index) =>
      index >= other.length ||
      String(step) === String(other[index]) ||
      step === EACH ||
      other[index] === EACH,
  );

/** What a node sets `locals[name]` to; null where it cannot be told. */
function localsGiven(node: Node, name: string): (Node | null)[] {
  const isLocals = (to: Node) =>
    to.type === "Identifier"
      ? to.name === "locals"
      : to.type === "MemberExpression" &&
        !to.computed &&
        to.property.name === "locals";
  const ofObject = (from: Node | undefined): (Node | null)[] => {
    if (!namesSaid(from)) return [null];
    const property = (from!.properties as Node[]).find(
      (entry) => keyOf(entry) === name,
    );
    return property ? [property.value ?? null] : [];
  };
  if (node.type === "AssignmentExpression") {
    let to = node.left as Node;
    if (isLocals(to)) return ofObject(node.right);
    let isWhole = node.operator === "=";
    while (/MemberExpression$/.test(to.type)) {
      if (isLocals(to.object)) {
        const key = to.computed ? named(to.property) : to.property.name;
        // Part of it set on its own, or under a name that is not said.
        return key === null
          ? [null]
          : key === name
            ? [isWhole ? node.right : null]
            : [];
      }
      isWhole = false;
      to = to.object;
    }
    return [];
  }
  return valuesGiven(node).flatMap(({ target, names }): (Node | null)[] => {
    if (isLocals(target)) {
      if (names && !names.includes(name)) return [];
      return node.type === "CallExpression" &&
        node.callee.property.name === "assign" &&
        names
        ? (node.arguments as Node[]).slice(1).flatMap(ofObject)
        : [null];
    }
    // Part of it: `Object.assign(locals.site, …)`.
    let to = target;
    while (/MemberExpression$/.test(to.type)) {
      if (isLocals(to.object)) {
        const key = to.computed ? named(to.property) : to.property.name;
        return key === null || key === name ? [null] : [];
      }
      to = to.object;
    }
    return [];
  });
}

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

/** What is said of the files read so far, each of them looked at once. */
type Facts = {
  /** Lists that are sorted, cut or swapped where they are. */
  moved: Set<Node>;
  /**
   * Objects that are given other values, and at which of their names; `any`
   * where the name is not said.
   */
  given: Map<Node, ReadonlySet<string> | "any">;
  /** The same of what another file says. */
  givenElsewhere: Readonly<{
    specifier: string;
    name: string;
    steps: readonly Step[];
  }>[];
  /** Texts a table is asked by, or a page's address is made of. */
  keys: Set<Node>;
};

const noFacts = (): Facts => ({
  moved: new Set(),
  given: new Map(),
  givenElsewhere: [],
  keys: new Set(),
});

type FactsOfModules = { value: Facts; seen: Set<string>; busy: boolean };

/** Kept with the sources they are of. */
const NO_FACTS = noFacts();
const factsOf = new WeakMap<ModuleCache, FactsOfModules>();

const DATA_FILE = /\.(?:json|mdx?|ya?ml)$/;

export class Resolver {
  private depth = 0;
  private work = 0;
  private tooMuch = false;
  /** What a function that is followed was called with. */
  private readonly calls = new Map<Node, readonly (string | null)[]>();

  constructor(
    /** Null within one file: what it imports is answered as a reference. */
    private readonly read: ((path: string) => string | undefined) | null,
    private readonly uses: ComponentUses = new Map(),
    /** Given to read many texts of the same sources without parsing again. */
    private readonly modules: ModuleCache = new Map(),
    /** Every file of the Theme, for what is asked for by folder. */
    private readonly paths: readonly string[] = [],
  ) {}

  /** Not every value is known to be one shown: only the very text is taken. */
  partial = false;
  /** Some value could not be read at all. */
  unread = false;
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
    } else if (source !== undefined && /\.(?:mdx?|ya?ml)$/.test(path)) {
      program = readContentData(path, source);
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
    this.work += 1;
    if (this.work > MAX_WORK) this.tooMuch = true;
    if (this.depth >= MAX_DEPTH || this.tooMuch) return null;
    this.depth += 1;
    try {
      const node = unwrapped(expression);
      switch (node.type) {
        case "Identifier":
          return this.named(node.name, node, module, above);
        case "MemberExpression":
        case "OptionalMemberExpression": {
          if (node.computed) {
            const names = this.namesOf(node.property, module, above);
            const of = this.evaluate(node.object, module, above);
            return names
              ? names.reduce<Values>(
                  (all, name) => this.either(all, this.step(of, name)),
                  [],
                )
              : this.step(of, EACH);
          }
          const step = node.property.name;
          if (step === undefined) return null;
          if (
            step === "locals" &&
            node.object.type === "Identifier" &&
            node.object.name === "Astro"
          ) {
            return [
              {
                kind: "import",
                specifier: LOCALS,
                name: "*",
                steps: [],
                module,
              },
            ];
          }
          if (
            !this.read &&
            step === "props" &&
            node.object.type === "Identifier" &&
            node.object.name === "Astro"
          ) {
            return (
              this.routeProps(module) ?? [{ kind: "prop", steps: [], module }]
            );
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
            return this.either(this.evaluate(node.right, module, above), [
              { kind: "absent" },
            ]);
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
          const [first] = node.arguments as Node[];
          if (/MemberExpression$/.test(callee.type) && !callee.computed) {
            const method = callee.property.name as string;
            if (SAME_ROWS.has(method)) {
              const rows = this.evaluate(callee.object, module, above);
              return rows && rows.map((value) => ({ ...value, moved: true }));
            }
            if (method === "map" && isFunction(first)) {
              return [{ kind: "mapped", fn: first!, module, above }];
            }
            if (method === "all" && callee.object.name === "Promise" && first) {
              return this.evaluate(first, module, above);
            }
          }
          const called = this.evaluate(callee, module, above);
          const [only, ...others] = called ?? [];
          const given = (node.arguments as Node[]).map((argument) =>
            named(unwrapped(argument)),
          );
          if (
            only?.kind === "import" &&
            only.specifier === CONTENT &&
            others.length === 0 &&
            only.steps.length === 0
          ) {
            // Which collection it asks for, where the source says one.
            const names = first ? this.namesOf(first, module, above) : null;
            const name = names?.length === 1 ? names[0]! : "";
            const entry = typeof given[1] === "string" ? `:${given[1]}` : "";
            return [{ ...only, name: `${only.name}:${name}${entry}` }];
          }
          return this.step(called, calledWith(given));
        }
        default:
          return [{ kind: "node", node, module, above }];
      }
    } finally {
      this.depth -= 1;
    }
  }

  /**
   * The names in the brackets of `table[name]`, where the source says all it
   * can be: that of the row an element is drawn for, or of each row. Null
   * where any name may be meant.
   */
  private namesOf(
    property: Node,
    module: Module,
    above: RenderPath,
  ): Step[] | null {
    if (/^(?:String|Numeric)Literal$/.test(property.type)) {
      return [property.value];
    }
    const values = this.evaluate(property, module, above);
    if (!values) return null;
    const names = new Set<string>();
    for (const value of values) {
      if (value.kind === "absent") continue;
      const literal =
        value.kind === "literal"
          ? value.literal
          : value.kind === "node"
            ? literalOf(value.node, value.module)
            : null;
      if (!literal || literal.value === EACH || isCall(literal.value)) {
        return null;
      }
      names.add(literal.value);
    }
    return names.size > 0 ? [...names] : null;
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
    if (value.kind === "absent") return [value];
    if (value.kind === "import" || value.kind === "prop") {
      return [{ ...value, steps: [...value.steps, step] }];
    }
    if (value.kind === "use") {
      return isCall(step) || step === EACH
        ? null
        : this.prop(value, String(step));
    }
    if (value.kind === "given") {
      const { reference, module } = value;
      if (isCall(step)) return null;
      if (reference.from === "each") {
        return isRowStep(step)
          ? this.fromReferences(reference.row, module)
          : null;
      }
      if (reference.from === "fields") {
        if (step === EACH) return null;
        const isOwn = Object.hasOwn(reference.fields, step);
        const own: Values = isOwn
          ? this.fromReferences(reference.fields[step]!, module)
          : [];
        const all = mayGive(reference.spreads, String(step), isOwn).reduce<
          Values
        >(
          (found, { of }) =>
            this.either(found, this.step(this.fromReferences(of, module), step)),
          own,
        );
        const kept = all?.filter(({ kind }) => kind !== "absent");
        if (!kept) return null;
        return kept.length > 0 ? kept : [{ kind: "absent" }];
      }
      return step === EACH
        ? reference.rows.reduce<Values>(
            (all, row) => this.either(all, this.fromReferences(row, module)),
            [],
          )
        : this.fromReferences(reference.rows[Number(step)] ?? null, module);
    }
    if (value.kind === "mapped") {
      return isRowStep(step)
        ? this.returned(value.fn, value.module, value.above)
        : null;
    }
    if (value.kind !== "node") return null;
    const { node, module, above } = value;
    if (isCall(step)) {
      if (!isFunction(node)) return null;
      const before = this.calls.get(node);
      this.calls.set(
        node,
        step === CALLED ? [] : JSON.parse(String(step).slice(CALLED.length)),
      );
      try {
        return this.returned(node, module);
      } finally {
        if (before) this.calls.set(node, before);
        else this.calls.delete(node);
      }
    }
    if (node.type === "ObjectExpression") {
      const properties = node.properties as Node[];
      if (step !== EACH && properties.some(isSpread)) {
        return this.spreadStep(node, module, above, String(step));
      }
      if (properties.some((property) => property.type !== "ObjectProperty")) {
        return null;
      }
      if (step === EACH) {
        const set = this.facts().given.get(node);
        if (set === "any") return null;
        const table = `${module.path}:${node.start}${
          isLanguageTable(properties.map(keyOf)) ? LANGUAGES : ""
        }`;
        return properties.reduce<Values>((all, property) => {
          if (set?.has(keyOf(property) ?? "")) return null;
          const found = this.evaluate(property.value, module, above);
          const branch = `${table}=${keyOf(property)}`;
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
      // What is given a value later does not show the one written here.
      const set = this.facts().given.get(node);
      if (set && (set === "any" || set.has(String(step)))) return null;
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

  /** A name of an object that takes values of others, the last one first. */
  private spreadStep(
    node: Node,
    module: Module,
    above: RenderPath,
    name: string,
  ): Values {
    const set = this.facts().given.get(node);
    if (set && (set === "any" || set.has(name))) return null;
    let found: Values = [];
    for (const property of [...(node.properties as Node[])].reverse()) {
      if (isSpread(property)) {
        const given = this.step(
          this.evaluate(property.argument, module, above),
          name,
        );
        found = this.either(found, given);
        if (!found) return null;
        found = found.filter(({ kind }) => kind !== "absent");
        // It always gives one, so what stands before it is never shown.
        if (given!.every(({ kind }) => kind !== "absent")) return found;
        continue;
      }
      const key = property.type === "ObjectProperty" ? keyOf(property) : null;
      if (key === null) return null;
      if (key !== name) continue;
      return this.either(found, this.evaluate(property.value, module, above));
    }
    return found.length > 0 ? found : [{ kind: "absent" }];
  }

  /** What `getStaticPaths` gives the page it stands in. */
  private routeProps(module: Module): Values {
    const found = exportOf(module, "getStaticPaths");
    const fn =
      found?.kind === "local"
        ? this.componentNamed(found.name, found.at, module)
        : null;
    if (!fn || this.keying.has(fn)) return null;
    this.keying.add(fn);
    try {
      return this.step(this.step(this.returned(fn, module), EACH), "props");
    } finally {
      this.keying.delete(fn);
    }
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
  private returned(
    fn: Node,
    module: Module,
    above: RenderPath = [],
  ): Values {
    if (fn.generator) return null;
    if (fn.body.type !== "BlockStatement") {
      return this.evaluate(fn.body, module, above);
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
            this.either(
              all,
              argument
                ? this.evaluate(argument, module, above)
                : [{ kind: "absent" }],
            ),
          endsOpen(fn.body) ? [{ kind: "absent" }] : [],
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
    const written = module.source.slice(value.start + 1, value.end - 1);
    // One file read by itself is an `.astro` file (`readTextExpressions`).
    const isAstro = !this.read;
    const text = isAstro ? written : readAstroEntities(written);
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
              kind: isAstro ? "prop" : "attribute",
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
    const said = this.calls.get(fn)?.[index];
    if (typeof said === "string") {
      // To ask a table by: it is not followed to where the call says it.
      const literal = { start: -1, end: -1, value: said, kind: "string" };
      return [{ kind: "literal", module, literal: literal as TextLiteral }];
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
    const only = onlyOf(rows);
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
        if (value.kind === "absent") continue;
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
          (value.kind !== "node" || !this.facts().moved.has(value.node)),
      )
    );
  }

  /** What the files read so far say of the values of each other. */
  private facts(): Facts {
    let held = factsOf.get(this.modules);
    if (!held) {
      held = { value: noFacts(), seen: new Set(), busy: false };
      factsOf.set(this.modules, held);
    }
    // While it is found out, what says so is itself read as written.
    if (held.busy) return NO_FACTS;
    if (held.seen.size === this.modules.size) return held.value;
    const { depth, work, tooMuch } = this;
    held.busy = true;
    try {
      // Files met on the way are looked at as well.
      for (const [path, module] of this.modules) {
        if (held.seen.has(path)) continue;
        held.seen.add(path);
        if (module && !DATA_FILE.test(path)) this.look(module, held.value);
      }
    } finally {
      held.busy = false;
      Object.assign(this, { depth, work, tooMuch });
    }
    return held.value;
  }

  private look(module: Module, facts: Facts) {
    const values = (node: Node) => {
      Object.assign(this, { depth: 0, work: 0, tooMuch: false });
      return (this.evaluate(node, module, []) ?? []).flatMap((value) =>
        value.kind === "import" && this.read && value.specifier !== CONTENT
          ? (this.follow(value) ?? [value])
          : [value],
      );
    };
    for (const node of module.parents.keys()) {
      for (const list of movedLists(node)) {
        // A copy made first is what is changed, not the list.
        if (isCopy(list)) continue;
        for (const value of values(list)) {
          if (value.kind === "node") facts.moved.add(value.node);
        }
      }
      for (const { target, names } of valuesGiven(node)) {
        // An object made in the call itself is no one else's.
        if (target.type === "ObjectExpression") continue;
        for (const value of values(target)) {
          if (value.kind === "import") {
            const { specifier, name, steps } = value;
            for (const more of names ?? [EACH]) {
              facts.givenElsewhere.push({
                specifier,
                name,
                steps: [...steps, more],
              });
            }
          }
          if (value.kind !== "node") continue;
          const held = facts.given.get(value.node);
          facts.given.set(
            value.node,
            !names || held === "any"
              ? "any"
              : new Set([...(held ?? []), ...names]),
          );
        }
      }
      for (const key of askedBy(node)) {
        for (const value of values(key)) {
          if (value.kind === "node") facts.keys.add(value.node);
        }
      }
    }
  }

  /** Whether a file read so far gives another value there. */
  private isGivenElsewhere(
    specifier: string,
    name: string,
    steps: readonly Step[],
  ): boolean {
    return this.facts().givenElsewhere.some(
      (given) =>
        given.specifier === specifier &&
        given.name === name &&
        mayMeet(given.steps, steps),
    );
  }

  /** What the site's middleware sets `Astro.locals[name]` to. */
  private givenLocals(name: string): Values {
    const path = MIDDLEWARE.find((file) => this.read?.(file) !== undefined);
    const entry = path ? this.load(path) : null;
    if (!entry) return null;
    // A page or a component may set it too: only the very text is taken.
    this.partial = true;
    if (this.isGivenElsewhere(LOCALS, "*", [name])) return null;
    const files = new Set([entry]);
    let found: Values = [];
    for (const module of files) {
      for (const node of module.parents.keys()) {
        if (
          node.source &&
          ((node.type === "ImportDeclaration" && node.importKind !== "type") ||
            (/^Export(?:Named|All)Declaration$/.test(node.type) &&
              node.exportKind !== "type"))
        ) {
          const next = this.imports(module, node.source.value);
          if (next) files.add(next);
          // One of those left out may give it as well.
          if (files.size > MAX_MIDDLEWARE) return null;
          continue;
        }
        for (const given of localsGiven(node, name)) {
          found = this.either(
            found,
            given && this.evaluate(given, module, []),
          );
        }
      }
    }
    return found && found.length > 0 ? found : null;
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
        const only = onlyOf(values ?? null);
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
    if (this.read && specifier === LOCALS) return this.givenLocals(name);
    if (!this.read || specifier === CONTENT || (name === "default" && namesPicture(specifier))) {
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
    if (!values || this.tooMuch) return null;
    const found: PlacedLiteral[] = [];
    for (const value of values) {
      const under = value.branches ? { branches: value.branches } : {};
      if (value.kind === "absent") continue;
      if (value.kind === "literal") {
        // Said by a call, to ask by.
        if (value.literal.start < 0) return null;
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
      if (value.kind === "use" || value.kind === "mapped") return null;
      if (value.kind === "prop") {
        const given = this.givenByUses(value.module.path, value.steps, 0);
        if (!given) return null;
        found.push(...given);
        continue;
      }
      const literal = literalOf(value.node, value.module);
      // An empty or a boolean branch shows nothing.
      if (/^(?:Null|Boolean)Literal$/.test(value.node.type)) continue;
      // Nor does a function or an object, met where any name may be meant.
      if (
        value.branches &&
        (isFunction(value.node) || value.node.type === "ObjectExpression")
      ) {
        continue;
      }
      if (!literal) return null;
      const fixed = this.isGoneBy(value) ? { fixed: true as const } : {};
      found.push({
        ...literal,
        ...fixed,
        path: value.module.path,
        ...under,
      });
    }
    return this.tooMuch ? null : found;
  }

  /** Whether the code goes by the text, as it does by an id. */
  private isGoneBy({
    node,
    module,
  }: Readonly<{ node: Node; module: Module }>): boolean {
    let held = module.parents.get(node);
    while (held && unwrapped(held) === node) held = module.parents.get(held);
    return (
      this.facts().keys.has(node) ||
      (held?.type === "ObjectProperty" && IS_GONE_BY.test(keyOf(held) ?? ""))
    );
  }

  /** What an import of a file of the Theme is; null for a picture. */
  follow(value: Extract<Value, { kind: "import" }>): Values {
    if (value.name === "default" && namesPicture(value.specifier)) return null;
    const { specifier, name, steps: into } = value;
    if (this.isGivenElsewhere(specifier, name, into)) return null;
    if (value.specifier === CONTENT) return this.contentAt(value);
    const [first, ...rest] = value.steps;
    const whole =
      value.name === "*"
        ? typeof first === "string" &&
          first !== EACH &&
          !isCall(first) &&
          this.read
          ? this.imported(value.specifier, first, value.module)
          : null
        : this.imported(value.specifier, value.name, value.module);
    const steps = value.name === "*" ? rest : value.steps;
    return steps.reduce<Values>((all, step) => this.step(all, step), whole);
  }

  /**
   * What the site's content files say where an entry of a collection is asked.
   * Which entry it is the page alone knows, and a schema may change what is
   * written: only the very text is taken.
   */
  private contentAt(value: Extract<Value, { kind: "import" }>): Values {
    const [, asked, collection, id] =
      /^(getCollection|getLiveCollection|getEntries|getEntry|getLiveEntry):([^:]*)(?::([\s\S]*))?$/.exec(
        value.name,
      ) ?? [];
    if (!asked || !collection || !this.read) return null;
    const steps = [...value.steps];
    const isOne = /Entry$/.test(asked);
    if (!isOne && !isRowStep(steps.shift())) return null;
    if (steps.shift() !== "data" || steps.length === 0) return null;
    this.partial = true;
    const config = ["ts", "mts", "js", "mjs"]
      .flatMap((end) => [
        `src/content.config.${end}`,
        `src/content/config.${end}`,
      ])
      .find((path) => this.read!(path) !== undefined);
    const read = config ? this.load(config) : null;
    if (config && !read) return null;
    const files = contentLoaderFiles(
      read?.program ?? null,
      collection,
      this.paths,
    );
    // One left out could be the one that is shown.
    if (!files) return null;
    const entries: (readonly [id: string, entry: Value])[] = [];
    for (const { path, id: named } of files) {
      const module = this.load(path);
      if (!module) return null;
      for (const [id, node] of contentEntries(module.program, named)) {
        entries.push([id, { kind: "node", node, module, above: [] }]);
      }
    }
    const asks = isOne && id !== undefined ? id : null;
    const wanted = entries.filter(
      ([name]) => asks === null || sameEntry(name, asks),
    );
    if (asks !== null && wanted.length !== 1) return null;
    let found: Values = [];
    for (const [, entry] of wanted) {
      let said: Values = [entry];
      for (const step of steps) {
        // Written in a way that is not followed: it may say anything.
        if (said?.some(isUnreadData)) return null;
        said = this.step(said, step);
      }
      // One of another shape does not say it.
      if (said) found = this.either(found, said);
      if (!found) return null;
    }
    return found.length > 0 ? found : null;
  }

  /** What the uses of the component at `path` give at `steps`. */
  private givenByUses(
    path: string,
    steps: readonly Step[],
    depth: number,
  ): PlacedLiteral[] | null {
    const [name] = steps;
    if (
      typeof name !== "string" ||
      name === EACH ||
      isCall(name) ||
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
        if (use.spread && !use.spreads) this.unread = true;
        const own = Object.hasOwn(use.props, name)
          ? use.props[name]
          : undefined;
        const given = this.namedIn(file, own, use.spreads, steps, depth, true);
        if (given) found.push(...given);
        else this.leaveOut();
      }
    }
    return used ? found : null;
  }

  private leaveOut() {
    this.partial = true;
    this.unread = true;
  }

  /**
   * What is given at `steps`, whose first is a name, by what is written for
   * it and by the spreads that may replace it: the last one of them first.
   */
  private namedIn(
    file: string,
    own: readonly TextReference[] | null | undefined,
    spreads: readonly SpreadReference[] | undefined,
    steps: readonly Step[],
    depth: number,
    isUse: boolean,
  ): PlacedLiteral[] | null {
    const [name, ...rest] = steps;
    const found: PlacedLiteral[] = [];
    const given = [
      ...mayGive(spreads, String(name), own !== undefined)
        .map(({ of }) => () => {
          const literals = this.referenced(file, of, steps, depth);
          // `<Card title="…" {...rest} />`: where nothing says that the rest
          // has a title, the very text on the page is the one written.
          if (literals || !isUse || of?.some(({ from }) => from === "fields")) {
            return literals;
          }
          this.leaveOut();
          return [];
        })
        .reverse(),
      ...(own === undefined
        ? []
        : [() => this.referenced(file, own, rest, depth)]),
    ];
    for (const read of given) {
      const literals = read();
      if (!literals) {
        // What stands before one that is not known may never be shown.
        if (found.length === 0) return null;
        this.leaveOut();
        return found;
      }
      found.push(...literals);
    }
    return found;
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
      } else if (isCall(step)) {
        return null;
      } else if (reference.from === "each") {
        given = isRowStep(step)
          ? this.referenced(file, reference.row, rest, depth)
          : null;
      } else if (reference.from === "fields" && step === EACH) {
        given = [];
        if (reference.spreads) this.leaveOut();
        for (const field of Object.values(reference.fields)) {
          const of = this.referenced(file, field, rest, depth);
          if (of) given.push(...of);
          else this.leaveOut();
        }
      } else if (reference.from === "fields" && step !== undefined) {
        // Which of them gives the name is not told apart.
        if (reference.spreads) this.partial = true;
        given = this.namedIn(
          file,
          Object.hasOwn(reference.fields, step)
            ? reference.fields[step]
            : undefined,
          reference.spreads,
          steps,
          depth,
          false,
        );
      } else if (reference.from === "rows" && step === EACH) {
        given = [];
        for (const row of reference.rows) {
          const of = this.referenced(file, row, rest, depth);
          if (of) given.push(...of);
          else this.leaveOut();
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
          const all = node.properties as Node[];
          const properties = all.filter((property) => !isSpread(property));
          if (
            properties.some(
              (property) =>
                property.type !== "ObjectProperty" || keyOf(property) === null,
            )
          ) {
            return null;
          }
          const set = this.facts().given.get(node);
          if (set === "any") return null;
          const spreads = spreadsOf(all, keyOf, (argument) =>
            this.references(this.evaluate(argument, module, above), nested),
          );
          found.push({
            from: "fields",
            fields: Object.fromEntries([
              ...properties.map((property) => [
                keyOf(property)!,
                read(property.value),
              ]),
              // What is given a value later does not show the one written.
              ...[...(set ?? [])].map((name) => [name, null]),
            ]),
            ...(spreads.length > 0 ? { spreads } : {}),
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
      if (value.kind === "mapped" && nested > 0) {
        found.push({
          from: "each",
          row: this.references(this.step([value], EACH), nested - 1),
        });
        continue;
      }
      if (value.kind === "given" && nested > 0) {
        found.push(value.reference);
        continue;
      }
      if (value.kind === "import") {
        const { specifier, name, steps, at } = value;
        if (this.isGivenElsewhere(specifier, name, steps)) return null;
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
      for (const { start, end, value: text, kind, fixed } of literals) {
        found.push({
          from: "literal",
          start,
          end,
          value: text,
          kind,
          ...(fixed ? { fixed } : {}),
        });
      }
    }
    return found;
  }
}

const isSpread = ({ type }: Node) => /^(?:JSX)?Spread/.test(type);

/** What is spread among `written`, each with the names it may replace. */
function spreadsOf(
  written: readonly Node[],
  nameOf: (node: Node) => string | null,
  read: (argument: Node) => readonly TextReference[] | null,
): SpreadReference[] {
  const names = written.map((node) => (isSpread(node) ? null : nameOf(node)));
  return written.flatMap((node, index) =>
    isSpread(node)
      ? [
          {
            of: read(node.argument),
            over: names
              .slice(0, index)
              .filter(
                (name): name is string =>
                  name !== null && !names.includes(name, index),
              ),
          },
        ]
      : [],
  );
}

/** The spreads that may give a name its value, in the order written. */
const mayGive = (
  spreads: readonly SpreadReference[] | undefined,
  name: string,
  isOwn: boolean,
): readonly SpreadReference[] =>
  (spreads ?? []).filter(({ over }) => !isOwn || over.includes(name));

const isUnreadData = (value: Value): boolean =>
  value.kind === "node" && value.node.type === UNREAD;

/** The one value, beside there being none. */
function onlyOf(values: Values): Value | null {
  const held = values?.filter(({ kind }) => kind !== "absent") ?? [];
  return held.length === 1 ? held[0]! : null;
}

/** Names whose text is an address or is asked by, whatever shows it. */
const IS_GONE_BY =
  /^(?:id|slug|key|href|url|link|path|to)$|[a-z](?:Id|Slug|Key|Href|Url|URL)$/;

/** Whether a function can come to its end without an answer. */
function endsOpen(statement: Node | null | undefined): boolean {
  switch (statement?.type) {
    case "ReturnStatement":
    case "ThrowStatement":
      return false;
    case "BlockStatement":
      return (statement.body as Node[]).every(endsOpen);
    case "IfStatement":
      return endsOpen(statement.consequent) || endsOpen(statement.alternate);
    case "TryStatement":
      return (
        endsOpen(statement.finalizer) &&
        (endsOpen(statement.block) ||
          (!!statement.handler && endsOpen(statement.handler.body)))
      );
    case "SwitchStatement": {
      const cases = statement.cases as Node[];
      return (
        cases.every(({ test }) => test) ||
        (cases.at(-1)!.consequent as Node[]).every(endsOpen)
      );
    }
    default:
      return true;
  }
}

/** Marks a table whose names are languages. */
const LANGUAGES = "~";
let languageNames: Intl.DisplayNames | undefined;
/** `{ en, fr }` is one, `{ yes, no }` is not. */
function isLanguageTable(names: readonly (string | null)[]): boolean {
  languageNames ??= new Intl.DisplayNames("en", {
    type: "language",
    fallback: "none",
  });
  return (
    names.length > 1 &&
    names.every((name) => {
      if (!name || !/^[a-z]{2,3}(?:[-_][a-z\d]{2,8})*$/i.test(name)) return false;
      try {
        return !!languageNames!.of(name.replaceAll("_", "-"));
      } catch {
        return false;
      }
    })
  );
}

/** Asks for a row of a list: any, or the one at a place. */
const isRowStep = (step: Step | undefined): boolean =>
  step === EACH || /^\d+$/.test(String(step));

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

/** The lists a node sorts, cuts or swaps where they are. */
function movedLists(node: Node): Node[] {
  if (node.type === "AssignmentExpression") return assignedRows(node.left);
  return /^(?:Optional)?CallExpression$/.test(node.type) &&
    /MemberExpression$/.test(node.callee.type) &&
    MOVES_ROWS.test(
      node.callee.property.name ?? node.callee.property.value ?? "",
    )
    ? [node.callee.object]
    : [];
}

/** What a node asks a table by, or makes the address of a page of. */
function askedBy(node: Node): Node[] {
  if (/MemberExpression$/.test(node.type)) {
    return node.computed && !/Literal$/.test(node.property.type)
      ? [node.property]
      : [];
  }
  return node.type === "ObjectProperty" &&
    keyOf(node) === "params" &&
    node.value.type === "ObjectExpression"
    ? (node.value.properties as Node[]).flatMap((property) =>
        property.type === "ObjectProperty" ? [property.value] : [],
      )
    : [];
}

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
      kind: module.path.endsWith(".json")
        ? "json"
        : /\.(?:mdx?|ya?ml)$/.test(module.path)
          ? "yaml"
          : "string",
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

const attributeName = ({ name }: Node): string =>
  name?.type === "JSXNamespacedName"
    ? `${name.namespace.name}:${name.name.name}`
    : String(name?.name ?? "");

/** The expressions whose markup an element shows as its own. */
function htmlExpressions(element: Node): Node[] {
  const given = (of: Node): Node[] =>
    (of.openingElement.attributes as Node[]).flatMap((attribute) => {
      const value = attribute.value as Node | null;
      const expression =
        value?.type === "JSXExpressionContainer"
          ? unwrapped(value.expression)
          : null;
      if (!expression) return [];
      const name = attributeName(attribute);
      if (name === "set:html") return [expression];
      if (name !== "dangerouslySetInnerHTML") return [];
      const [html, ...others] =
        expression.type === "ObjectExpression"
          ? (expression.properties as Node[])
          : [];
      // Whatever else the object holds may be what is shown instead.
      return others.length === 0 &&
        html?.type === "ObjectProperty" &&
        keyOf(html) === "__html"
        ? [html.value as Node]
        : [expression];
    });
  if (/^[A-Z]|\./.test(tagOf(element.openingElement.name))) return [];
  const children = (element.children as Node[]).filter(
    (child) => !(child.type === "JSXText" && /^\s*$/.test(child.value)) &&
      !(
        child.type === "JSXExpressionContainer" &&
        child.expression.type === "JSXEmptyExpression"
      ),
  );
  const [only, ...others] = children;
  return only?.type === "JSXElement" &&
    others.length === 0 &&
    tagOf(only.openingElement.name) === "Fragment"
    ? given(only)
    : given(element);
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
  const module = resolver.hold(moduleOf("", source, root as Node));
  const found = new Map<number, TextExpression[]>();
  for (const node of module.parents.keys()) {
    if (node.type !== "JSXElement") continue;
    const expressions = textExpressions(
      node as unknown as { children: unknown },
    );
    const given = givenTexts(node);
    const html = htmlExpressions(node);
    if (
      expressions.length + given.length + html.length === 0 ||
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
      ...html.map((expression) => ({
        start: expression.start,
        end: expression.end,
        references: resolver.references(
          resolver.evaluate(expression, module, []),
        ),
        html: true as const,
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
  const module = resolver.hold(moduleOf("", projection.source, program));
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
      ...(attributes.some(({ type }) => type === "JSXSpreadAttribute")
        ? {
            spreads: spreadsOf(attributes, attributeName, (argument) =>
              resolver.references(
                resolver.evaluate(argument, module, []),
                MAX_NESTED,
              ),
            ),
          }
        : {}),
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

/**
 * The one of several same texts that stands under the page's language in a
 * table of languages: `{ en: …, fr: … }` on a page that says `lang="en"`.
 */
function inLanguage<Literal extends PlacedLiteral>(
  literals: readonly Literal[],
  language: string | undefined,
): Literal | null {
  if (!language) return null;
  const wanted = language.toLowerCase();
  const names = [wanted, wanted.split("-")[0]!];
  const under = (literal: Literal) =>
    (literal.branches ?? []).flatMap((branch) => {
      const at = branch.lastIndexOf("=");
      const table = branch.slice(0, at);
      return table.endsWith(LANGUAGES)
        ? [[table, branch.slice(at + 1).toLowerCase()] as const]
        : [];
    });
  for (const name of names) {
    const mine = literals.filter((literal) =>
      under(literal).some(([, key]) => key === name),
    );
    if (mine.length === 0) continue;
    if (mine.length > 1) return null;
    const tables = under(mine[0]!).flatMap(([table, key]) =>
      key === name ? [table] : [],
    );
    return literals.every((literal) =>
      under(literal).some(([table]) => tables.includes(table)),
    )
      ? mine[0]!
      : null;
  }
  return null;
}

/**
 * The runs of the one markup literal whose own text the page shows. What
 * stands inside its tags the page is not asked about, so that is offered only
 * when every value it could show instead is known.
 */
function shownRuns(
  literals: readonly PlacedLiteral[] | null,
  shown: string | null,
  unread: boolean,
  language?: string,
): PlacedLiteral[] {
  if (!literals || !shown || !plain(shown)) return [];
  const words = plain(shown).split(" ");
  const held = new Map<string, PlacedLiteral[]>();
  const whole: PlacedLiteral[] = [];
  for (const literal of literals) {
    const id = textPlaceId(literal);
    const runs = held.has(id) ? null : readHtmlRuns(literal.value);
    // It may say the same in a way that is not read.
    if (!held.has(id) && !runs) {
      if (words.every((word) => literal.value.includes(word))) return [];
    }
    const own = runs?.filter(({ nested }) => !nested).map(({ shown: text }) => text);
    if (!runs || plain(own!.join("")) !== plain(shown)) continue;
    held.set(
      id,
      runs
        .filter(({ text, nested }) => plain(text) !== "" && !(nested && unread))
        .map((run) => ({ ...literal, value: run.text, run })),
    );
    whole.push(literal);
  }
  const only = whole.length > 1 ? inLanguage(whole, language) : whole[0];
  return only && !only.fixed ? held.get(textPlaceId(only))! : [];
}

/** The one literal the page shows, or null where it is not to be changed. */
function shownLiteral<Literal extends PlacedLiteral>(
  ...of: Parameters<typeof literalShown<Literal>>
): Literal | null {
  const literal = literalShown(...of);
  return literal?.fixed ? null : literal;
}

function literalShown<Literal extends PlacedLiteral>(
  literals: readonly Literal[] | null,
  shown: string | null,
  /** Not every value is known: only the very text is taken. */
  partial = false,
  /** The language the page says it is in. */
  language?: string,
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
  if (exact.length > 1) return inLanguage(exact, language);
  if (exact.length > 0) return exact[0]!;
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
      .filter(({ value, fixed }) => !fixed && plain(value) === plain(shown))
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

/** Each text in the markup an expression says; itself where none is found. */
function describedRuns(
  source: string,
  expression: Readonly<{ start: number; end: number }>,
  literals: readonly PlacedLiteral[] | null,
  read: ReadFile,
  shown: string | null,
  unread: boolean,
  language?: string,
): ComputedText[] {
  const runs = shownRuns(literals, shown, unread, language);
  return (runs.length > 0 ? runs : [null]).map((run) =>
    described(source, expression, run, read, shown),
  );
}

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
  /** The language the page says it is in there. */
  language?: string;
}): ComputedText[] {
  const { path, read, renderPath, shown, language } = input;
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
        shownLiteral(literals, shown, resolver.partial, language),
        read,
        shown,
        sameLiterals(literals, shown),
      );
    }),
    ...htmlExpressions(element).flatMap((expression) =>
      describedRuns(
        module.source,
        expression,
        resolver.literals(resolver.evaluate(expression, module, renderPath)),
        read,
        shown,
        resolver.unread,
        language,
      ),
    ),
    ...givenTexts(element)
      .map((attribute) =>
        described(
          module.source,
          givenValue(attribute),
          shownLiteral(
            resolver.literals(resolver.given(attribute, module, renderPath)),
            shown,
            resolver.partial,
            language,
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
  /** Every file of the Theme: its content files are found among them. */
  paths?: readonly string[];
  /** The language the page says it is in there. */
  language?: string;
}): ComputedText[] {
  const { path, expressions, read, uses, shown, language } = input;
  const source = read(path);
  if (source === undefined) return [];
  const found = expressions.flatMap((expression) => {
    const resolver = new Resolver(read, uses, input.modules, input.paths);
    const literals = resolver.literals(
      resolver.fromReferences(expression.references, unparsed(path)),
    );
    if (expression.html) {
      return describedRuns(
        source,
        expression,
        literals,
        read,
        shown,
        resolver.unread,
        language,
      );
    }
    const origin = shownLiteral(literals, shown, resolver.partial, language);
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
  const { run, ...whole } = literal;
  if (run) {
    return writeTextLiteral(
      source,
      { ...whole, value: run.html },
      writeHtmlRun(run, value),
    );
  }
  const written = source.slice(literal.start, literal.end);
  const quote = written[0]!;
  const text =
    literal.kind === "jsx"
      ? // Nothing between the tags would give the component nothing.
        escapeAstroText(value) || '{""}'
      : literal.kind === "attribute"
        ? `"${escapeAstroAttribute(value)}"`
        : literal.kind === "prop"
          ? astroPropText(value)
        : literal.kind === "json"
          ? JSON.stringify(value)
          : literal.kind === "yaml"
            ? yamlText(written, value)
            : literal.kind === "template"
            ? `\`${value
                .replace(/[\\`]|\$(?=\{)/g, "\\$&")
                .replaceAll("\r", "\\r")}\``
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
  const { run, ...whole } = literal;
  if (run) return holdsTextLiteral(source, { ...whole, value: run.html });
  const written = source.slice(literal.start, literal.end);
  if (literal.kind === "yaml") return holdsYamlText(written, literal.value);
  if (literal.kind === "jsx") {
    return readAstroEntities(written)?.replace(/\s+/g, " ") === literal.value;
  }
  if (literal.kind === "prop") {
    return /^(["'])[\s\S]*\1$/.test(written) && written.slice(1, -1) === literal.value;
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
