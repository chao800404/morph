/**
 * What the component an element belongs to is given, as fields an author can
 * edit: its texts, links and pictures, the objects and lists they stand in,
 * and what only code says, with its line.
 *
 * The fields are those of one use of the component, found from what the
 * preview says drew the element (a component's source), or from the page's
 * own files (an `.astro` source). Where two uses are possible and the text
 * that was clicked names neither, no field is offered. Every value is
 * followed as `text-origin.ts` follows a text, so a field is writable only
 * where one literal of the Theme is proven to be its value.
 *
 * Content a Document gives is not here: its values are not literals of the
 * source, and its own fields write it.
 */
import type { AstroComponentUse } from "./text-origin";
import {
  componentPropOptions,
  type PropOptions,
} from "./infer-theme-content-fields";
import { isPlainSourceList } from "./source-list-edit";
import {
  isColorValue,
  isDateTimeValue,
  isDateValue,
} from "@/lib/storefront/theme-content-values";
import {
  givenValue,
  holdsMarkup,
  isFunction,
  keyOf,
  lineAt,
  literalOf,
  namesPicture,
  Resolver,
  splitEntry,
  tagOf,
  unparsed,
  type ComponentUses,
  type ComputedText,
  type Module,
  type ModuleCache,
  type Node,
  type PlacedLiteral,
  type RenderPath,
  type Value,
  type Values,
} from "./text-origin";

/** A list written in the source, and where each of its rows stands. */
export type SourceList = Readonly<{
  path: string;
  start: number;
  end: number;
  rows: readonly (readonly [start: number, end: number])[];
}>;

/** An import that names a picture of the Theme. */
export type SourcePicture = Readonly<{
  path: string;
  start: number;
  end: number;
  specifier: string;
}>;

/** A number, or `true`, as it is written. */
export type SourceLiteral = Readonly<{
  path: string;
  start: number;
  end: number;
  value: string;
}>;

export type ComponentField = Readonly<{
  /** `cards.0.title`: its place in what the component is given. */
  id: string;
  label: string;
  /** Where the value is, or where the code that says it is. */
  path: string;
  line: number;
}> &
  (
    | Readonly<{
        kind: "text" | "link" | "image" | "date" | "datetime";
        text: ComputedText;
      }>
    /** One of the values the component's type lists. */
    | Readonly<{
        kind: "select";
        text: ComputedText;
        options: readonly string[];
      }>
    | Readonly<{ kind: "number" | "boolean"; literal: SourceLiteral }>
    | Readonly<{ kind: "picture"; picture: SourcePicture }>
    | Readonly<{ kind: "group"; fields: readonly ComponentField[] }>
    | Readonly<{
        kind: "list";
        rows: readonly ComponentField[];
        /** Null where its rows cannot be moved. */
        list: SourceList | null;
      }>
    /** `value` when it is a literal an author does not write as content. */
    | Readonly<{ kind: "code"; value: string | null }>
  );

export type ComponentLevel = Readonly<{
  name: string;
  /** Where the component is used. */
  path: string;
  line: number;
  fields: readonly ComponentField[];
}>;

type ReadFile = (path: string) => string | undefined;

const MAX_LEVELS = 8;
const MAX_DEPTH = 4;
const MAX_ROWS = 60;
const MAX_HOPS = 12;

/** Not content: how it looks, what it does, and what React keeps. */
const NOT_CONTENT =
  /^(?:class|className|style|key|ref|slot|children|on[A-Z].*|data-.*|(?:client|set|is|define|transition|server):.*|.*[cC]lass(?:Name)?)$/;
/** How it looks, which the Style panel is for. */
const APPEARANCE =
  /^(?:.*[cC]olou?r|font(?:Size|Weight|Family|Style)|lineHeight|letterSpacing|textAlign|opacity)$/;
const isContentName = (name: string) =>
  !NOT_CONTENT.test(name) && !APPEARANCE.test(name);
/** Names something for the code; a new value would mean nothing to it. */
const TECHNICAL =
  /^(?:id|slug|type|name|variant|size|icon|color|theme|locale|lang|as|rel|target|loading|decoding|.*(?:Id|Icon|Variant|Size|Type|Key))$/;
/**
 * A date is told by its name and its value together: `2027-01-31`
 * alone may be a part number, and `date` alone "Next spring".
 */
const DATE_NAME =
  /(?:^|_)(?:date|datetime|day|deadline)$|[a-z](?:Date|DateTime|Day|Deadline|At)$/;
const LINK = /(?:^|[a-z_-])(?:href|url|link)$|^to$/i;
const ADDRESS = /^(?:https?:\/\/|\/(?!\/)|#|mailto:|tel:)\S*$/i;

/** Holds what is inside it, and shows nothing of its own. */
const SHOWS_NOTHING = /(?:Provider|Context|Boundary|Suspense)$/;

/** `primaryBtn` as a label: "Primary btn". */
export function fieldLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

class FieldReader {
  constructor(
    private readonly resolver: Resolver,
    private readonly read: ReadFile,
    /** What the clicked text was found under; its siblings are too. */
    private readonly branches: readonly string[],
    /** The use of the `.astro` component a prop is asked of. */
    private readonly useOf: (path: string) => UseAt | null = () => null,
  ) {}

  /** The one value that remains, or null. */
  private settle(values: Values, hops = 0): Value | null {
    if (!values || hops > MAX_HOPS) return null;
    let kept = values.filter(({ kind }) => kind !== "absent");
    if (kept.length > 1) kept = kept.filter((value) => this.onBranch(value));
    if (kept.length !== 1) return null;
    const value = kept[0]!;
    if (value.kind === "import") {
      if (value.name === "default" && namesPicture(value.specifier)) {
        return value;
      }
      const followed = this.resolver.follow(value);
      return this.settle(
        followed &&
          followed.map((inner) => ({
            ...inner,
            branches: [...(value.branches ?? []), ...(inner.branches ?? [])],
          })),
        hops + 1,
      );
    }
    if (value.kind === "prop") {
      const [name, ...steps] = value.steps;
      const at = this.useOf(value.module.path);
      if (!at || name === undefined || !Object.hasOwn(at.use.props, name)) {
        return null;
      }
      return at.use.spread
        ? null
        : this.settle(
            steps.reduce<Values>(
              (all, step) => this.resolver.step(all, step),
              this.resolver.fromReferences(
                at.use.props[name]!,
                unparsed(at.path),
              ),
            ),
            hops + 1,
          );
    }
    return value;
  }

  /** Whether a value is of the table entry the clicked text is of. */
  private onBranch({ branches = [] }: Value): boolean {
    return branches.every((branch) => {
      const table = branch.slice(0, branch.lastIndexOf("=") + 1);
      return this.branches.includes(branch)
        ? true
        : !this.branches.some((held) => held.startsWith(table)) &&
            this.branches.length === 0;
    });
  }

  field(
    id: string,
    name: string,
    values: Values,
    at: Readonly<{ path: string; start: number }>,
    depth = 0,
    options?: readonly string[],
  ): ComponentField {
    const base = { id, label: fieldLabel(name), ...this.place(at) };
    const value = this.settle(values);
    const code = (said: string | null = null): ComponentField => ({
      ...base,
      kind: "code",
      value: said,
    });
    if (!value) return code();
    if (value.kind === "import") {
      const { module, specifier, at: written, steps } = value;
      return written && steps.length === 0
        ? {
            ...base,
            ...this.place({ path: module.path, start: written[0] }),
            kind: "picture",
            picture: {
              path: module.path,
              start: written[0],
              end: written[1],
              specifier,
            },
          }
        : code();
    }
    const literal =
      value.kind === "literal"
        ? value.literal
        : value.kind === "node"
          ? literalOf(value.node, value.module)
          : null;
    if (literal) {
      const origin: PlacedLiteral = {
        start: literal.start,
        end: literal.end,
        value: literal.value,
        kind: literal.kind,
        path: (value as Extract<Value, { module: Module }>).module.path,
        ...(value.branches ? { branches: value.branches } : {}),
      };
      const place = this.place(origin);
      const written = literal.value.trim();
      const chosen = options?.includes(literal.value) ? options : undefined;
      const form = !DATE_NAME.test(name)
        ? null
        : isDateValue(written)
          ? ("date" as const)
          : isDateTimeValue(written)
            ? ("datetime" as const)
            : null;
      const text = {
        line: base.line,
        column: 1,
        expression: name,
        origin: { ...origin, line: place.line },
      };
      if (chosen) {
        return { ...base, ...place, kind: "select", text, options: chosen };
      }
      if (form) return { ...base, ...place, kind: form, text };
      if (TECHNICAL.test(name) || isColorValue(written)) {
        return { ...base, ...place, kind: "code", value: literal.value };
      }
      return {
        ...base,
        ...place,
        kind:
          namesPicture(literal.value) && !/\s/.test(literal.value.trim())
            ? "image"
            : LINK.test(name) || ADDRESS.test(literal.value.trim())
              ? "link"
              : "text",
        text,
      };
    }
    if (depth >= MAX_DEPTH) return code();
    if (value.kind === "given") {
      const { reference, module } = value;
      if (reference.from === "fields") {
        return this.group(
          base,
          Object.keys(reference.fields).map((key) => [
            key,
            () => this.resolver.step([value], key),
          ]),
          at,
          depth,
        );
      }
      // A list made of another is not written in one place.
      if (reference.from === "each") return code();
      const list = {
        path: module.path,
        start: reference.start,
        end: reference.end,
        rows: reference.spans,
      };
      return this.list(
        base,
        name,
        list,
        (index) => this.resolver.step([value], index),
        depth,
      );
    }
    if (value.kind !== "node") return code();
    const { node, module, above } = value;
    const negative =
      node.type === "UnaryExpression" &&
      node.operator === "-" &&
      node.argument.type === "NumericLiteral";
    if (negative || /^(?:Numeric|Boolean)Literal$/.test(node.type)) {
      const value = String(negative ? -node.argument.value : node.value);
      const written = (this.read(module.path) ?? "").slice(
        node.start,
        node.end,
      );
      // `1_000` and `0x10` are the author's way to write it.
      if (TECHNICAL.test(name) || written !== value) return code(value);
      return {
        ...base,
        ...this.place({ path: module.path, start: node.start }),
        kind: node.type === "BooleanLiteral" ? "boolean" : "number",
        literal: {
          path: module.path,
          start: node.start,
          end: node.end,
          value,
        },
      };
    }
    if (node.type === "ObjectExpression") {
      const properties = node.properties as Node[];
      if (
        properties.some(
          (property) =>
            property.type !== "ObjectProperty" || keyOf(property) === null,
        )
      ) {
        return code();
      }
      return this.group(
        base,
        properties
          .filter(({ value: held }) => !isFunction(held))
          .map((property) => [
            keyOf(property)!,
            () => this.resolver.step([value], keyOf(property)!),
          ]),
        { path: module.path, start: node.start },
        depth,
      );
    }
    if (node.type === "ArrayExpression") {
      const rows = node.elements as (Node | null)[];
      if (rows.some((row) => !row || row.type === "SpreadElement")) {
        return code();
      }
      return this.list(
        base,
        name,
        {
          path: module.path,
          start: node.start,
          end: node.end,
          rows: rows.map((row) => [row!.start, row!.end]),
        },
        (index) => this.resolver.evaluate(rows[index]!, module, above),
        depth,
      );
    }
    return code();
  }

  private place({ path, start }: Readonly<{ path: string; start: number }>) {
    return { path, line: lineAt(this.read(path) ?? "", start) };
  }

  private group(
    base: Pick<ComponentField, "id" | "label" | "path" | "line">,
    entries: readonly (readonly [string, () => Values])[],
    at: Readonly<{ path: string; start: number }>,
    depth: number,
  ): ComponentField {
    return {
      ...base,
      kind: "group",
      fields: entries
        .filter(([key]) => isContentName(key))
        .map(([key, values]) =>
          this.field(`${base.id}.${key}`, key, values(), at, depth + 1),
        ),
    };
  }

  private list(
    base: Pick<ComponentField, "id" | "label" | "path" | "line">,
    name: string,
    list: SourceList,
    row: (index: number) => Values,
    depth: number,
  ): ComponentField {
    return {
      ...base,
      ...this.place(list),
      kind: "list",
      list:
        list.rows.length <= MAX_ROWS &&
        isPlainSourceList(this.read(list.path) ?? "", list)
          ? list
          : null,
      rows: list.rows.slice(0, MAX_ROWS).map(([start], index) => ({
        ...this.field(
          `${base.id}.${index}`,
          name.replace(/s$/, ""),
          row(index),
          { path: list.path, start },
          depth + 1,
        ),
        label: String(index + 1),
      })),
    };
  }
}

/** What the types of the component a use names say its props may be. */
function optionsAt(
  resolver: Resolver,
  from: string,
  specifier: string,
  name: string,
): PropOptions {
  const written = resolver.componentSource(from, specifier, name);
  return written
    ? componentPropOptions(written.path, written.source, written.name)
    : {};
}

/** The same for a tag of a component's source. */
function optionsOfTag(
  resolver: Resolver,
  module: Module,
  tag: string,
): PropOptions {
  for (const statement of module.program.body as Node[]) {
    if (statement.type !== "ImportDeclaration") continue;
    const found = (statement.specifiers as Node[]).find(
      ({ local }) => local.name === tag,
    );
    if (!found) continue;
    if (found.type === "ImportNamespaceSpecifier") return {};
    return optionsAt(
      resolver,
      module.path,
      statement.source.value,
      found.type === "ImportDefaultSpecifier"
        ? "default"
        : (found.imported.name ?? found.imported.value),
    );
  }
  return componentPropOptions(module.path, module.source, tag);
}

type UseAt = Readonly<{ path: string; use: AstroComponentUse }>;

/** Whether `fields` have the very literal that was clicked. */
const holdsOrigin = (
  fields: readonly ComponentField[],
  origins: readonly PlacedLiteral[],
): boolean =>
  fields.some((field) =>
    field.kind === "group"
      ? holdsOrigin(field.fields, origins)
      : field.kind === "list"
        ? holdsOrigin(field.rows, origins)
        : "text" in field &&
          origins.some(
            (origin) =>
              origin.path === field.text.origin?.path &&
              origin.start === field.text.origin.start,
          ),
  );

/** Worth a panel: something of it can be written. */
const isEditable = (field: ComponentField): boolean =>
  field.kind === "group"
    ? field.fields.some(isEditable)
    : field.kind === "list"
      ? field.rows.some(isEditable) ||
        (field.list !== null && field.rows.length > 0)
      : field.kind !== "code";

const branchesOf = (origins: readonly PlacedLiteral[]): string[] => [
  ...new Set(origins.flatMap(({ branches }) => branches ?? [])),
];

/** The uses above an element of a component's source, inside out. */
export function componentLevels(input: {
  read: ReadFile;
  renderPath: RenderPath;
  /** Where the clicked element's own texts were found. */
  origins: readonly PlacedLiteral[];
  /** Shared by the calls for one state of the sources. */
  modules?: ModuleCache;
}): ComponentLevel[] {
  const { read, renderPath, origins } = input;
  const resolver = new Resolver(read, undefined, input.modules);
  const reader = new FieldReader(resolver, read, branchesOf(origins));
  const levels: ComponentLevel[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of renderPath.entries()) {
    if (levels.length >= MAX_LEVELS) break;
    const [location] = splitEntry(entry);
    // A package's component inside another is said to be where that one is.
    if (seen.has(location)) continue;
    seen.add(location);
    const at = resolver.elementAt(location);
    const opening = at?.element.openingElement as Node | undefined;
    if (!at || !opening || !/^[A-Z]|\./.test(tagOf(opening.name))) continue;
    if (SHOWS_NOTHING.test(tagOf(opening.name))) continue;
    const { module } = at;
    const attributes = opening.attributes as Node[];
    // A spread may give any prop another value.
    if (attributes.some(({ type }) => type !== "JSXAttribute")) continue;
    const above = renderPath.slice(index + 1);
    const options = optionsOfTag(resolver, module, tagOf(opening.name));
    const fields = attributes
      .filter(
        ({ name, value }) =>
          name.type === "JSXIdentifier" &&
          isContentName(name.name) &&
          value &&
          !holdsMarkup(value) &&
          !(
            value.type === "JSXExpressionContainer" &&
            isFunction(value.expression)
          ),
      )
      .map((attribute) =>
        reader.field(
          attribute.name.name,
          attribute.name.name,
          resolver.given(attribute, module, above),
          { path: module.path, start: givenValue(attribute).start },
          0,
          options[attribute.name.name],
        ),
      );
    if (!fields.some(isEditable)) continue;
    levels.push({
      name: tagOf(opening.name),
      path: module.path,
      line: lineAt(module.source, at.element.start),
      fields,
    });
  }
  return levels;
}

/** The same for an element of an `.astro` source. */
export function astroComponentLevels(input: {
  path: string;
  /** Where the element begins, for one that is itself a component's use. */
  start: number;
  read: ReadFile;
  /** The uses in the files of the page, the element's own among them. */
  uses: ComponentUses;
  origins: readonly PlacedLiteral[];
}): ComponentLevel[] {
  const { path, start, read, uses, origins } = input;
  const resolver = new Resolver(read, uses);
  const usesOf = (component: string): UseAt[] =>
    [...uses].flatMap(([file, own]) =>
      own
        .filter(
          (use) =>
            resolver.componentAt(file, use.specifier, use.name) === component,
        )
        .map((use) => ({ path: file, use })),
    );
  const chosen = new Map<string, UseAt>();
  const reader = new FieldReader(resolver, read, branchesOf(origins), (of) => {
    const held = chosen.get(of);
    if (held) return held;
    const all = usesOf(of);
    return all.length === 1 ? all[0]! : null;
  });
  const fieldsOf = ({ path: file, use }: UseAt): ComponentField[] => {
    if (use.spread) return [];
    const options = optionsAt(resolver, file, use.specifier, use.name);
    return Object.entries(use.props)
      .filter(([name]) => isContentName(name))
      .map(([name, given]) =>
        reader.field(
          name,
          name,
          resolver.fromReferences(given, unparsed(file)),
          { path: file, start: use.places[name] ?? use.start },
          0,
          options[name],
        ),
      );
  };

  const levels: ComponentLevel[] = [];
  const add = (at: UseAt, fields: readonly ComponentField[]) => {
    if (!fields.some(isEditable) || SHOWS_NOTHING.test(at.use.tag)) return;
    levels.push({
      name: at.use.tag,
      path: at.path,
      line: lineAt(read(at.path) ?? "", at.use.start),
      fields,
    });
  };
  const own = uses.get(path)?.find((use) => use.start === start);
  if (own) add({ path, use: own }, fieldsOf({ path, use: own }));

  const seen = new Set<string>();
  for (let file = path; levels.length < MAX_LEVELS && !seen.has(file);) {
    seen.add(file);
    const candidates = usesOf(file).map((at) => ({ at, fields: fieldsOf(at) }));
    const named =
      candidates.length === 1
        ? candidates
        : candidates.filter(({ fields }) => holdsOrigin(fields, origins));
    if (named.length !== 1) break;
    // One that may be given the same text by code could be the one clicked.
    const told = named[0]!.fields.filter((field) =>
      holdsOrigin([field], origins),
    );
    if (
      candidates.some(
        (other) =>
          other !== named[0] &&
          (other.at.use.spread ||
            other.fields.some(
              (field) =>
                field.kind === "code" &&
                field.value === null &&
                told.some(({ id }) => id === field.id),
            )),
      )
    ) {
      break;
    }
    const { at, fields } = named[0]!;
    chosen.set(file, at);
    add(at, fields);
    file = at.path;
  }
  return levels;
}

/** The field at `id`, wherever it is nested. */
export function findComponentField(
  fields: readonly ComponentField[],
  id: string,
): ComponentField | null {
  for (const field of fields) {
    if (field.id === id) return field;
    if (!id.startsWith(`${field.id}.`)) continue;
    const inner =
      field.kind === "group"
        ? field.fields
        : field.kind === "list"
          ? field.rows
          : [];
    const found = findComponentField(inner, id);
    if (found) return found;
  }
  return null;
}
