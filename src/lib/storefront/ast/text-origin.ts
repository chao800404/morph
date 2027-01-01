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
import picomatch from "picomatch/posix";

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
import { astroTextTagNames } from "../theme-framework/astro-text-tags";
import { isFilledFromState, isFromState } from "./runtime-state";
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
    /** What stands between a component's tags, with the tags in it. */
    | "markup"
    | "yaml";
  /** A slot is given it as a text: what looks like markup in it is none. */
  isText?: true;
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
/**
 * What a call gives a function: a text it says itself, which a table may be
 * asked by, or where the value comes from; null where that is not known.
 */
type Said = Readonly<{ text: string }>;
type Argument = Said | (() => Values) | null;
type GivenReference = Said | readonly TextReference[] | null;
/** What one call may say of what it gives, in characters. */
const MAX_GIVEN = 4000;
/** A call, with what the source itself says it is given. */
const calledWith = (given: readonly GivenReference[]): string => {
  const said = JSON.stringify(given);
  return given.some((each) => each !== null) && said.length <= MAX_GIVEN
    ? `${CALLED}${said}`
    : CALLED;
};
const isCall = (step: Step | undefined): boolean =>
  typeof step === "string" && step.startsWith(CALLED);
/** What a request's middleware gives every page, as a module of its own. */
const LOCALS = "astro:locals";
/** Where an Astro site asks for its content files. */
const CONTENT = "astro:content";
/** `import.meta.glob(…)`: the modules of a folder, by their paths. */
const GLOB = "import.meta.glob";
/** What a use puts in a slot, beside the props it gives. */
const SLOT = "<slot>";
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
  /** What the element says beside it. */
  among?: TextsAmong;
}>;

/** The texts of an element in their order, null for one the code says. */
type TextsAmong = Readonly<{
  texts: readonly (string | null)[];
  /** Which of those the code says. */
  at: number;
}>;

export type ComputedText = Readonly<{
  /** Where the expression stands, for its place in Code. */
  line: number;
  column: number;
  expression: string;
  origin: (PlacedLiteral & Readonly<{ line: number }>) | null;
  /** Without an origin: the several places that say this very text. */
  candidates?: readonly PlacedLiteral[];
  /** Without an origin: the page's own state says what it is. */
  runtime?: true;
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
  /** One of those a table or a list has: the one asked for may be missing. */
  maybe?: true;
  /** Asked for by a name that is known, whatever language the page is in. */
  isNamed?: true;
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
      /** Each row gives several. */
      flat?: true;
      fn: Node;
      module: Module;
      above: RenderPath;
    }>
  /** `Object.entries(of)`, or one of them: a name and its value. */
  | Readonly<{ kind: "entries" | "entry"; of: readonly Value[] }>
  /** `{ a, ...rest }`: an object without the names taken out before. */
  | Readonly<{ kind: "rest"; of: readonly Value[]; without: readonly string[] }>
  /** A file of the Theme with all it exports. */
  | Readonly<{ kind: "file"; module: Module; lazy: boolean }>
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
  /** Empty tables and lists that code fills, and does nothing else to. */
  filled: Map<Node, { value: Node; module: Module }[]>;
  /** Lists and objects given what is not read, or by a function. */
  open: Set<Node>;
  /** Texts a table is asked by, or a page's address is made of. */
  keys: Set<Node>;
};

const noFacts = (): Facts => ({
  moved: new Set(),
  given: new Map(),
  givenElsewhere: [],
  filled: new Map(),
  open: new Set(),
  keys: new Set(),
});

type FactsOfModules = { value: Facts; seen: Set<string>; busy: boolean };

/** Kept with the sources they are of. */
const NO_FACTS = noFacts();
const factsOf = new WeakMap<ModuleCache, FactsOfModules>();

/** A call that is followed, within the one its function was made in. */
type Call = Readonly<{
  fn: Node;
  given: readonly Argument[] | null;
  around: Call | undefined;
}>;

const DATA_FILE = /\.(?:json|mdx?|ya?ml)$/;

export class Resolver {
  private depth = 0;
  private work = 0;
  private tooMuch = false;
  /** What the function was called with that such a path stands in. */
  private readonly calls = new WeakMap<RenderPath, Call>();
  /** The file whose call is followed. */
  private caller: Module | null = null;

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
        case "NewExpression": {
          // A set has the rows of its list, each once.
          if (node.callee.name !== "Set" || node.arguments.length !== 1) {
            return [{ kind: "node", node, module, above }];
          }
          const rows = this.evaluate(node.arguments[0], module, above);
          return rows && rows.map((value) => ({ ...value, moved: true }));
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
            if (/^(?:map|flatMap)$/.test(method) && isFunction(first)) {
              const flat = method === "flatMap" ? { flat: true as const } : {};
              return [{ kind: "mapped", fn: first!, module, above, ...flat }];
            }
            // `list.at(-1)`: which row that is depends on the list.
            if (method === "at" && node.arguments.length === 1) {
              return this.step(this.evaluate(callee.object, module, above), EACH);
            }
            if (
              first &&
              ((method === "all" && callee.object.name === "Promise") ||
                (method === "from" &&
                  callee.object.name === "Array" &&
                  node.arguments.length === 1 &&
                  first.type !== "ObjectExpression"))
            ) {
              return this.evaluate(first, module, above);
            }
            if (
              callee.object.name === "Object" &&
              /^(?:entries|values)$/.test(method) &&
              first
            ) {
              const of = this.evaluate(first, module, above);
              return (
                of && [
                  method === "entries"
                    ? { kind: "entries", of }
                    : { kind: "entries", of: [{ kind: "entries", of }] },
                ]
              );
            }
            if (method === "glob" && callee.object.type === "MetaProperty") {
              const asked = globAsked(node.arguments);
              return asked
                ? [
                    { kind: "import", specifier: GLOB, name: asked, steps: [], module },
                  ]
                : null;
            }
            if (/^(?:get|values|entries)$/.test(method)) {
              const held = this.evaluate(callee.object, module, above);
              if (held && held.length > 0 && held.every(isMap)) {
                return method === "get"
                  ? this.step(held, EACH)
                  : method === "entries"
                    ? [{ kind: "entries", of: held }]
                    : [{ kind: "entries", of: [{ kind: "entries", of: held }] }];
              }
            }
            if (!this.read && method === "render" && isAstroSlots(callee.object)) {
              const slot = named(first);
              return slot === null
                ? null
                : [{ kind: "prop", steps: [`${SLOT}${slot}`], module }];
            }
          }
          const called = this.evaluate(callee, module, above);
          const [only, ...others] = called ?? [];
          const given = (node.arguments as Node[]).map((argument) =>
            named(unwrapped(argument)),
          );
          if (
            called &&
            called.length > 0 &&
            called.every((value) => value.kind === "node" && isFunction(value.node))
          ) {
            return called.reduce<Values>(
              (all, value) =>
                this.either(
                  all,
                  value.kind === "node"
                    ? this.answered(
                        value,
                        (node.arguments as Node[]).some(isSpread)
                          ? null
                          : (node.arguments as Node[]).map((argument, index) =>
                              given[index] !== null
                                ? { text: given[index]! }
                                : () => this.evaluate(argument, module, above),
                            ),
                      )
                    : null,
                ),
              [],
            );
          }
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
          return this.step(
            called,
            calledWith(
              (node.arguments as Node[]).map((argument, index) =>
                given[index] !== null
                  ? { text: given[index]! }
                  : this.read || isSpread(argument) || isFunction(argument)
                    ? null
                    : this.references(
                        this.evaluate(argument, module, above),
                        2,
                      ),
              ),
            ),
          );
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

  private orElse(given: Values, other: () => Values, empty: boolean): Values {
    const values = this.read ? this.followed(given) : given;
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
    const unsure = kept.some(({ maybe }) => maybe);
    if (kept.length === values.length && !unsure) return kept;
    const rest = other();
    if (unsure && !rest) {
      this.leaveOut();
      return kept;
    }
    return kept.length === 0 ? rest : this.either(kept, rest);
  }

  /** The same, with what other files of the Theme say in their place. */
  private followed(values: Values): Values {
    return (
      values &&
      values.reduce<Values>(
        (all, value) =>
          this.either(
            all,
            value.kind === "import" &&
              !(value.name === "default" && namesPicture(value.specifier))
              ? this.follow(value)
              : [value],
          ),
        [],
      )
    );
  }

  /** What a function of the source answers such a call. */
  private answered(
    { node, module, above }: Extract<Value, { kind: "node" }>,
    given: readonly Argument[] | null,
  ): Values {
    // A path of its own, so that what is read later still knows the call.
    const inside = [...above];
    this.calls.set(inside, { fn: node, given, around: this.calls.get(above) });
    return this.returned(node, module, inside);
  }

  /** What each value has at `step`. */
  step(values: Values, step: Step): Values {
    if (!values) return null;
    const found: Value[] = [];
    for (const value of values) {
      const next = this.stepOne(value, step);
      if (!next) return null;
      const { branches, isNamed } = value;
      const isFilled =
        value.kind === "node" &&
        factsOf.get(this.modules)?.value.filled.has(value.node) === true;
      const maybe = value.maybe || step === EACH || isFilled;
      const named = isNamed || (isFilled && step !== EACH && !isRowStep(step));
      found.push(
        ...next.map((inner) => ({
          ...inner,
          ...(branches
            ? { branches: [...branches, ...(inner.branches ?? [])] }
            : {}),
          ...(maybe ? { maybe: true as const } : {}),
          ...(named ? { isNamed: true as const } : {}),
        })),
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
      if (!isRowStep(step)) return null;
      const row = this.returned(value.fn, value.module, value.above);
      return value.flat ? this.step(row, EACH) : row;
    }
    if (value.kind === "entries") {
      const [only] = value.of;
      if (!isRowStep(step)) return null;
      return only?.kind === "entries"
        ? this.step(only.of, EACH)
        : [{ kind: "entry", of: value.of }];
    }
    if (value.kind === "rest") {
      if (isCall(step) || step === EACH) return null;
      return value.without.includes(String(step))
        ? [{ kind: "absent" }]
        : this.step(value.of, step);
    }
    if (value.kind === "entry") {
      // Its name is not followed: the code goes by it.
      return String(step) === "1" ? this.step(value.of, EACH) : null;
    }
    if (value.kind === "file") {
      if (value.lazy) return isCall(step) ? [{ ...value, lazy: false }] : null;
      return isCall(step) || step === EACH
        ? null
        : this.exported(value.module, String(step));
    }
    if (value.kind !== "node") return null;
    const { node, module, above } = value;
    if (this.facts().open.has(node) && !isCall(step)) return null;
    // A text or a number has none of the names an object of its place has.
    if (
      /^(?:String|Numeric|Boolean)Literal$/.test(node.type) &&
      !isCall(step) &&
      !isRowStep(step)
    ) {
      this.partial = true;
      return [{ kind: "absent" }];
    }
    if (isCall(step)) {
      if (!isFunction(node)) return null;
      const caller = this.caller;
      const said =
        step === CALLED
          ? null
          : (JSON.parse(String(step).slice(CALLED.length)) as GivenReference[]);
      return this.answered(
        value,
        said &&
          said.map((given) =>
            given === null || "text" in given
              ? (given as Said | null)
              : () => (caller ? this.fromReferences(given, caller) : null),
          ),
      );
    }
    if (isMap(value)) {
      if (step !== EACH) return null;
      const [pairs] = node.arguments as Node[];
      const filled = this.filledWith(node);
      if (!pairs) return filled ?? null;
      this.partial = true;
      const given = this.step(
        this.step(this.evaluate(pairs, module, above), EACH),
        1,
      );
      return filled === undefined ? given : this.either(given, filled);
    }
    if (node.type === "ObjectExpression") {
      const properties = node.properties as Node[];
      const filled = this.filledWith(node);
      if (filled !== undefined) return filled;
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
      const filled = isRowStep(step) ? this.filledWith(node) : undefined;
      if (filled !== undefined) {
        return rows.reduce<Values>(
          (all, row) => this.either(all, this.evaluate(row!, module, above)),
          filled,
        );
      }
      const isMoved = step !== EACH && this.facts().moved.has(node);
      if (isMoved) this.partial = true;
      if (step !== EACH && !isMoved) {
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

  /** What code puts in a table or a list; undefined where it puts nothing. */
  private filledWith(node: Node): Values | undefined {
    // While it is found out, as far as it is known.
    this.facts();
    const filled = factsOf.get(this.modules)?.value.filled.get(node);
    if (!filled) return undefined;
    // Where each of them stands the page alone knows.
    this.partial = true;
    return filled.reduce<Values>(
      (all, { value, module }) =>
        this.either(all, this.evaluate(value, module, [])),
      [],
    );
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
    const isGiven = (values: Values) =>
      !values?.every(({ kind }) => kind === "absent");
    // What stands between its tags is given last of all.
    if (name === "children") {
      const between = this.children(element, module, above);
      if (isGiven(between)) return between;
    }
    // The last that names it is what it is given, a spread where it may.
    const found: Value[] = [];
    for (const attribute of [...attributes].reverse()) {
      const isSpreadOne = attribute.type === "JSXSpreadAttribute";
      if (!isSpreadOne && attribute.name?.name !== name) continue;
      const values = isSpreadOne
        ? this.step(this.evaluate(attribute.argument, module, above), name)
        : this.given(attribute, module, above);
      if (!values) return null;
      found.push(...values.filter(({ kind }) => kind !== "absent"));
      if (isSpreadOne ? !values.some(({ kind }) => kind === "absent") : true) {
        return found.length > 0 ? found : [{ kind: "absent" }];
      }
    }
    return [...found, { kind: "absent" }];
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
    // The elements beside it say their own texts.
    const texts = written.filter((child) => child.type !== "JSXElement");
    const only = written.length > 1 ? texts[0] : written[0]!;
    if (!only || (written.length > 1 && texts.length > 1)) return null;
    if (written.length > 1) this.partial = true;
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
      if (!property) return null;
      if (property.type === "RestElement") {
        const without = namesSaid({
          ...pattern,
          type: "ObjectExpression",
          properties: (pattern.properties as Node[]).filter(
            (entry) => entry !== property,
          ),
        });
        const of = without && property.argument.type === "Identifier" && value();
        return of ? [{ kind: "rest", of, without }] : null;
      }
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
    let call = this.calls.get(above);
    while (call && call.fn !== fn) call = call.around;
    if (call) {
      const said = call.given && (call.given[index] ?? null);
      if (typeof said === "function") return said();
      if (!said) {
        return call.given && index >= call.given.length
          ? [{ kind: "absent" }]
          : null;
      }
      // To ask a table by: it is not followed to where the call says it.
      const literal = { start: -1, end: -1, value: said.text, kind: "string" };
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
    // As it is written: what is put in a list that was put in a table before.
    const nodes = [...module.parents.keys()].sort(
      (one, other) => one.start - other.start,
    );
    for (const node of nodes) {
      for (const list of movedLists(node)) {
        // A copy made first is what is changed, not the list.
        if (isCopy(list)) continue;
        for (const value of values(list)) {
          if (value.kind === "node") facts.moved.add(value.node);
        }
      }
      for (const change of this.changedByCall(node, values)) {
        if (change.isMoved) facts.moved.add(change.node);
        else facts.open.add(change.node);
      }
      for (const { list, rows, isOpen } of rowsAdded(node)) {
        for (const value of values(list)) {
          if (
            value.kind !== "node" ||
            !(isMap(value) || value.node.type === "ArrayExpression")
          ) {
            continue;
          }
          if (isOpen) facts.open.add(value.node);
          facts.filled.set(value.node, [
            ...(facts.filled.get(value.node) ?? []),
            ...rows.map((row) => ({ value: row, module })),
          ]);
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
          const puts =
            !names &&
            node.type === "AssignmentExpression" &&
            node.operator === "=" &&
            value.node.type === "ObjectExpression" &&
            value.node.properties.length === 0 &&
            (!held || facts.filled.has(value.node));
          if (puts) {
            facts.filled.set(value.node, [
              ...(facts.filled.get(value.node) ?? []),
              { value: node.right, module },
            ]);
          } else facts.filled.delete(value.node);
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

  /** What a function of the Theme changes of what it is called with here. */
  private changedByCall(
    node: Node,
    values: (node: Node) => readonly Value[],
  ): Readonly<{ node: Node; isMoved: boolean }>[] {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      node.arguments.length === 0
    ) {
      return [];
    }
    return values(node.callee).flatMap((fn) =>
      fn.kind !== "node" || !isFunction(fn.node)
        ? []
        : changesOf(fn.node, fn.module).flatMap(({ index, steps, isMoved }) => {
            const given = node.arguments[index] as Node | undefined;
            if (!given || isSpread(given) || isCopy(given)) return [];
            const changed = steps.reduce<Values>(
              (all, step) => this.step(all, step),
              values(given),
            );
            return (changed ?? []).flatMap((value) =>
              value.kind === "node" ? [{ node: value.node, isMoved }] : [],
            );
          }),
    );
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
    if (name.type === "JSXIdentifier") {
      return this.componentNamed(name.name, name, module);
    }
    return name.type === "JSXMemberExpression" &&
      name.object.type === "JSXIdentifier"
      ? this.partOf(name.object.name, name.property.name, name, module)
      : null;
  }

  /** `Card.Title`: of a whole file, or what a component was given beside. */
  private partOf(
    name: string,
    part: string,
    from: Node,
    module: Module,
    hops = 0,
  ): Node | null {
    if (hops > 8) return null;
    for (const statement of (module.program.body ?? []) as Node[]) {
      if (!declares(statement, name)) continue;
      if (statement.type !== "ImportDeclaration") break;
      const specifier = (statement.specifiers as Node[]).find(
        (entry) => entry.local.name === name,
      )!;
      const source = statement.source.value as string;
      if (specifier.type === "ImportNamespaceSpecifier") {
        return this.exportedComponent(module, source, part);
      }
      const held = this.imports(module, source);
      const found =
        held &&
        exportOf(
          held,
          specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : (specifier.imported.name ?? specifier.imported.value),
        );
      const local =
        found?.kind === "local"
          ? found.name
          : found?.kind === "node" && found.node.type === "Identifier"
            ? found.node.name
            : null;
      return held && local
        ? this.partOf(local, part, held.program, held, hops + 1)
        : null;
    }
    const given = [...module.parents.keys()].filter(
      (node) =>
        node.type === "AssignmentExpression" &&
        node.left.type === "MemberExpression" &&
        !node.left.computed &&
        node.left.object.name === name &&
        node.left.property.name === part,
    );
    if (given.length === 1) return this.functionOf(given[0]!.right, module);
    if (given.length > 1) return null;
    const values = this.step(this.named(name, from, module, []), part);
    const only = onlyOf(values);
    return only?.kind === "node" && isFunction(only.node) ? only.node : null;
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
    return this.exported(module, name, hops);
  }

  /** What a file of the Theme exports under a name. */
  private exported(module: Module, name: string, hops = 0): Values {
    if (DATA_FILE.test(module.path)) {
      const whole: Values = [
        { kind: "node", node: module.program, module, above: [] },
      ];
      if (/\.mdx?$/.test(module.path)) {
        return name === "frontmatter" ? whole : null;
      }
      return name === "default" ? whole : this.step(whole, name);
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
      const under = value.branches
        ? value.isNamed
          ? ofNoLanguage({ branches: value.branches })
          : { branches: value.branches }
        : {};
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
        found.push(...(value.isNamed ? inner.map(ofNoLanguage) : inner));
        continue;
      }
      if (/^(?:use|mapped|entries|entry|rest|file)$/.test(value.kind)) return null;
      if (value.kind !== "node" && value.kind !== "prop") return null;
      if (value.kind === "prop") {
        const given = this.givenByUses(value.module.path, value.steps, 0);
        if (!given) return null;
        found.push(...given);
        continue;
      }
      const literal = literalOf(value.node, value.module);
      // `<>A text</>` is the text it holds.
      const held =
        value.node.type === "JSXFragment" &&
        this.children(value.node, value.module, value.above);
      const said =
        held && held.every(({ kind }) => kind !== "absent")
          ? this.literals(held)
          : null;
      if (said) {
        found.push(...said.map((literal) => ({ ...literal, ...under })));
        continue;
      }
      // An element says its own text; what stands beside it must be exact.
      if (/^JSX(?:Element|Fragment)$/.test(value.node.type)) {
        this.partial = true;
        continue;
      }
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
    if (value.specifier === GLOB) return this.globbed(value);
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
    return this.steps(whole, value.name === "*" ? rest : value.steps, value.module);
  }

  private steps(whole: Values, steps: readonly Step[], from: Module): Values {
    const { caller } = this;
    this.caller = from;
    try {
      return steps.reduce<Values>((all, step) => this.step(all, step), whole);
    } finally {
      this.caller = caller;
    }
  }

  /** What the files `import.meta.glob` names say at the value's steps. */
  private globbed(value: Extract<Value, { kind: "import" }>): Values {
    const [first, ...rest] = value.steps;
    if (!this.read || first === undefined || isCall(first)) return null;
    const { patterns, name, eager } = JSON.parse(value.name) as Glob;
    const all = globFiles(patterns, value.module.path, this.paths, this.aliases);
    if (!all || all.length === 0) return null;
    const asked =
      first === EACH ? null : placeFrom(value.module.path, String(first));
    const files = asked === null ? all : all.filter((path) => path === asked);
    if (files.length === 0) return [{ kind: "absent" }];
    // Which of them it is the page alone knows.
    if (asked === null) this.partial = true;
    const names = files.map(
      (path) => path.split("/").at(-1)!.replace(/\.[^.]+$/, ""),
    );
    const table = `${value.name}${isLanguageTable(names) ? LANGUAGES : ""}`;
    let found: Values = [];
    for (const [index, path] of files.entries()) {
      const module = this.load(path);
      if (!module) return null;
      const whole: Values = [{ kind: "file", module, lazy: false }];
      const said = this.steps(
        eager
          ? name
            ? this.step(whole, name)
            : whole
          : name
            ? null
            : [{ kind: "file", module, lazy: true }],
        rest,
        value.module,
      );
      found = this.either(
        found,
        said &&
          said.map((one) => ({
            ...one,
            ...(asked === null ? { maybe: true as const } : {}),
            branches: [`${table}=${names[index]}`, ...(one.branches ?? [])],
          })),
      );
      if (!found) return null;
    }
    return found;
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
        this.work += 1;
        if (this.work > MAX_WORK) this.tooMuch = true;
        if (this.tooMuch) return null;
        if (this.componentUsed(file, use) !== path) continue;
        used = true;
        // A spread may give the prop, or another value for it.
        if (use.spread) this.partial = true;
        if (use.spread && !use.spreads) this.unread = true;
        const own = Object.hasOwn(use.props, name)
          ? use.props[name]
          : undefined;
        const given = this.namedIn(file, own, use.spreads, steps, depth, true);
        if (given) {
          found.push(
            ...(name.startsWith(SLOT)
              ? given.map((literal) =>
                  literal.kind === "markup"
                    ? literal
                    : { ...literal, isText: true as const },
                )
              : given),
          );
        } else this.leaveOut();
      }
    }
    return used ? found : null;
  }

  private readonly usedFiles = new Map<string, string | null>();
  private componentUsed(file: string, use: AstroComponentUse): string | null {
    const id = `${file}\n${use.specifier}\n${use.name}`;
    const held = this.usedFiles.get(id);
    if (held !== undefined) return held;
    const path = this.componentAt(file, use.specifier, use.name);
    this.usedFiles.set(id, path);
    return path;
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
        if (step !== undefined) {
          if (isCall(step)) return null;
          // Nor has a text any rows; the list is another of the values.
          this.partial = true;
          continue;
        }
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
      if (value.kind === "entries" && nested > 0) {
        found.push({
          from: "each",
          row: this.references(this.step([value], EACH), nested - 1),
        });
        continue;
      }
      if (value.kind === "rest" && nested > 0) {
        found.push({
          from: "fields",
          fields: Object.fromEntries(value.without.map((name) => [name, []])),
          spreads: [{ of: this.references(value.of, nested), over: [] }],
        });
        continue;
      }
      if (value.kind === "entry" && nested > 0) {
        found.push({
          from: "fields",
          fields: {
            0: null,
            1: this.references(this.step([value], 1), nested - 1),
          },
        });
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

type Glob = Readonly<{
  patterns: readonly string[];
  /** The one export that is asked for; null for the whole file. */
  name: string | null;
  eager: boolean;
}>;

/** What `import.meta.glob(…)` asks for, where it plainly says so. */
function globAsked([first, options]: readonly Node[]): string | null {
  const patterns =
    first?.type === "ArrayExpression"
      ? (first.elements as Node[]).map((each) => named(each))
      : [named(first)];
  const said = new Map<string, Node>();
  if (options) {
    if (!namesSaid(options)) return null;
    for (const property of options.properties as Node[]) {
      said.set(keyOf(property)!, property.value);
    }
  }
  const [eager, name] = [said.get("eager"), said.get("import")];
  if (
    patterns.some((pattern) => pattern === null) ||
    [...said.keys()].some((key) => key !== "eager" && key !== "import") ||
    (eager && eager.type !== "BooleanLiteral") ||
    (name && named(name) === null)
  ) {
    return null;
  }
  return JSON.stringify({
    patterns,
    name: name ? named(name) : null,
    eager: eager?.value ?? false,
  });
}

/** How many files of a folder are read for one text. */
const MAX_GLOB_FILES = 300;

/** The Theme's files a glob names; null where one of its patterns is not read. */
/** The file `./name` or `/name` is, as a file of the Theme says it. */
function placeFrom(from: string, asked: string): string | null {
  if (asked.startsWith("/")) return asked.slice(1);
  if (!/^\.\.?\//.test(asked)) return null;
  const whole = from.split("/").slice(0, -1);
  for (const part of asked.split("/")) {
    if (part === "..") whole.pop();
    else if (part !== ".") whole.push(part);
  }
  return whole.join("/");
}

function globFiles(
  patterns: readonly string[],
  from: string,
  paths: readonly string[],
  aliases: ThemePathAliasConfig,
): string[] | null {
  const plainPatterns = patterns.map((pattern) => {
    const asked = pattern.replace(/^!/, "");
    return (
      placeFrom(from, asked) ??
      resolveThemeImport(from, asked, () => true, aliases)
    );
  });
  if (plainPatterns.some((pattern) => pattern === null)) return null;
  const all = plainPatterns as string[];
  const [taken, leftOut] = [false, true].map((isLeftOut) => {
    const own = all.filter(
      (_, index) => patterns[index]!.startsWith("!") === isLeftOut,
    );
    return own.length > 0 ? picomatch(own) : () => false;
  });
  const files = paths.filter((path) => taken!(path) && !leftOut!(path));
  return files.length > MAX_GLOB_FILES ? null : files;
}

const isAstroSlots = (node: Node): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.name === "slots" &&
  node.object.type === "Identifier" &&
  node.object.name === "Astro";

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

/** The same, which the page's language does not choose among others. */
const ofNoLanguage = <Of extends { branches?: readonly string[] }>(of: Of): Of =>
  of.branches
    ? {
        ...of,
        branches: of.branches.map((branch) =>
          branch.replace(`${LANGUAGES}=`, "="),
        ),
      }
    : of;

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

/** `new Map()`, which code fills, or one made of a list of pairs. */
const isMap = (value: Value): boolean =>
  value.kind === "node" &&
  value.node.type === "NewExpression" &&
  value.node.callee.name === "Map" &&
  value.node.arguments.length <= 1;

/** `list.push(row)`, `map.set(name, row)`: the list, and what it is given. */
function rowsAdded(
  node: Node,
): Readonly<{ list: Node; rows: Node[]; isOpen?: boolean }>[] {
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.property.name === "set" &&
    node.arguments.length === 2
  ) {
    return [{ list: node.callee.object, rows: [node.arguments[1]] }];
  }
  return node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    /^(?:push|unshift)$/.test(node.callee.property.name)
    ? [
        {
          list: node.callee.object,
          rows: (node.arguments as Node[]).filter((row) => !isSpread(row)),
          isOpen: (node.arguments as Node[]).some(isSpread),
        },
      ]
    : [];
}

type Change = Readonly<{
  /** Which of its arguments, and where in it. */
  index: number;
  steps: readonly string[];
  /** Its rows are put at other places, and nothing else. */
  isMoved: boolean;
}>;
const changesHeld = new WeakMap<Node, readonly Change[]>();

/** What a function changes of the objects and lists it is called with. */
function changesOf(fn: Node, module: Module): readonly Change[] {
  const held = changesHeld.get(fn);
  if (held) return held;
  const names = (fn.params as Node[]).map((param) => {
    const name = param.type === "AssignmentPattern" ? param.left : param;
    return name.type === "Identifier" ? (name.name as string) : null;
  });
  const found: Change[] = [];
  const take = (target: Node, isMoved: boolean) => {
    const steps: string[] = [];
    let to = unwrapped(target);
    while (/MemberExpression$/.test(to.type)) {
      const step = to.computed ? named(to.property) : to.property.name;
      steps.unshift(step ?? EACH);
      to = unwrapped(to.object);
    }
    const index = to.type === "Identifier" ? names.indexOf(to.name) : -1;
    if (index >= 0) found.push({ index, steps, isMoved });
  };
  const inside = (node: Node) => node.start >= fn.start && node.end <= fn.end;
  if (names.some((name) => name !== null)) {
    for (const node of module.parents.keys()) {
      if (!inside(node)) continue;
      for (const list of movedLists(node)) {
        if (!isCopy(list)) take(list, true);
      }
      for (const { list } of rowsAdded(node)) take(list, false);
      for (const { target } of valuesGiven(node)) {
        // `list[at] = row` puts a row at another place.
        if (movedLists(node).length === 0) take(target, false);
      }
    }
  }
  changesHeld.set(fn, found);
  return found;
}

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
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    /^(?:get|has|set|delete)$/.test(node.callee.property.name) &&
    node.arguments.length > 0 &&
    !isSpread(node.arguments[0])
  ) {
    return [node.arguments[0]];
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
        expression.type !== "JSXEmptyExpression" &&
        // `{" "}` keeps two things apart, and is no text.
        !(
          expression.type === "StringLiteral" && /^\s+$/.test(expression.value)
        ) &&
        // `{href ? <a>…</a> : title}` says a text where it draws no element.
        answersOf(expression).some((answer) => !holdsMarkup(answer)),
    );
}

/** What a condition may come to. */
function answersOf(expression: Node): Node[] {
  const node = unwrapped(expression);
  const none = (answer: Node) =>
    !/^(?:Null|Boolean)Literal$/.test(answer.type) &&
    !(answer.type === "Identifier" && answer.name === "undefined") &&
    !(answer.type === "StringLiteral" && answer.value === "");
  if (node.type === "ConditionalExpression") {
    const all = [node.consequent, node.alternate] as Node[];
    return all.some(holdsMarkup)
      ? all.flatMap(answersOf).filter(none)
      : all.flatMap(answersOf);
  }
  if (node.type === "LogicalExpression") {
    return node.operator === "&&"
      ? answersOf(node.right)
      : [node.left, node.right].flatMap(answersOf);
  }
  return [node];
}

/** What stands beside each of an element's own expressions. */
function textsAmong(element: Node): Map<Node, TextsAmong> {
  const said = new Set(
    textExpressions(element as unknown as { children: unknown }),
  );
  const own: Node[] = [];
  const texts = (element.children as Node[]).flatMap((child) => {
    if (child.type === "JSXText") {
      return [(child.extra?.raw as string | undefined) ?? child.value];
    }
    if (child.type !== "JSXExpressionContainer") return [];
    const { expression } = child;
    if (expression.type === "StringLiteral" && !said.has(expression)) {
      return [expression.value as string];
    }
    if (!said.has(expression)) return [];
    own.push(expression);
    return [null];
  });
  const decoded = texts.map((text) => text && readAstroEntities(text));
  if (
    texts.every((text) => text === null || !text.trim()) &&
    own.length === 1
  ) {
    return new Map();
  }
  return decoded.some((text, index) => text === null && texts[index] !== null)
    ? new Map()
    : new Map(own.map((each, at) => [each, { texts: decoded, at }]));
}

/**
 * What the page shows of one expression alone: of `Social: a, b`, drawn by
 * `{name}: {list}`, it is `Social` of the first. All of it where the texts
 * beside it do not tell them apart.
 */
function shownOf(among: TextsAmong | undefined, shown: string | null) {
  if (!among || !shown) return shown;
  // Spaces between them are the page's to draw, so none of them count.
  const places = [...shown].reduce<{ letters: string; at: number[]; next: number }>(
    (all, letter) => {
      if (!/\s/.test(letter)) {
        all.letters += letter;
        for (let index = 0; index < letter.length; index += 1) {
          all.at.push(all.next + index);
        }
      }
      all.next += letter.length;
      return all;
    },
    { letters: "", at: [], next: 0 },
  );
  const { letters, at } = places;
  // What stands before, between and after the expressions; those with nothing
  // between them are one.
  const between = [""];
  const groups: number[][] = [];
  for (const [index, text] of among.texts.entries()) {
    const said = text?.replace(/\s+/g, "") ?? null;
    if (said !== null) {
      between[between.length - 1] += said;
    } else if (groups.length > 0 && between.at(-1) === "") {
      groups.at(-1)!.push(index);
    } else {
      groups.push([index]);
      between.push("");
    }
  }
  const mine = groups.findIndex((group) => group.includes(among.at));
  const [first, last] = [between[0]!, between.at(-1)!];
  if (
    mine < 0 ||
    letters.length < first.length + last.length ||
    !letters.startsWith(first) ||
    !letters.endsWith(last)
  ) {
    return shown;
  }
  // As far to the left as they can stand, and as far to the right.
  const inner = between.slice(1, -1);
  const end = letters.length - last.length;
  const left: number[] = [];
  let from = first.length;
  for (const text of inner) {
    const found = letters.indexOf(text, from);
    if (found < 0 || found + text.length > end) return shown;
    left.push(found);
    from = found + text.length;
  }
  let to = end;
  for (let index = inner.length - 1; index >= 0; index -= 1) {
    const found = letters.lastIndexOf(inner[index]!, to - inner[index]!.length);
    // Only the two beside it part it from the others.
    if ((index === mine || index === mine - 1) && found !== left[index]) {
      return shown;
    }
    to = found;
  }
  const start = mine === 0 ? first.length : left[mine - 1]! + inner[mine - 1]!.length;
  const stop = mine === inner.length ? end : left[mine]!;
  const own = start < stop ? shown.slice(at[start]!, at[stop - 1]! + 1) : "";
  return groups[mine]!.length === 1 || own === "" ? plain(own) : shown;
}

const attributeName = ({ name }: Node): string =>
  name?.type === "JSXNamespacedName"
    ? `${name.namespace.name}:${name.name.name}`
    : String(name?.name ?? "");

/** `<a {...props} />`: the spread it may be given its text by. */
const childrenSpread = (element: Node): Node[] =>
  (element.children as Node[]).every(isBlank)
    ? (element.openingElement.attributes as Node[])
        .filter(({ type }) => type === "JSXSpreadAttribute")
        .slice(-1)
        .map(({ argument }) => argument)
    : [];

const isPlainTag = (tag: string): boolean => !/^[A-Z]|\./.test(tag);

/** The expressions whose markup an element shows as its own. */
function htmlExpressions(element: Node, isOwnTag = isPlainTag): Node[] {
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
  if (!isOwnTag(tagOf(element.openingElement.name))) return [];
  // A fragment in it is no element of the page: what it says is its own.
  const inside = (element.children as Node[]).filter(
    (child) =>
      child.type === "JSXElement" &&
      tagOf(child.openingElement.name) === "Fragment",
  );
  return [element, ...inside].flatMap(given);
}

/** The slots whose content stands among an `.astro` element's own. */
const slotsIn = (element: Node, isOwnTag: (tag: string) => boolean): Node[] =>
  !isOwnTag(tagOf(element.openingElement.name))
    ? []
    : (element.children as Node[]).filter(
        (child) =>
          child.type === "JSXElement" &&
          tagOf(child.openingElement.name) === "slot",
      );

/** An attribute's text, or `none` where it is not given. */
function attributeText(element: Node, name: string, none: string): string | null {
  const given = (element.openingElement.attributes as Node[]).find(
    (attribute) => attributeName(attribute) === name,
  );
  return given ? named(given.value ?? undefined) : none;
}

const isBlank = (child: Node): boolean =>
  (child.type === "JSXText" && /^\s*$/.test(child.value)) ||
  (child.type === "JSXExpressionContainer" &&
    child.expression.type === "JSXEmptyExpression");

/** Whether markup is plain tags and texts, or an icon between them. */
const isPlainMarkup = (child: Node): boolean => {
  if (child.type === "JSXText") return true;
  if (child.type !== "JSXElement") return false;
  const { attributes, name } = child.openingElement;
  return (
    (attributes as Node[]).every(
      ({ type, value }) =>
        type === "JSXAttribute" && value?.type !== "JSXExpressionContainer",
    ) &&
    (/^[a-z]/.test(tagOf(name))
      ? tagOf(name) !== "slot" && (child.children as Node[]).every(isPlainMarkup)
      : child.children.length === 0)
  );
};

/** What the use of an `.astro` component puts in each of its slots. */
function slotsGiven(
  element: Node,
  module: Module,
  resolver: Resolver,
): Record<string, readonly TextReference[] | null> {
  const bySlot = new Map<string, Node[]>();
  for (const child of element.children as Node[]) {
    const slot =
      child.type === "JSXElement" ? attributeText(child, "slot", "default") : "default";
    // It may be put in any of them.
    if (slot === null) return {};
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), child]);
  }
  return Object.fromEntries(
    [...bySlot]
      .filter(([, children]) => !children.every(isBlank))
      .map(([slot, children]) => [
        `${SLOT}${slot}`,
        slotContent(children, module, resolver),
      ]),
  );
}

/** The text of what is put in a slot, or stands in it where nothing is. */
function slotContent(
  content: readonly Node[],
  module: Module,
  resolver: Resolver,
): readonly TextReference[] | null {
  const contentOf = (given: readonly Node[]): readonly TextReference[] | null => {
    const children = given.filter((child) => !isBlank(child));
    const [only, ...others] = children;
    if (!only) return [];
    if (others.length === 0 && only.type === "JSXExpressionContainer") {
      return holdsMarkup(only.expression)
        ? null
        : resolver.references(resolver.evaluate(only.expression, module, []));
    }
    if (others.length === 0 && only.type === "JSXElement") {
      const tag = tagOf(only.openingElement.name);
      if (tag === "Fragment" && !(only.openingElement.attributes as Node[]).some(
        (attribute) => attributeName(attribute) !== "slot",
      )) {
        return contentOf(only.children);
      }
      if (tag === "slot" && only.children.every(isBlank)) {
        const name = attributeText(only, "name", "default");
        return name === null
          ? null
          : [{ from: "prop", steps: [`${SLOT}${name}`] }];
      }
    }
    const texts = children.filter((child) => child.type !== "JSXElement");
    // An icon beside it says nothing, whatever it is given.
    if (texts.length === 1 && children.length > 1) return contentOf(texts);
    if (!children.every(isPlainMarkup)) return null;
    const last = children.at(-1)!;
    const start = only.start + (only.type === "JSXText" ? /^\s*/.exec(module.source.slice(only.start, only.end))![0].length : 0);
    const end = last.end - (last.type === "JSXText" ? /\s*$/.exec(module.source.slice(last.start, last.end))![0].length : 0);
    return [
      {
        from: "literal",
        start,
        end,
        value: module.source.slice(start, end),
        kind: "markup",
      },
    ];
  };
  return contentOf(content);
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
  const tags = new Set(astroTextTagNames((root as Node).body));
  const isOwnTag = (tag: string) => isPlainTag(tag) || tags.has(tag);
  const found = new Map<number, TextExpression[]>();
  for (const node of module.parents.keys()) {
    if (node.type !== "JSXElement") continue;
    const expressions = textExpressions(
      node as unknown as { children: unknown },
    );
    const given = tags.has(tagOf(node.openingElement.name)) ? [] : givenTexts(node);
    const html = htmlExpressions(node, isOwnTag);
    const slots = slotsIn(node, isOwnTag).flatMap((slot) => {
      const name = attributeText(slot, "name", "default");
      return name === null ? [] : [{ slot, name }];
    });
    if (
      expressions.length + given.length + html.length + slots.length === 0 ||
      typeof node.start !== "number"
    ) {
      continue;
    }
    const among = textsAmong(node);
    found.set(node.start, [
      ...expressions.map((expression) => ({
        ...(among.has(expression) ? { among: among.get(expression)! } : {}),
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
      ...slots.map(({ slot, name }) => ({
        start: slot.start,
        end: slot.end,
        references: ((own) =>
          own && [{ from: "prop" as const, steps: [`${SLOT}${name}`] }, ...own])(
          slotContent(slot.children, module, resolver),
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
      props: Object.fromEntries([
        ...Object.entries(slotsGiven(node, module, resolver)),
        ...attributes
          .filter(({ type, name }) => type === "JSXAttribute" && name?.name)
          .map((attribute) => [
            String(attribute.name.name),
            resolver.references(
              resolver.given(attribute, module, []),
              MAX_NESTED,
            ),
          ]),
      ]),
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
    if (literal.isText) {
      if (plain(literal.value) !== plain(shown)) continue;
      held.set(id, [literal]);
      whole.push(literal);
      continue;
    }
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
  /** Every file of the Theme: a folder may be asked for as a whole. */
  paths?: readonly string[];
  /** The language the page says it is in there. */
  language?: string;
}): ComputedText[] {
  const { path, read, renderPath, shown, language } = input;
  const resolver = new Resolver(read, undefined, input.modules, input.paths);
  const module = resolver.load(path);
  const [line, column] = input.key.split(":").map(Number);
  const element =
    module &&
    elementStartingAt(module, offsetAt(module.source, line!, column!));
  if (!module || !element) return [];
  const texts = textExpressions(element as unknown as { children: unknown });
  const among = textsAmong(element);
  const found = [
    ...childrenSpread(element).map((given) => {
      const literals = resolver.literals(
        resolver.step(
          [{ kind: "use", element, module, above: renderPath }],
          "children",
        ),
      );
      return described(
        module.source,
        given,
        shownLiteral(literals, shown, true, language),
        read,
        shown,
        sameLiterals(literals, shown),
      );
    }).filter(({ origin, candidates }) => origin || candidates),
    ...texts.map((expression) => {
      const own = shownOf(among.get(expression), shown);
      const literals = resolver.literals(
        resolver.evaluate(expression, module, renderPath),
      );
      const text = described(
        module.source,
        expression,
        shownLiteral(literals, own, resolver.partial, language),
        read,
        own,
        sameLiterals(literals, own),
      );
      return !text.origin && !text.candidates && isFromState(expression, module)
        ? { ...text, runtime: true as const }
        : text;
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
  return shown === ""
    ? found.filter(({ origin }) => origin)
    : toldApart(found, shown);
}

/** Whether the page's own state alone says what the element has in it. */
export function isElementFilledFromState(input: {
  path: string;
  key: string;
  read: ReadFile;
  modules?: ModuleCache;
}): boolean {
  const module = new Resolver(input.read, undefined, input.modules).load(
    input.path,
  );
  const [line, column] = input.key.split(":").map(Number);
  const element =
    module &&
    elementStartingAt(module, offsetAt(module.source, line!, column!));
  return Boolean(module && element && isFilledFromState(element, module));
}

/**
 * What the code draws as an element's own text, where the page is not asked:
 * the one text there is, or the one of the page's language. Null otherwise.
 */
export function writtenText(input: {
  path: string;
  element: Readonly<{ key: string; expressions?: readonly TextExpression[] }>;
  read: ReadFile;
  uses?: ComponentUses;
  renderPath?: RenderPath;
  modules?: ModuleCache;
  paths?: readonly string[];
  language?: string;
}): string | null {
  const { path, element, read, renderPath = [], language } = input;
  const resolver = new Resolver(read, input.uses, input.modules, input.paths);
  const module = path.endsWith(".astro") ? null : resolver.load(path);
  const [line, column] = element.key.split(":").map(Number);
  const own =
    module && elementStartingAt(module, offsetAt(module.source, line!, column!));
  const found = path.endsWith(".astro")
    ? (element.expressions ?? [])
        .filter(({ html, given }) => !html && !given)
        .map(({ references }) => () =>
          resolver.fromReferences(references, unparsed(path)),
        )
    : own
      ? textExpressions(own as unknown as { children: unknown }).map(
          (expression) => () =>
            resolver.evaluate(expression, module!, renderPath),
        )
      : [];
  for (const valuesOf of found) {
    const said = (resolver.literals(valuesOf()) ?? []).filter(
      ({ value }) => plain(value) !== "",
    );
    const only = said.length > 1 ? inLanguage(said, language) : said[0];
    if (only && !resolver.partial) return plain(only.value);
  }
  return null;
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
    const own = shownOf(expression.among, shown);
    const origin = shownLiteral(literals, own, resolver.partial, language);
    return expression.given && !isShownProp(origin, shown)
      ? []
      : [
          described(
            source,
            expression,
            origin,
            read,
            own,
            resolver.partial ? [] : sameLiterals(literals, own),
          ),
        ];
  });
  return shown === ""
    ? found.filter(({ origin }) => origin)
    : toldApart(found, shown);
}

/** Of two that each say all that is shown, one draws nothing. */
function toldApart(
  found: readonly ComputedText[],
  shown: string | null,
): ComputedText[] {
  const isWhole = ({ origin }: ComputedText) =>
    origin !== null &&
    !origin.run &&
    plain(shown ?? "") !== "" &&
    plain(origin.value) === plain(shown!);
  return found.filter(isWhole).length > 1
    ? found.map((text) => (isWhole(text) ? { ...text, origin: null } : text))
    : [...found];
}

/** `source` with the text a literal says replaced, in the way it is written. */
export function writeTextLiteral(
  source: string,
  literal: TextLiteral,
  value: string,
): string {
  const { run, ...whole } = literal;
  if (run && literal.kind === "markup") {
    const html = writeHtmlRun(run, value);
    return (
      source.slice(0, literal.start) +
      (html.trim() || '{""}') +
      source.slice(literal.end)
    );
  }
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
    literal.kind === "jsx" || literal.kind === "markup"
      ? // Nothing between the tags would give the component nothing.
        // Its line breaks are only spaces there, in quotes they are kept.
        (literal.kind === "jsx" && /[\r\n]/.test(value)
          ? `{${JSON.stringify(value)}}`
          : escapeAstroText(value)) || '{""}'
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
  if (literal.kind === "markup") return written === literal.value;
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
