import { COLOCATED_CONTENT_FIELDS_EXPORT } from "./theme-content-fields-source";
import { parse } from "@babel/parser";
import { morphImageSpreadPicture } from "./sdk-image-import";
import {
  analyzeB1Route,
  componentPropElements,
  type B1Instance,
  type B1PropValue,
  type B1RouteAnalysis,
} from "./theme-content-provenance";
import {
  createThemeSourceAstReader,
} from "./theme-source-ast";
import { analyzeSourceDefaultFields } from "../editor/source-default-control";
import { inferBoundPropName } from "./theme-field-binding";
import {
  contentFieldsSidecarPath,
  readComponentContentFields,
} from "./theme-content-fields-declaration";
import {
  collectLoaderSlotBindingDetails,
  type LoaderSlotPage,
} from "./theme-content-binding";
import { MORPH_SOURCE_LOCATION_ATTRIBUTE } from "@/lib/storefront/compiler/theme-source-location-plugin";
import { COMPONENT_USE_REGISTRY } from "@/lib/storefront/editor/component-uses";
import {
  hideGuardImportAnchor,
  hideGuardInsertions,
  planHideGuards,
  type HideGuardPlan,
} from "./theme-hide-guard";
import type { ThemeContentFieldDefinition } from "@/lib/storefront/theme-content-capabilities";
import {
  resolveLocalModulePathFromFiles,
  resolveRowFields,
} from "@/lib/storefront/theme-content-capability-resolver";

/**
 * Writes the editor's identity attributes into a Theme before a real React
 * preview renders it.
 *
 * The interpreter derives these while it evaluates: it is running the `.map()`
 * itself, so it knows which row it is on and which field an expression reads.
 * Real React runs the loop instead, and by the time anything reaches the DOM
 * that knowledge is gone. Naming it at compile time is what lets the editor
 * keep pointing at content while the preview stops pretending to be React.
 *
 * The Theme author still writes none of this, which is the rule this exists to
 * keep: the attributes are derived from the same expressions the interpreter
 * reads, by the same analysis, and a build emits none of them.
 *
 * Attributes are spliced in at the end of the tag name rather than the file
 * being regenerated. Everything the author wrote is therefore untouched —
 * their formatting, their comments, their JSX — and the only difference is the
 * text that had to be added.
 */

const FIELD_ATTRIBUTE = "data-storefront-field";
const FIELD_PATH_ATTRIBUTE = "data-storefront-field-path";
const BINDING_STATE_ATTRIBUTE = "data-morph-binding-state";
const ITEM_ID_ATTRIBUTE = "data-storefront-item-id";
const PREVIEW_ROW_WRAPPER_ATTRIBUTE = "data-morph-preview-row-wrapper";
const SECTION_ID_ATTRIBUTE = "data-storefront-section-id";
const SOURCE_FILE_ATTRIBUTE = "data-morph-source-file";

/**
 * Says the editor must not take an element's hand-written field marker as its
 * field, and why: `conflict` when the element provably renders a different
 * field, `unproven` when what it renders cannot be traced to one.
 *
 * A marker is a hint the author may write, never one they must, and it never
 * decides where an edit is stored. The marker itself is left as written — it
 * is the author's source — and this is put beside it for the editor to read.
 */
export const FIELD_REFUSED_ATTRIBUTE = "data-morph-field-refused";

/**
 * Put on a loader slot's section wrapper while the page the route's loader
 * returned lists that slot in `_hidden`: the author hid the section, so what
 * renders inside is the component's defaults and none of it is the section's
 * content (content binding contract §6). Read from the loader's own data on
 * every render, so it is gone again as soon as the section is shown. It does
 * not change how the page looks; it only tells the editor to offer nothing
 * there (`PREVIEW_SECTION_HIDDEN_ATTRIBUTE` in `preview-dom.ts`).
 */
export const SECTION_HIDDEN_ATTRIBUTE = "data-morph-section-hidden";

export type FieldMarkerRefusal = "conflict" | "unproven";

/**
 * Utilities that space children by counting them, and so notice a wrapper.
 *
 * `display: contents` takes the wrapper out of layout but not out of the
 * tree, so a rule written as `> * + *` starts matching the wrapper instead of
 * the section inside it and the spacing disappears. Worth saying out loud
 * where sections are arranged, because the symptom — gaps gone, nothing else
 * different — gives no hint of the cause.
 */
const CHILD_COUNTING_UTILITIES = /\b(space-[xy]-|divide-[xy])/;

/** Attributes whose bound expression identifies the element's content. */
const CONTENT_BEARING_ATTRIBUTES = ["src", "href", "to"];

export type PreviewBindingFile = Readonly<{ path: string; content: string }>;

export type PreviewBindingsResult = Readonly<{
  files: ReadonlyArray<{ path: string; content: string }>;
  /** How many elements each file gained identity for, for verification. */
  annotated: Readonly<Record<string, number>>;
  /** Slot ids given a section wrapper, per file. */
  sections: Readonly<Record<string, readonly string[]>>;
  skipped: ReadonlyArray<{ path: string; reason: string }>;
  /** Things that still work but will surprise the author. */
  warnings: ReadonlyArray<{ path: string; message: string }>;
  /** Slot ids given Morph's hide guard, per file (`theme-hide-guard.ts`). */
  hideGuarded: Readonly<Record<string, readonly string[]>>;
}>;

/**
 * Text spliced into the source at one offset. A wrapper's two halves carry the
 * span they enclose, because several insertions can share an offset and only
 * the span says which order keeps the tags nested.
 */
type Insertion = {
  at: number;
  text: string;
  wrapper?: Readonly<{
    side: "open" | "close";
    kind: WrapperKind;
    start: number;
    end: number;
  }>;
};

type WrapperKind =
  | "hide"
  | "row"
  | "section"
  | "content"
  | "evaluation"
  | "use";

/**
 * Which wrapper goes outside when two enclose exactly the same element. A row
 * wrapper is outermost because it is the array child and carries the row's
 * key; a section sits inside the row it was rendered for. A content wrapper
 * never shares an element with either — both already wrap it — but has a
 * place here so the order never rests on which was recorded first.
 */
const WRAPPER_NESTING: Readonly<Record<WrapperKind, number>> = {
  // Morph's hide guard (`theme-hide-guard.ts`) decides whether anything at
  // all renders there, so it is outside every wrapper the element has.
  hide: -1,
  row: 0,
  section: 1,
  content: 2,
  evaluation: 3,
  // Says only where the element is used, so it is around nothing else.
  use: 4,
};

/**
 * Left-to-right order of the insertions that share an offset. Wrappers closing
 * there come first, innermost first, then anything else, then wrappers opening
 * there, outermost first. Sections written back to back share an offset: the
 * first one's `</div>` and the next one's opening tag. In the other order the
 * second section would render inside the first one's wrapper and the editor
 * would credit its fields to the wrong section. Of two wrappers around the
 * same element, `WRAPPER_NESTING` decides which is outside; they close in the
 * reverse of the order they open.
 */
function compareInsertions(
  a: Insertion & { order: number },
  b: Insertion & { order: number },
): number {
  if (a.at !== b.at) return a.at - b.at;
  const rank = (insertion: Insertion) =>
    insertion.wrapper?.side === "close"
      ? 0
      : insertion.wrapper?.side === "open"
        ? 2
        : 1;
  const byRank = rank(a) - rank(b);
  // Plain insertions never share an offset with each other in practice; the
  // recorded order only keeps the sort total.
  if (byRank !== 0 || !a.wrapper || !b.wrapper)
    return byRank || a.order - b.order;
  const outerFirst =
    b.wrapper.end - a.wrapper.end ||
    a.wrapper.start - b.wrapper.start ||
    WRAPPER_NESTING[a.wrapper.kind] - WRAPPER_NESTING[b.wrapper.kind];
  return a.wrapper.side === "open" ? outerFirst : -outerFirst;
}

/** One `.map()` callback's row and index variable names. */
type RowScope = Readonly<{ item: string | null; index: string | null }>;

const JSX_FILE = /\.(tsx|jsx)$/;
const SCRIPT_FILE = /\.(tsx|jsx|ts|js|mjs|cjs)$/;
/** How every JSX element or fragment ends: `</name>`, `</>` or `/>`. */
const JSX_TAG_END = /<\s*\/|\/\s*>/;

function isHostElement(name: any): boolean {
  // Lowercase names are DOM elements. A capitalised name is another component,
  // which annotates its own output where its own fields are in scope.
  return (
    name?.type === "JSXIdentifier" && /^[a-z][a-z0-9-]*$/.test(name.name ?? "")
  );
}

/** `<Fragment>` and `<React.Fragment>` draw nothing of their own. */
function isFragmentName(name: any): boolean {
  return (
    (name?.type === "JSXIdentifier" && name.name === "Fragment") ||
    (name?.type === "JSXMemberExpression" &&
      name.property?.name === "Fragment")
  );
}

/**
 * The function that notes where an element's component is used. The note is
 * kept beside the element's props, weakly, and the element is returned as it
 * is: the component sees no prop, wrapper or key it was not given.
 */
function componentUseNoter(name: string): string {
  return `
function ${name}(element, at) {
  const registry = Symbol.for(${JSON.stringify(COMPONENT_USE_REGISTRY)});
  const uses = (globalThis[registry] ??= new WeakMap());
  if (element?.props && typeof element.props === "object") {
    uses.set(element.props, [at, (uses.count = (uses.count ?? 0) + 1)]);
  }
  return element;
}
`;
}

/**
 * Platform components whose contract guarantees that arbitrary anchor
 * attributes reach their rendered DOM element.
 *
 * A capitalised JSX name is normally opaque: adding an editor attribute only
 * creates a prop that the component may ignore. `morph/link` is different by
 * design. Its public props extend anchor attributes and its implementation
 * spreads the remainder onto either the real `<a>` or the router's anchor.
 * Recognising the import rather than the local name keeps an unrelated
 * component called `ThemeLink` on the safe wrapper path.
 */
function attributeForwardingComponentNames(ast: any): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of ast?.program?.body ?? []) {
    if (
      statement?.type !== "ImportDeclaration" ||
      typeof statement.source?.value !== "string" ||
      !/(?:^|\/)morph\/link(?:\.[cm]?[jt]sx?)?$/.test(statement.source.value)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier?.type === "ImportDefaultSpecifier" &&
        specifier.local?.type === "Identifier"
      ) {
        names.add(specifier.local.name);
      }
    }
  }
  return names;
}

function isAttributeForwardingComponent(
  name: any,
  componentNames: ReadonlySet<string>,
): boolean {
  return name?.type === "JSXIdentifier" && componentNames.has(name.name ?? "");
}

/**
 * Every identifier already present in the author's module.
 *
 * A generated callback parameter is a real JavaScript binding. Reusing a name
 * the author already used would shadow their value inside the callback and
 * change the Theme merely by opening its preview. Counting only other generated
 * parameters is therefore insufficient; choose outside the whole module's
 * namespace instead.
 */
function identifierNames(ast: any): Set<string> {
  const names = new Set<string>();
  const seen = new WeakSet<object>();
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (node.type === "Identifier" && typeof node.name === "string") {
      names.add(node.name);
    }
    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "leadingComments" ||
        key === "trailingComments"
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const child of value) visit(child);
      } else {
        visit(value);
      }
    }
  };
  visit(ast);
  return names;
}

/**
 * Whether the author already wrote this attribute themselves.
 *
 * A hand-written marker exists precisely where the analysis cannot see — a
 * value routed through a local variable, say — so every injection checks
 * first. Overwriting one would undo the only thing making that element
 * editable.
 */
function hasAttribute(openingElement: any, attributeName: string): boolean {
  return (openingElement.attributes ?? []).some(
    (attribute: any) =>
      attribute?.type === "JSXAttribute" &&
      attribute.name?.type === "JSXIdentifier" &&
      attribute.name.name === attributeName,
  );
}

/**
 * The `key` an element carries, as written.
 *
 * A wrapper inserted around an element inside `.map()` becomes the array child
 * in its place, and the key stays behind on the element it wraps. React warns,
 * and then does the thing the warning is about: without a key these children
 * are matched by position, so reordering rows — which is most of what this
 * editor does to them — remounts every row below the move instead of moving
 * one. Copied onto the wrapper rather than moved, because the element is still
 * free to be an array child in the build, where no wrapper exists.
 */
function readKeyAttributeSource(node: any, source: string): string | null {
  for (const attribute of node?.openingElement?.attributes ?? []) {
    if (
      attribute?.type !== "JSXAttribute" ||
      attribute.name?.type !== "JSXIdentifier" ||
      attribute.name.name !== "key" ||
      typeof attribute.value?.start !== "number" ||
      typeof attribute.value?.end !== "number"
    ) {
      continue;
    }
    return ` key=${source.slice(attribute.value.start, attribute.value.end)}`;
  }
  return null;
}

/**
 * The field one element shows, read the way the interpreter reads it: a lone
 * expression child first, then the attributes that carry content.
 */
function fieldForElement(node: any, rowItem: string | null): string | null {
  const meaningful = (node.children ?? []).filter(
    (child: any) =>
      !(child?.type === "JSXText" && String(child.value ?? "").trim() === ""),
  );
  if (
    meaningful.length === 1 &&
    meaningful[0]?.type === "JSXExpressionContainer"
  ) {
    const fromChild = inferBoundPropName(meaningful[0].expression, rowItem);
    if (fromChild) return fromChild;
  }

  for (const attribute of node.openingElement?.attributes ?? []) {
    const picture = morphImageSpreadPicture(attribute);
    const fromPicture = picture && inferBoundPropName(picture, rowItem);
    if (fromPicture) return fromPicture;
    if (
      attribute?.type !== "JSXAttribute" ||
      attribute.name?.type !== "JSXIdentifier" ||
      !CONTENT_BEARING_ATTRIBUTES.includes(attribute.name.name) ||
      attribute.value?.type !== "JSXExpressionContainer"
    ) {
      continue;
    }
    const fromAttribute = inferBoundPropName(
      attribute.value.expression,
      rowItem,
    );
    if (fromAttribute) return fromAttribute;
  }
  return null;
}

/** A hand-written `data-storefront-field`, read as a string when it is one. */
function readAuthoredFieldMarker(openingElement: any): string | null {
  for (const attribute of openingElement?.attributes ?? []) {
    if (
      attribute?.type !== "JSXAttribute" ||
      attribute.name?.type !== "JSXIdentifier" ||
      attribute.name.name !== FIELD_ATTRIBUTE
    ) {
      continue;
    }
    const value = attribute.value;
    if (value?.type === "StringLiteral") return value.value;
    if (
      value?.type === "JSXExpressionContainer" &&
      value.expression?.type === "StringLiteral"
    ) {
      return value.expression.value;
    }
    // Computed: nothing here can say which field it names.
    return null;
  }
  return null;
}

/**
 * Whether a hand-written field marker can stand, and why not when it cannot.
 *
 * It stands when the element provably renders the field it names, or when the
 * element is a row of the array it names — a row renders many fields, and the
 * array is the one it belongs to. Anything else would let a name the author
 * typed send an edit to a field the element does not show.
 */
function authoredMarkerRefusal(args: {
  marker: string | null;
  rendered: string | null;
  /** Whether `rendered` is a field the component declares (true when it declares none in source). */
  renderedIsField: boolean;
  rowOfArray: string | undefined;
}): FieldMarkerRefusal | null {
  const { marker, rendered, renderedIsField, rowOfArray } = args;
  if (marker !== null && rowOfArray !== undefined && marker === rowOfArray) {
    return null;
  }
  if (marker !== null && rendered === marker) return null;
  // A conflict needs a field on the other side. A local the element renders
  // (`displayImage`, say) is not one: the source is merely untraceable.
  return marker !== null && rendered !== null && renderedIsField
    ? "conflict"
    : "unproven";
}

/**
 * The JSX element a `.map()` callback returns, which is the row itself.
 *
 * A row is what reordering moves, and it is addressed by a path ending at its
 * index — `items.2`, not `items.2.title`, which names a value inside it.
 */
function readRowElement(callback: any): any {
  const body = callback?.body;
  if (body?.type === "JSXElement") return body;
  if (body?.type !== "BlockStatement") return null;
  for (const statement of body.body ?? []) {
    if (
      statement.type === "ReturnStatement" &&
      statement.argument?.type === "JSXElement"
    ) {
      return statement.argument;
    }
  }
  return null;
}

/** `items.map((item, index) => …)` — the array path and the two binding names. */
function readMapCall(node: any): {
  arrayPath: string;
  rowElement: any;
  scope: RowScope;
  itemParamEnd: number | null;
  itemParamStart: number | null;
} | null {
  if (
    node.type !== "CallExpression" &&
    node.type !== "OptionalCallExpression"
  ) {
    return null;
  }
  const callee = node.callee;
  if (
    (callee?.type !== "MemberExpression" &&
      callee?.type !== "OptionalMemberExpression") ||
    callee.computed ||
    callee.property?.name !== "map"
  ) {
    return null;
  }

  // Only a readable receiver names a path. `getItems().map(...)` is a value
  // this cannot address, so its rows stay unannotated rather than mislabelled.
  const steps: string[] = [];
  let receiver: any = callee.object;
  while (
    receiver?.type === "MemberExpression" ||
    receiver?.type === "OptionalMemberExpression"
  ) {
    if (receiver.computed || receiver.property?.type !== "Identifier") {
      return null;
    }
    steps.unshift(receiver.property.name);
    receiver = receiver.object;
  }
  if (receiver?.type !== "Identifier") return null;
  steps.unshift(receiver.name);

  const callback = node.arguments?.[0];
  if (
    callback?.type !== "ArrowFunctionExpression" &&
    callback?.type !== "FunctionExpression"
  ) {
    return null;
  }
  const [itemParam, indexParam] = callback.params ?? [];
  return {
    arrayPath: steps.join("."),
    rowElement: readRowElement(callback),
    scope: {
      item: itemParam?.type === "Identifier" ? itemParam.name : null,
      index: indexParam?.type === "Identifier" ? indexParam.name : null,
    },
    // Where a second parameter could be written, for a callback that has none.
    // `map` passes the index whether or not the author asked for it, so the
    // compiler can take it without changing what the callback receives.
    itemParamEnd: typeof itemParam?.end === "number" ? itemParam.end : null,
    itemParamStart:
      typeof itemParam?.start === "number" ? itemParam.start : null,
  };
}

/**
 * Whether a callback's parameters are already in brackets.
 *
 * `item => …` is the same function as `(item) => …` until a second parameter
 * arrives, at which point the brackets stop being optional. Read from the
 * source, which the node does not record — and read forwards: the bracket
 * before the parameter belongs to `map(` either way, so looking back reports
 * every callback as parenthesised and produces `map(item, i => …)`.
 */
function hasParenthesizedParams(source: string, itemParamEnd: number) {
  for (let at = itemParamEnd; at < source.length; at += 1) {
    const character = source[at]!;
    if (/\s/.test(character)) continue;
    return character === ")";
  }
  return false;
}

/**
 * Reads the field names a module declares, so nothing is marked editable that
 * the component never offered.
 *
 * The interpreter can check the values a component actually received; a
 * compiler cannot, and guessing would put fields in the Inspector that write
 * nowhere. The declaration is the one statement of intent available before
 * anything runs, and it is already required to be a static literal. Read with
 * the sibling `<Name>.fields.ts` by the same rule the capability resolver uses,
 * so the canvas marks exactly the fields the Inspector offers.
 */
function declaredFields(
  file: {
    path: string;
    content: string;
    sidecar?: string | null;
  },
  /**
   * The row fields an `of: "./Card"` reference resolves to, read by the
   * capability resolver's own rule. Without it a row declared by reference
   * has no known shape, and nothing in it is marked.
   */
  rowFieldsOf?: (specifier: string) => ReadonlySet<string> | null,
  parsedAstFor?: (path: string, content: string) => any | null,
): {
  top: ReadonlySet<string>;
  rows: ReadonlyMap<string, ReadonlySet<string>>;
} | null {
  const parsed = readComponentContentFields({
    path: file.path,
    source: file.content,
    sidecar: file.sidecar,
    ...(parsedAstFor
      ? {
          parsedSourceAst: parsedAstFor(file.path, file.content),
          parsedSidecarAst:
            typeof file.sidecar === "string"
              ? parsedAstFor(
                  contentFieldsSidecarPath(file.path) ?? file.path,
                  file.sidecar,
                )
              : undefined,
        }
      : {}),
  });
  if (parsed.declaration !== "valid" || !parsed.fields) return null;

  const top = new Set(Object.keys(parsed.fields));
  const rows = new Map<string, ReadonlySet<string>>();
  for (const [key, definition] of Object.entries(parsed.fields)) {
    const nested = (definition as { fields?: Record<string, unknown> }).fields;
    if (nested && typeof nested === "object") {
      rows.set(key, new Set(Object.keys(nested)));
      continue;
    }
    // Inline `fields` win over `of`, as they do in the resolver.
    const reference = definition as { type?: unknown; of?: unknown };
    if (
      reference.type === "array" &&
      typeof reference.of === "string" &&
      rowFieldsOf
    ) {
      const resolved = rowFieldsOf(reference.of);
      if (resolved && resolved.size > 0) rows.set(key, resolved);
    }
  }
  return { top, rows };
}

/**
 * The prop a row's own component receives its row through.
 *
 * Real React has no way to tell a component it was rendered as one row of a
 * list: by the time `<Card {...item} />` runs, `title` is just a prop. The
 * interpreter carried the row in its environment; the preview carries it the
 * way React carries anything, as a prop the compiler adds on both sides — the
 * list passes it, and the component's own parameter takes it, so it never
 * reaches a `...rest` the component spreads onto the page. A build adds
 * neither.
 */
const ROW_PROP = "__morphRow";

/** What a row's component is told about the row it renders. */
type RowThread = Readonly<{
  /** The component module the row renders, and the export it uses. */
  componentPath: string;
  exportName: string;
  /**
   * The component's prop names whose value is, provably, the row's field of
   * the given name. Anything not listed is not this row's content.
   */
  fields: Readonly<Record<string, string>>;
}>;

/** `item.title`, exactly: the one form whose value is the stored field. */
function readDirectRowField(expression: any, item: string): string | null {
  let current = expression;
  while (
    current?.type === "TSAsExpression" ||
    current?.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  if (
    (current?.type !== "MemberExpression" &&
      current?.type !== "OptionalMemberExpression") ||
    current.computed ||
    current.object?.type !== "Identifier" ||
    current.object.name !== item ||
    current.property?.type !== "Identifier"
  ) {
    return null;
  }
  return current.property.name;
}

/** Which module and export a JSX name was imported as, when it was. */
function readImportBinding(
  ast: any,
  localName: string,
): { specifier: string; exportName: string } | null {
  for (const statement of ast?.program?.body ?? []) {
    if (
      statement?.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      typeof statement.source?.value !== "string"
    ) {
      continue;
    }
    for (const specifier of statement.specifiers ?? []) {
      if (specifier?.local?.name !== localName) continue;
      if (specifier.type === "ImportDefaultSpecifier") {
        return { specifier: statement.source.value, exportName: "default" };
      }
      if (specifier.type === "ImportSpecifier") {
        const imported = specifier.imported;
        const exportName =
          imported?.type === "Identifier" ? imported.name : imported?.value;
        return typeof exportName === "string"
          ? { specifier: statement.source.value, exportName }
          : null;
      }
      return null;
    }
  }
  return null;
}

function isFunctionNode(node: any): boolean {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression"
  );
}

function declaredFunction(declaration: any, name: string): any {
  if (
    declaration?.type === "FunctionDeclaration" &&
    declaration.id?.name === name
  ) {
    return declaration;
  }
  if (declaration?.type === "VariableDeclaration") {
    for (const declarator of declaration.declarations ?? []) {
      if (
        declarator.id?.type === "Identifier" &&
        declarator.id.name === name &&
        (declarator.init?.type === "ArrowFunctionExpression" ||
          declarator.init?.type === "FunctionExpression")
      ) {
        return declarator.init;
      }
    }
  }
  return null;
}

/** A plain function a module declares at its top level under `name`. */
function findModuleFunction(ast: any, name: string): any {
  for (const statement of ast?.program?.body ?? []) {
    const found =
      declaredFunction(statement, name) ??
      (statement?.type === "ExportNamedDeclaration"
        ? declaredFunction(statement.declaration, name)
        : null);
    if (found) return found;
  }
  return null;
}

/**
 * The function an export names, when it is a plain function component.
 *
 * `memo(...)`, `forwardRef(...)` and anything computed are not followed yet
 * (docs/row-component-binding-support.md): they are ordinary React, and the
 * function inside is what a later pass should unwrap to. Until then the row's
 * fields there are reported as not yet supported, never guessed.
 */
function findExportedFunction(ast: any, exportName: string): any {
  const body: any[] = ast?.program?.body ?? [];
  const localFunction = (name: string): any => findModuleFunction(ast, name);

  for (const statement of body) {
    if (
      exportName === "default" &&
      statement?.type === "ExportDefaultDeclaration"
    ) {
      const declaration = statement.declaration;
      if (isFunctionNode(declaration)) return declaration;
      if (declaration?.type === "Identifier") {
        return localFunction(declaration.name);
      }
      return null;
    }
    if (statement?.type !== "ExportNamedDeclaration" || statement.source) {
      continue;
    }
    const declared = declaredFunction(statement.declaration, exportName);
    if (declared) return declared;
    for (const specifier of statement.specifiers ?? []) {
      const exported = specifier?.exported;
      const name =
        exported?.type === "Identifier" ? exported.name : exported?.value;
      if (name === exportName && specifier.local?.type === "Identifier") {
        return localFunction(specifier.local.name);
      }
    }
  }
  return null;
}

/**
 * The destructured props a component can take its row through.
 *
 * Only an object pattern: adding the row there keeps it out of any `...rest`
 * the component passes on. A component that takes `props` whole is ordinary
 * React this does not support yet: added there, the row could reach a DOM
 * element through `{...props}`. Its fields inside a list are reported as not
 * yet supported rather than guessed (docs/row-component-binding-support.md).
 */
function threadablePropsPattern(fn: any): any {
  const first = fn?.params?.[0];
  const pattern = first?.type === "AssignmentPattern" ? first.left : first;
  if (pattern?.type !== "ObjectPattern") return null;
  const taken = (pattern.properties ?? []).some(
    (property: any) =>
      property?.type === "ObjectProperty" &&
      ((property.key?.type === "Identifier" &&
        property.key.name === ROW_PROP) ||
        (property.key?.type === "StringLiteral" &&
          property.key.value === ROW_PROP)),
  );
  return taken ? null : pattern;
}

/**
 * The elements a component returns directly: the ones that are the row, as
 * the starter's own `<li data-storefront-field-path="items.0">` is.
 */
function componentRootStarts(fn: any): ReadonlySet<number> {
  const roots = new Set<number>();
  const add = (expression: any) => {
    if (expression?.type === "JSXElement" && expression.start != null) {
      roots.add(expression.start);
    } else if (expression?.type === "JSXFragment") {
      for (const child of expression.children ?? []) {
        if (child?.type === "JSXElement" && child.start != null) {
          roots.add(child.start);
        }
      }
    }
  };
  if (fn?.body?.type === "BlockStatement") {
    for (const statement of fn.body.body ?? []) {
      if (statement?.type === "ReturnStatement") add(statement.argument);
    }
  } else {
    add(fn?.body);
  }
  return roots;
}

/**
 * Which of a row component's props carry which of the row's fields.
 *
 * Proved from the call site alone: `{...item}` hands over every row field
 * under its own name, `heading={item.title}` hands over one under another.
 * Anything else that sets a prop — a literal, another expression, a spread of
 * something else — makes that prop not the row's, because the value on the
 * page would then not be the value an edit writes.
 */
function readRowFieldsByProp(
  row: any,
  item: string | null,
  rowFields: ReadonlySet<string>,
): Record<string, string> | null {
  const fields: Record<string, string> = {};
  const notTheRow = new Set<string>();
  let foreignSpread = false;
  for (const attribute of row.openingElement?.attributes ?? []) {
    if (attribute?.type === "JSXSpreadAttribute") {
      if (
        item &&
        attribute.argument?.type === "Identifier" &&
        attribute.argument.name === item
      ) {
        for (const field of rowFields) {
          if (!notTheRow.has(field)) fields[field] = field;
        }
      } else {
        foreignSpread = true;
      }
      continue;
    }
    if (
      attribute?.type !== "JSXAttribute" ||
      attribute.name?.type !== "JSXIdentifier"
    ) {
      continue;
    }
    const name = attribute.name.name;
    if (name === "key") continue;
    // The author's own prop of that name; theirs, so nothing is threaded.
    if (name === ROW_PROP) return null;
    const field =
      item && attribute.value?.type === "JSXExpressionContainer"
        ? readDirectRowField(attribute.value.expression, item)
        : null;
    if (field && rowFields.has(field)) {
      fields[name] = field;
      notTheRow.delete(name);
    } else {
      delete fields[name];
      notTheRow.add(name);
    }
  }
  // A spread of anything else may set any prop, and which ones is only known
  // when it runs.
  return foreignSpread ? {} : fields;
}

/**
 * The attributes a row component's field element carries.
 *
 * Rendered as a row, the element names the row's field and its full path —
 * or, for a prop the call site did not prove is the row's, an empty field:
 * present, so a click selects this element rather than the row around it,
 * and naming nothing, so there is no content to edit on it. Rendered anywhere
 * else, it is the component's own field, as before.
 */
function threadedFieldAttributes(
  local: string,
  field: string,
  withPath: boolean,
  codeDefault = false,
): string {
  const key = JSON.stringify(field);
  const fieldFallback = codeDefault ? key : '""';
  const state = codeDefault
    ? `${local}?.bindingStates?.[${key}] ?? (${local} && ${local}.fields?.[${key}] === undefined ? "code-default" : undefined)`
    : `${local}?.bindingStates?.[${key}] ?? undefined`;
  return (
    ` ${FIELD_ATTRIBUTE}={${local} ? (${local}.fields[${key}] ?? ${fieldFallback}) : ${key}}` +
    ` ${BINDING_STATE_ATTRIBUTE}={${state}}` +
    (withPath
      ? ` ${FIELD_PATH_ATTRIBUTE}={${local}?.fields[${key}] && ${local}.path ? \`\${${local}.path}.\${${local}.fields[${key}]}\` : undefined}`
      : "")
  );
}


/**
 * The content slot a component is rendered for, read at the call site.
 *
 * A component cannot say which section it is — the same one can be placed
 * twice on a page — so the only place the answer exists is where its content
 * is handed to it: `<Hero {...content("starter-hero")} />`, or a slot of the
 * page the route's loader is proven to read (`collectLoaderSlotBindings`).
 */
function readSectionSlotId(
  openingElement: any,
  b1Instances?: ReadonlyMap<number, B1Instance>,
): string | null {
  const b1Instance = b1Instances?.get(openingElement?.start);
  // Section identity and field provenance must come from the same scoped
  // analysis. The former name-based readers could identify a slot while the
  // B1 analyzer rejected its actual source, creating a wrapper that implied a
  // stronger binding than the field claims supported.
  return b1Instance?.section ?? null;
}

/** Whether a hand-written field marker sits anywhere in `node`. */
function hasAuthoredFieldMarker(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasAuthoredFieldMarker);
  if (
    node.type === "JSXAttribute" &&
    node.name?.type === "JSXIdentifier" &&
    (node.name.name === FIELD_ATTRIBUTE ||
      node.name.name === FIELD_PATH_ATTRIBUTE)
  ) {
    return true;
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "loc" &&
      key !== "leadingComments" &&
      hasAuthoredFieldMarker(value),
  );
}

function escapeAttribute(value: string): string {
  return value.replace(/"/g, "&quot;");
}

/**
 * Maps over a declared array field that the compiler cannot address by row.
 *
 * Without an index there is nothing to build `items.0.title` from, so every row
 * is emitted at the same source position with no field path and the editor
 * drops all of them rather than write one row's edit into another — invisible
 * while the field holds a single item, and arriving when a second is added.
 *
 * The compiler writes the parameter in itself wherever it can, which is any
 * callback that takes a row: `map` passes the index whether or not the author
 * asked for it, so taking it changes nothing about what the callback receives.
 * What remains is `map(() => …)`, which has no row to address and nowhere to
 * put a parameter — and that cannot be a type error either, since TypeScript
 * accepts a callback with fewer parameters than the signature offers, as it
 * must for `arr.map(x => x * 2)` to compile.
 *
 * Reported from here because this is the code that does the dropping: a rule
 * stated anywhere else would be a second opinion about what the compiler does.
 */
export function findUnindexedContentArrayMaps(file: {
  path: string;
  content: string;
  /** The sibling `<Name>.fields.ts`, when there is one. */
  sidecar?: string | null;
}): Array<{ arrayPath: string; line: number; column: number }> {
  if (!JSX_FILE.test(file.path)) return [];
  const declared = declaredFields(file);
  if (!declared || declared.rows.size === 0) return [];

  let ast: any;
  try {
    ast = parse(file.content, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
    });
  } catch {
    // The author's own syntax error, which their editor is already showing.
    return [];
  }

  const found: Array<{ arrayPath: string; line: number; column: number }> = [];
  const seen = new Set<string>();
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const mapCall = readMapCall(node);
    if (
      mapCall &&
      !mapCall.scope.index &&
      // Only what the compiler cannot supply itself. It writes the parameter in
      // for a callback that takes a row, which is nearly all of them; a
      // callback that takes nothing has no row to address and no place to put
      // one, and that is what is left to say out loud.
      mapCall.itemParamEnd === null &&
      mapCall.rowElement &&
      declared.rows.has(mapCall.arrayPath) &&
      !seen.has(mapCall.arrayPath)
    ) {
      const at = node.callee?.property?.loc?.start ?? node.loc?.start;
      if (at) {
        seen.add(mapCall.arrayPath);
        found.push({
          arrayPath: mapCall.arrayPath,
          line: at.line,
          column: at.column + 1,
        });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "leadingComments") continue;
      visit(value);
    }
  };
  visit(ast.program);
  return found;
}

/**
 * Repeated fields whose rows React matches by position.
 *
 * `key={index}` names a row by where it sits, so reordering or deleting carries
 * one row's DOM node — its caret, its scroll position, anything uncontrolled in
 * that subtree — into another, and the author sees what they typed attached to
 * the wrong row. A row's `id` is the identity to key by, and every row created
 * through the editor carries one.
 *
 * Only the bare `key={index}` is reported. `item.id ?? index` is left alone
 * deliberately, and stays left alone now the starter has dropped it: a declared
 * repeated field is normalized before the editor ever renders it, so its rows
 * always have an id and the fallback never fires. Reporting it would be a
 * warning with no defect behind it — redundant code, not broken code.
 *
 * Reported for the author's own components, which a template upgrade must not
 * rewrite: the starter's own files are corrected by replacing them.
 */
export function findIndexKeyedContentArrayMaps(file: {
  path: string;
  content: string;
  /** The sibling `<Name>.fields.ts`, when there is one. */
  sidecar?: string | null;
}): Array<{ arrayPath: string; line: number; column: number }> {
  if (!JSX_FILE.test(file.path)) return [];
  const declared = declaredFields(file);
  if (!declared || declared.rows.size === 0) return [];

  let ast: any;
  try {
    ast = parse(file.content, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
    });
  } catch {
    return [];
  }

  const found: Array<{ arrayPath: string; line: number; column: number }> = [];
  const seen = new Set<string>();
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const mapCall = readMapCall(node);
    if (
      mapCall &&
      mapCall.scope.index &&
      mapCall.rowElement &&
      declared.rows.has(mapCall.arrayPath) &&
      !seen.has(mapCall.arrayPath)
    ) {
      for (const attribute of mapCall.rowElement.openingElement?.attributes ??
        []) {
        if (
          attribute?.type !== "JSXAttribute" ||
          attribute.name?.type !== "JSXIdentifier" ||
          attribute.name.name !== "key" ||
          attribute.value?.type !== "JSXExpressionContainer" ||
          attribute.value.expression?.type !== "Identifier" ||
          attribute.value.expression.name !== mapCall.scope.index
        ) {
          continue;
        }
        const at = attribute.loc?.start;
        if (!at) continue;
        seen.add(mapCall.arrayPath);
        found.push({
          arrayPath: mapCall.arrayPath,
          line: at.line,
          column: at.column + 1,
        });
        break;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "leadingComments") continue;
      visit(value);
    }
  };
  visit(ast.program);
  return found;
}

export function injectPreviewBindings(
  files: readonly PreviewBindingFile[],
  options: Readonly<{
    /** Off only to show, in a test, what a page does without the guard. */
    hideGuards?: boolean;
    /**
     * When provided, only these paths are rewritten and emitted; unrelated
     * sibling modules without `contentFields`, a sidecar, or route/content
     * imports are not parsed. Omitting it preserves full-workspace analysis.
     */
    targetPaths?: ReadonlySet<string>;
  }> = {},
): PreviewBindingsResult {
  const annotated: Record<string, number> = {};
  const hideGuarded: Record<string, readonly string[]> = {};
  const sections: Record<string, readonly string[]> = {};
  const skipped: Array<{ path: string; reason: string }> = [];
  const warnings: Array<{ path: string; message: string }> = [];
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const contentByPath = new Map(files.map((file) => [file.path, file.content]));
  const filePaths = new Set(contentByPath.keys());
  const targetPaths = options.targetPaths;
  const sourceAstReader = createThemeSourceAstReader(files);
  const parsedAstFor = sourceAstReader.ast;
  // The call sites Morph can hide, from the same snapshot every other pass
  // here reads. Their guards are spliced in with everything else, at the
  // authored offsets, so no `data-morph-loc` below moves.
  const hidePlan: HideGuardPlan =
    options.hideGuards === false
      ? new Map()
      : planHideGuards(files, { reader: sourceAstReader });
  /**
   * Per component, every declared field proven at once. The proof shares the
   * injector's bounded AST reader, so it does not parse the workspace again
   * per field; a file over the limit parses to null and stays unproven.
   */
  const sourceDefaultVerdicts = new Map<
    string,
    Record<string, { status: string }>
  >();
  const sourceDefaultsFor = (path: string, fieldKeys: readonly string[]) => {
    const cached = sourceDefaultVerdicts.get(path);
    if (cached) return cached;
    const verdicts = analyzeSourceDefaultFields({
      files,
      componentSourcePath: path,
      fieldKeys,
      parseForPath: (filePath, content) => sourceAstReader.ast(filePath, content),
    });
    sourceDefaultVerdicts.set(path, verdicts);
    return verdicts;
  };
  const sidecarOf = (path: string) => {
    const sidecarPath = contentFieldsSidecarPath(path);
    return sidecarPath ? contentByPath.get(sidecarPath) : undefined;
  };
  // A module's own valid declaration, which is all a row reference resolves
  // against — the same input the capability resolver's expansion reads.
  const ownFieldsCache = new Map<
    string,
    Record<string, ThemeContentFieldDefinition> | null
  >();
  const ownFields = (path: string) => {
    if (!ownFieldsCache.has(path)) {
      const content = contentByPath.get(path);
      const parsed =
        content === undefined
          ? null
          : readComponentContentFields({
              path,
              source: content,
              sidecar: sidecarOf(path),
              parsedSourceAst: parsedAstFor(path, content),
              parsedSidecarAst:
                typeof sidecarOf(path) === "string"
                  ? parsedAstFor(
                      contentFieldsSidecarPath(path) ?? path,
                      sidecarOf(path)!,
                    )
                  : undefined,
            });
      ownFieldsCache.set(
        path,
        parsed?.declaration === "valid" ? (parsed.fields ?? {}) : null,
      );
    }
    return ownFieldsCache.get(path);
  };
  const declaredFor = (file: PreviewBindingFile) =>
    declaredFields(
      { ...file, sidecar: sidecarOf(file.path) },
      (specifier) => {
        const fields = resolveRowFields(file.path, specifier, ownFields);
        return fields ? new Set(Object.keys(fields)) : null;
      },
      parsedAstFor,
    );

  // What the passes below look for: JSX, and components that declare fields.
  // A plain logic module has neither, and parsing each one made a save's cost
  // grow with code no pass here would touch.
  const concernsPasses = (file: PreviewBindingFile) =>
    JSX_FILE.test(file.path) ||
    JSX_TAG_END.test(file.content) ||
    file.content.includes(COLOCATED_CONTENT_FIELDS_EXPORT) ||
    sidecarOf(file.path) !== undefined;
  const asts = new Map<string, any>();
  const parsedAttempted = new Set<string>();
  const hasDeclaredFieldsCandidate = (file: PreviewBindingFile) =>
    file.content.includes(COLOCATED_CONTENT_FIELDS_EXPORT) ||
    sidecarOf(file.path) !== undefined;
  const hasRouteCandidateText = (file: PreviewBindingFile) =>
    file.content.includes("@tanstack/react-router") ||
    file.content.includes("morph/content");
  const astFor = (path: string): any => {
    if (asts.has(path)) return asts.get(path);
    if (parsedAttempted.has(path)) return undefined;
    parsedAttempted.add(path);
    const file = fileByPath.get(path);
    if (!file || !SCRIPT_FILE.test(file.path) || !concernsPasses(file)) {
      return undefined;
    }
    const parsed = sourceAstReader.read(file.path, file.content);
    if (parsed.ok) {
      asts.set(file.path, parsed.ast);
      return parsed.ast;
    }
    if (
      parsed.reason === "too-large" &&
      JSX_FILE.test(file.path) &&
      (!targetPaths || targetPaths.has(file.path))
    ) {
      skipped.push({ path: file.path, reason: parsed.message });
    }
    return undefined;
  };

  // Rows rendered by a component of their own, found before any file is
  // written: the list passes the row and the component takes it, and those
  // are two files that have to agree.
  const rowThreads = new Map<string, RowThread>();
  const threadedExports = new Map<string, Set<string>>();
  for (const file of files) {
    if (!hasDeclaredFieldsCandidate(file)) continue;
    const ast = astFor(file.path);
    if (!ast) continue;
    const declared = declaredFor(file);
    if (!declared || declared.rows.size === 0) continue;
    const visitForRows = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visitForRows(child);
        return;
      }
      const mapCall = readMapCall(node);
      const row = mapCall?.rowElement;
      const rowFields = mapCall ? declared.rows.get(mapCall.arrayPath) : null;
      const name = row?.openingElement?.name;
      if (
        mapCall &&
        rowFields &&
        row.start != null &&
        name?.type === "JSXIdentifier" &&
        /^[A-Z]/.test(name.name ?? "")
      ) {
        const binding = readImportBinding(ast, name.name);
        const componentPath =
          binding && binding.specifier.startsWith(".")
            ? resolveLocalModulePathFromFiles(
                file.path,
                binding.specifier,
                filePaths,
              )
            : null;
        const fields = readRowFieldsByProp(row, mapCall.scope.item, rowFields);
        if (
          binding &&
          componentPath &&
          componentPath !== file.path &&
          JSX_FILE.test(componentPath) &&
          fields &&
          threadablePropsPattern(
            findExportedFunction(astFor(componentPath), binding.exportName),
          )
        ) {
          rowThreads.set(`${file.path}:${row.start}`, {
            componentPath,
            exportName: binding.exportName,
            fields,
          });
          const exports = threadedExports.get(componentPath) ?? new Set();
          exports.add(binding.exportName);
          threadedExports.set(componentPath, exports);
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "leadingComments") continue;
        visitForRows(value);
      }
    };
    visitForRows(ast.program);
  }

  // How each module's sections are found, read once for both passes.
  const sectionReaders = new Map<
    string,
    {
      loaderSlotDetails: ReturnType<typeof collectLoaderSlotBindingDetails>;
      b1Analysis: B1RouteAnalysis | null;
      b1Instances: ReadonlyMap<number, B1Instance>;
    }
  >();
  const isRouteAnalysisCandidate = (ast: any) =>
    (ast.program.body ?? []).some(
      (statement: any) =>
        statement?.type === "ImportDeclaration" &&
        (statement.source?.value === "@tanstack/react-router" ||
          /(?:^|\/)morph\/content(?:\.[cm]?[jt]sx?)?$/.test(
            statement.source?.value ?? "",
          )),
    );
  const sectionReaderFor = (path: string, ast: any) => {
    let reader = sectionReaders.get(path);
    if (!reader) {
      const loaderSlotDetails = collectLoaderSlotBindingDetails(ast, {
        path,
        files,
        parsedAstFor,
      });
      const b1Analysis =
        isRouteAnalysisCandidate(ast)
        ? analyzeB1Route(
            files,
            path,
            undefined,
            undefined,
            sourceAstReader.read,
          )
        : null;
      reader = {
        loaderSlotDetails,
        b1Analysis,
        b1Instances: new Map(
          (b1Analysis?.instances ?? []).map((instance) => [
            instance.start,
            instance,
          ]),
        ),
      };
      sectionReaders.set(path, reader);
    }
    return reader;
  };

  // A route instance passes its proven prop -> stored-field mapping through
  // the existing private row context. This carries display identity only;
  // the server independently re-derives the same provenance before a write.
  const b1SectionInstances = new Map<string, B1Instance>();
  const b1ComponentPropElements = new Map<string, ReadonlyMap<number, string>>();
  for (const file of files) {
    if (!hasRouteCandidateText(file)) continue;
    const routeAst = astFor(file.path);
    if (!routeAst) continue;
    const analysis = sectionReaderFor(file.path, routeAst).b1Analysis;
    for (const instance of analysis?.instances ?? []) {
      if (
        !instance.hasDeclaredCallsiteProps ||
        instance.section === null ||
        !instance.componentPath ||
        !instance.componentExport
      ) {
        continue;
      }
      const needsThread = instance.declaredFields.some(
        (field) => instance.props[field]?.kind !== "unset",
      );
      if (!needsThread) continue;
      const componentFile = files.find(
        (candidate) => candidate.path === instance.componentPath,
      );
      const componentAst = astFor(instance.componentPath);
      if (!componentFile || !componentAst) continue;

      const routeNode = (() => {
        let found: any = null;
        const visit = (node: any) => {
          if (!node || typeof node !== "object" || found) return;
          if (Array.isArray(node)) return node.forEach(visit);
          if (node.type === "JSXElement" && node.start === instance.start) {
            found = node;
            return;
          }
          for (const [key, value] of Object.entries(node)) {
            if (key !== "loc") visit(value);
          }
        };
        visit(routeAst.program);
        return found;
      })();
      if (!routeNode || hasAttribute(routeNode.openingElement, ROW_PROP)) {
        continue;
      }

      const componentBinding = componentPropElements(
        componentFile.content,
        instance.componentExport,
        undefined,
        componentAst,
      );
      if (
        !componentBinding.threadable ||
        !threadablePropsPattern(componentBinding.fn)
      ) {
        continue;
      }
      const elements = new Map(
        componentBinding.elements.map((element) => [element.start, element.prop]),
      );
      if (elements.size === 0) continue;

      b1SectionInstances.set(`${file.path}:${instance.start}`, instance);
      b1ComponentPropElements.set(
        `${instance.componentPath}:${componentBinding.fn!.start}`,
        elements,
      );
      const exports = threadedExports.get(instance.componentPath) ?? new Set();
      exports.add(instance.componentExport);
      threadedExports.set(instance.componentPath, exports);
    }
  }

  // Components rendered inside a section by another component.
  //
  // A component names its own props: Heading's `<h2>{title}</h2>` claims
  // `title`. Rendered as the section (`<Hero {...hero} />`), a prop is the
  // section's field of that name, which is what a sole spread hands over.
  // Rendered by Hero, it is whatever Hero passed — `<Heading title={subtitle} />`
  // — and inside Hero's section wrapper the claim would read as `hero.title`
  // while the page shows the subtitle. Nothing yet proves which of Hero's
  // fields a nested prop holds, so each such call site hands the component the
  // thread an unproven row prop gets (`threadedFieldAttributes`): its elements
  // stay selectable and name nothing to edit. Rendered anywhere else, with no
  // thread, the component keeps its own fields as before.
  //
  // A component that cannot take the thread (its props are not destructured)
  // names nothing anywhere once it is found inside a section. One that cannot
  // be found at all (`memo()`, a package or an aliased import) is not reached.
  const nestedCallSites = new Set<string>();
  const nestedThreadFunctions = new Map<string, any[]>();
  const unthreadableFunctions = new Map<string, any[]>();
  const scannedSubtrees = new Set<string>();
  // Section call sites whose component cannot safely receive the provenance
  // thread are not wrapped as editable sections.
  const unprovenSectionCallSites = new Set<string>();
  // For a row component also used as a section, preserve the per-prop mapping
  // when the row thread takes precedence over the section thread.
  const sectionThreadFields = new Map<string, Record<string, string>>();
  const addFunction = (into: Map<string, any[]>, path: string, fn: any) => {
    const list = into.get(path) ?? [];
    if (!list.includes(fn)) list.push(fn);
    into.set(path, list);
  };
  const resolveComponent = (
    path: string,
    ast: any,
    name: any,
  ): { path: string; fn: any } | null => {
    if (name?.type !== "JSXIdentifier" || !/^[A-Z]/.test(name.name ?? "")) {
      return null;
    }
    const binding = readImportBinding(ast, name.name);
    if (!binding) {
      const fn = findModuleFunction(ast, name.name);
      return fn ? { path, fn } : null;
    }
    const componentPath = binding.specifier.startsWith(".")
      ? resolveLocalModulePathFromFiles(path, binding.specifier, filePaths)
      : null;
    if (!componentPath || !JSX_FILE.test(componentPath)) return null;
    const fn = findExportedFunction(
      astFor(componentPath),
      binding.exportName,
    );
    return fn ? { path: componentPath, fn } : null;
  };
  /** Every component call in `root`, which renders inside some section. */
  const scanSectionSubtree = (path: string, root: any) => {
    const ast = astFor(path);
    const file = fileByPath.get(path);
    if (!ast || !file) return;
    const declared = declaredFor(file);
    const forwarding = attributeForwardingComponentNames(ast);
    const { b1Instances } = sectionReaderFor(path, ast);
    // Rows of a declared list: the row machinery above decides those.
    const ownedRows = new Set<number>();
    const visit = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child);
        return;
      }
      const mapCall = readMapCall(node);
      if (
        mapCall?.rowElement?.start != null &&
        declared?.rows.has(mapCall.arrayPath)
      ) {
        ownedRows.add(mapCall.rowElement.start);
      }
      const opening = node.type === "JSXElement" ? node.openingElement : null;
      if (
        opening &&
        !isAttributeForwardingComponent(opening.name, forwarding) &&
        (!readSectionSlotId(opening, b1Instances) ||
          unprovenSectionCallSites.has(`${path}:${opening.start}`))
      ) {
        const target = resolveComponent(path, ast, opening.name);
        if (target) {
          if (!ownedRows.has(node.start)) {
            if (
              threadablePropsPattern(target.fn) &&
              !hasAttribute(opening, ROW_PROP)
            ) {
              nestedCallSites.add(`${path}:${opening.start}`);
              addFunction(nestedThreadFunctions, target.path, target.fn);
            } else {
              addFunction(unthreadableFunctions, target.path, target.fn);
            }
          }
          scanComponent(target.path, target.fn);
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "leadingComments") continue;
        visit(value);
      }
    };
    visit(root);
  };
  /** What a component renders, once it is known to render inside a section. */
  const scanComponent = (path: string, fn: any) => {
    const key = `${path}:${fn.start}`;
    if (scannedSubtrees.has(key)) return;
    scannedSubtrees.add(key);
    scanSectionSubtree(path, fn.body);
  };
  // Components some list renders as its rows. Their field elements build a
  // row's path, so a section's thread, which has none, is not handed to them.
  const rowThreadedFunctions = new Set<string>();
  for (const thread of rowThreads.values()) {
    const fn = findExportedFunction(
      astFor(thread.componentPath),
      thread.exportName,
    );
    if (fn) rowThreadedFunctions.add(`${thread.componentPath}:${fn.start}`);
  }
  // Section-call field handoff is derived from the same B1 per-prop claims as
  // section identity and preview injection. Do not independently infer an
  // override from a variable name or prop-name equality: that was the source
  // of the spread-after-override misbinding this path guards against.
  for (const file of files) {
    if (!hasRouteCandidateText(file)) continue;
    const ast = astFor(file.path);
    if (!ast) continue;
    const analysis = sectionReaderFor(file.path, ast).b1Analysis;
    const openingByStart = new Map<number, any>();
    const collectOpenings = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) collectOpenings(child);
        return;
      }
      if (node.type === "JSXElement" && typeof node.start === "number") {
        openingByStart.set(node.start, node.openingElement);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "leadingComments") continue;
        collectOpenings(value);
      }
    };
    collectOpenings(ast.program);
    for (const instance of analysis?.instances ?? []) {
      if (instance.section === null || !instance.componentPath) continue;
      const componentFn = instance.componentExport
        ? findExportedFunction(
            astFor(instance.componentPath),
            instance.componentExport,
          )
        : null;
      const target = componentFn
        ? { path: instance.componentPath, fn: componentFn }
        : null;
      const opening = openingByStart.get(instance.start);
      const targetFile = target ? fileByPath.get(target.path) : undefined;
      const declared = targetFile ? declaredFor(targetFile) : null;
      const callSite = `${file.path}:${instance.start}`;
      const sourceFieldMap = Object.fromEntries(
        Object.entries(instance.claims).flatMap(([prop, claim]) =>
          claim.kind === "claim" && claim.slot === instance.section
            ? [[prop, claim.field]]
            : [],
        ),
      );
      const hasNonCmsField = instance.declaredFields.some((prop) => {
        const value = instance.props[prop];
        if (!value || value.kind === "unset") return false;
        const claim = instance.claims[prop];
        return claim?.kind !== "claim" || claim.slot !== instance.section;
      });
      if (!hasNonCmsField) continue;

      const replacesRows =
        !declared ||
        instance.declaredFields.some((prop) => {
          const value = instance.props[prop];
          const claim = instance.claims[prop];
          const isNonCms =
            Boolean(value && value.kind !== "unset") &&
            (claim?.kind !== "claim" || claim.slot !== instance.section);
          return isNonCms && declared.rows.has(prop);
        });
      if (
        target &&
        opening &&
        !replacesRows &&
        threadablePropsPattern(target.fn) &&
        !hasAttribute(opening, ROW_PROP) &&
        !hasAuthoredFieldMarker(target.fn)
      ) {
        nestedCallSites.add(callSite);
        addFunction(nestedThreadFunctions, target.path, target.fn);
        if (!rowThreadedFunctions.has(`${target.path}:${target.fn.start}`)) {
          sectionThreadFields.set(callSite, sourceFieldMap);
        }
      } else {
        unprovenSectionCallSites.add(callSite);
      }
    }
  }
  for (const file of files) {
    if (!hasRouteCandidateText(file)) continue;
    const ast = astFor(file.path);
    if (!ast) continue;
    const { b1Instances } = sectionReaderFor(file.path, ast);
    const findSections = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) findSections(child);
        return;
      }
      if (
        node.type === "JSXElement" &&
        readSectionSlotId(node.openingElement, b1Instances) &&
        !unprovenSectionCallSites.has(
          `${file.path}:${node.openingElement.start}`,
        )
      ) {
        // The section's own component, and anything handed to it to render.
        const target = resolveComponent(
          file.path,
          ast,
          node.openingElement.name,
        );
        if (target) scanComponent(target.path, target.fn);
        scanSectionSubtree(file.path, node.openingElement.attributes);
        scanSectionSubtree(file.path, node.children);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "leadingComments") continue;
        findSections(value);
      }
    };
    findSections(ast.program);
  }

  const out = files.map((file) => {
    if (targetPaths && !targetPaths.has(file.path)) return file;
    if (!JSX_FILE.test(file.path)) return file;

    const ast = astFor(file.path);
    if (!ast) {
      // The author's own error to see and fix. Annotating a guess at what they
      // meant would only change which error they get.
      skipped.push({ path: file.path, reason: "Source could not be parsed." });
      return file;
    }

    const declared = declaredFor(file);
    const attributeForwardingComponents =
      attributeForwardingComponentNames(ast);
    const usedIdentifierNames = identifierNames(ast);
    const {
      loaderSlotDetails,
      b1Instances,
    } = sectionReaderFor(file.path, ast);
    const insertions: Insertion[] = [];
    const hideSites = hidePlan.get(file.path) ?? [];
    for (const insertion of hideGuardInsertions(
      hideSites,
      usedIdentifierNames,
      hideGuardImportAnchor(ast, file.content),
    )) {
      insertions.push(
        insertion.wrapper
          ? {
              at: insertion.at,
              text: insertion.text,
              wrapper: { ...insertion.wrapper, kind: "hide" },
            }
          : { at: insertion.at, text: insertion.text },
      );
    }
    if (hideSites.length > 0) {
      hideGuarded[file.path] = [...new Set(hideSites.map((site) => site.slot))];
    }

    // The `_hidden` list of the page a loader slot came from, as an expression
    // the slot's call site can read. A page held whole is already in scope; a
    // destructured one is not, so its pattern takes `_hidden` too, under a
    // name nothing in the module uses. Reading it from the same object the
    // slot came from is what keeps the two from disagreeing.
    const loaderHiddenLocals = new Map<number, string>();
    const loaderHiddenRead = (page: LoaderSlotPage): string => {
      if (page.kind === "local") return `${page.name}?._hidden`;
      let local = loaderHiddenLocals.get(page.start);
      if (!local) {
        local = "__morphLoaderHidden";
        for (let suffix = 0; usedIdentifierNames.has(local); suffix += 1) {
          local = `__morphLoaderHidden${suffix}`;
        }
        usedIdentifierNames.add(local);
        loaderHiddenLocals.set(page.start, local);
        insertions.push({ at: page.start + 1, text: `_hidden: ${local}, ` });
      }
      return local;
    };

    // This module's components that render some list's rows, or render inside
    // a section another component renders: each takes the row through its own
    // props, under a name nothing in the module uses.
    const threadedFunctions: Array<{
      start: number;
      end: number;
      local: string;
      roots: ReadonlySet<number>;
      sectionProps: ReadonlyMap<number, string>;
    }> = [];
    for (const fn of [
      ...[...(threadedExports.get(file.path) ?? [])].map((exportName) =>
        findExportedFunction(ast, exportName),
      ),
      ...(nestedThreadFunctions.get(file.path) ?? []),
    ]) {
      const pattern = threadablePropsPattern(fn);
      if (
        !pattern ||
        threadedFunctions.some((threaded) => threaded.start === fn.start)
      ) {
        continue;
      }
      let local = "__morphRowContext";
      for (let suffix = 0; usedIdentifierNames.has(local); suffix += 1) {
        local = `__morphRowContext${suffix}`;
      }
      usedIdentifierNames.add(local);
      const properties: any[] = pattern.properties ?? [];
      const last = properties.at(-1);
      if (last?.type === "RestElement") {
        insertions.push({ at: last.start, text: `${ROW_PROP}: ${local}, ` });
      } else if (last) {
        insertions.push({ at: last.end, text: `, ${ROW_PROP}: ${local}` });
      } else {
        insertions.push({
          at: pattern.start + 1,
          text: ` ${ROW_PROP}: ${local} `,
        });
      }
      threadedFunctions.push({
        start: fn.start,
        end: fn.end,
        local,
        roots: componentRootStarts(fn),
        sectionProps:
          b1ComponentPropElements.get(`${file.path}:${fn.start}`) ?? new Map(),
      });
    }
    const threadAt = (position: number) =>
      threadedFunctions.find(
        (threaded) => threaded.start <= position && position < threaded.end,
      ) ?? null;
    // Components found inside a section that cannot take the thread.
    const unthreadable = unthreadableFunctions.get(file.path) ?? [];
    const unthreadableAt = (position: number) =>
      unthreadable.some((fn) => fn.start <= position && position < fn.end);
    const wrap = (
      kind: WrapperKind,
      start: number,
      end: number,
      open: string,
      close: string,
    ) => {
      insertions.push({
        at: start,
        text: open,
        wrapper: { side: "open", kind, start, end },
      });
      insertions.push({
        at: end,
        text: close,
        wrapper: { side: "close", kind, start, end },
      });
    };
    const slotIds: string[] = [];
    // Component rows the repeated-field branch has already wrapped. The row is
    // reached a second time as an element in its own right, and wrapping it
    // twice would nest one content marker inside another.
    const wrappedRows = new Set<number>();
    // Each `.map()` row element, by its start, with the array it is a row of.
    const rowElements = new Map<number, string>();
    // Wrappers are extra children, which is the one thing a `space-y` rule
    // notices. Counted so the warning below can speak for them too.
    let contentWrappers = 0;
    // Names the compiler introduced for a callback that took no index.
    let synthesizedIndexes = 0;
    const nextSynthesizedIndex = () => {
      let name: string;
      do {
        name = `__morphRow${synthesizedIndexes}`;
        synthesizedIndexes += 1;
      } while (usedIdentifierNames.has(name));
      usedIdentifierNames.add(name);
      return name;
    };
    let b1SpreadIndex = 0;
    const nextB1SpreadLocal = () => {
      let name: string;
      do {
        name = `__morphB1Spread${b1SpreadIndex}`;
        b1SpreadIndex += 1;
      } while (usedIdentifierNames.has(name));
      usedIdentifierNames.add(name);
      return name;
    };
    let count = 0;
    // Notes where a component is used (`component-uses.ts`). A use that takes
    // Morph's hide guard or section thread is one of the Theme's sections,
    // which the editor finds by its wrapper already.
    let noteUse: string | null = null;
    const noteComponentUse = (node: any, parent: any) => {
      const name = node.openingElement?.name;
      const position = node.openingElement?.loc?.start;
      if (
        !position ||
        node.start == null ||
        node.end == null ||
        file.path.startsWith("src/morph/") ||
        parent?.type === "JSXAttribute" ||
        isHostElement(name) ||
        isFragmentName(name) ||
        isAttributeForwardingComponent(name, attributeForwardingComponents) ||
        insertions.some(
          ({ wrapper }) =>
            wrapper?.start === node.start &&
            wrapper?.end === node.end &&
            (wrapper?.kind === "hide" || wrapper?.kind === "evaluation"),
        )
      ) {
        return;
      }
      if (!noteUse) {
        noteUse = "__morphUse";
        for (let suffix = 0; usedIdentifierNames.has(noteUse); suffix += 1) {
          noteUse = `__morphUse${suffix}`;
        }
        usedIdentifierNames.add(noteUse);
      }
      // Among JSX children, or as the child of a wrapper put around it here,
      // the call has to be in braces; elsewhere it is an expression already.
      const braces =
        parent?.type === "JSXElement" ||
        parent?.type === "JSXFragment" ||
        insertions.some(
          ({ wrapper }) =>
            wrapper?.start === node.start && wrapper?.end === node.end,
        );
      const at = `${file.path}:${position.line}:${position.column + 1}`;
      wrap(
        "use",
        node.start,
        node.end,
        `${braces ? "{" : ""}${noteUse}(`,
        `, ${JSON.stringify(at)})${braces ? "}" : ""}`,
      );
    };

    const visit = (
      node: any,
      arrayPath: string | null,
      scope: RowScope,
      insideJsx = false,
      parent: any = null,
    ) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node)
          visit(child, arrayPath, scope, insideJsx, parent);
        return;
      }
      if (typeof node.type !== "string") return;

      const mapCall = readMapCall(node);
      if (mapCall) {
        const row = mapCall.rowElement;
        if (row?.start != null) rowElements.set(row.start, mapCall.arrayPath);
        // `map` passes the index whether the callback asked for it or not, so
        // the compiler writes the parameter in when the author did not. Without
        // one there is nothing to build `items.0.title` from: every row is
        // emitted at the same source position with no path, and the editor
        // drops all of them rather than write one row's edit into another —
        // invisible while the field holds a single item, and arriving when a
        // second is added. Requiring it of the author instead would put an
        // editor implementation detail into ordinary React.
        let rowIndex = mapCall.scope.index;
        if (
          !rowIndex &&
          row &&
          declared?.rows.has(mapCall.arrayPath) &&
          mapCall.itemParamEnd !== null &&
          mapCall.itemParamStart !== null
        ) {
          rowIndex = nextSynthesizedIndex();
          if (hasParenthesizedParams(file.content, mapCall.itemParamEnd)) {
            insertions.push({
              at: mapCall.itemParamEnd,
              text: `, ${rowIndex}`,
            });
          } else {
            // `item => …` has no brackets to put a second parameter inside, so
            // it gains them along with the parameter.
            insertions.push({ at: mapCall.itemParamStart, text: "(" });
            insertions.push({
              at: mapCall.itemParamEnd,
              text: `, ${rowIndex})`,
            });
          }
        }
        if (row && rowIndex && row.start != null && row.end != null) {
          const path = `${mapCall.arrayPath}.\${${rowIndex}}`;
          const attributes =
            ` ${FIELD_ATTRIBUTE}="${escapeAttribute(mapCall.arrayPath)}"` +
            ` ${FIELD_PATH_ATTRIBUTE}={\`${path}\`}` +
            (mapCall.scope.item
              ? ` ${ITEM_ID_ATTRIBUTE}={${mapCall.scope.item}?.id}`
              : "");
          if (isHostElement(row.openingElement?.name)) {
            if (!hasAttribute(row.openingElement, FIELD_PATH_ATTRIBUTE)) {
              insertions.push({
                at: row.openingElement.name.end,
                text: attributes,
              });
            }
          } else {
            // The row is a component, and an attribute put on one becomes a
            // prop it is free to ignore — it would never reach the page. Same
            // answer as a section: wrap it in something taken out of layout.
            wrap(
              "row",
              row.start,
              row.end,
              `<div${readKeyAttributeSource(row, file.content) ?? ""}${attributes} ${PREVIEW_ROW_WRAPPER_ATTRIBUTE}="" style={{ display: "contents" }}>`,
              "</div>",
            );
            wrappedRows.add(row.start);
            // The wrapper says which row this is, but only to the editor:
            // the component inside cannot see it, and names its fields as its
            // own. Passing the row is what lets them name the row's instead.
            const thread = rowThreads.get(`${file.path}:${row.start}`);
            if (thread && row.openingElement?.name?.end != null) {
              insertions.push({
                at: row.openingElement.name.end,
                text: ` ${ROW_PROP}={{ field: ${JSON.stringify(mapCall.arrayPath)}, path: \`${path}\`, fields: ${JSON.stringify(thread.fields)} }}`,
              });
            }
          }
        }
        // Rows of an array field are addressed by the array they came from,
        // so the callback body is walked with that path in hand.
        const rowScope =
          rowIndex === mapCall.scope.index
            ? mapCall.scope
            : { ...mapCall.scope, index: rowIndex };
        for (const [key, value] of Object.entries(node)) {
          if (key === "loc" || key === "leadingComments") continue;
          visit(value, mapCall.arrayPath, rowScope, insideJsx, node);
        }
        return;
      }

      if (node.type === "JSXElement") {
        const opening = node.openingElement;

        // A section is wrapped rather than marked, because the mark belongs on
        // a component's element and an attribute put there becomes a prop the
        // component is free to ignore — it would never reach the page. The
        // wrapper is taken out of layout so the page looks the same.
        const slotId = readSectionSlotId(opening, b1Instances);
        if (
          slotId &&
          node.start != null &&
          node.end != null &&
          !unprovenSectionCallSites.has(`${file.path}:${opening.start}`)
        ) {
          slotIds.push(slotId);
          // A loader slot the author hid still renders here, with the
          // component's defaults; `content("x")` call sites are guarded by
          // the author (`isSectionHidden`) and never render at all.
          const loaderSlot = loaderSlotDetails.get(opening?.start);
          let hidden = "";
          if (loaderSlot?.slot === slotId) {
            const read = loaderHiddenRead(loaderSlot.page);
            hidden = ` ${SECTION_HIDDEN_ATTRIBUTE}={Array.isArray(${read}) && ${read}.includes(${JSON.stringify(slotId)}) ? "" : undefined}`;
          }
          wrap(
            "section",
            node.start,
            node.end,
            `<div ${SECTION_ID_ATTRIBUTE}="${escapeAttribute(slotId)}"${hidden} style={{ display: "contents" }}>`,
            "</div>",
          );
        }

        const b1Instance =
          node.start != null
            ? b1SectionInstances.get(`${file.path}:${node.start}`)
            : undefined;
        const b1Component = b1Instance
          ? resolveComponent(file.path, ast, opening?.name)
          : null;
        const b1UsesRowThreadForOverride =
          Boolean(b1Instance) &&
          nestedCallSites.has(`${file.path}:${opening?.start}`) &&
          Boolean(
            b1Component &&
              rowThreadedFunctions.has(
                `${b1Component.path}:${b1Component.fn.start}`,
              ),
          );
        if (
          b1Instance &&
          opening?.name?.end != null &&
          !unprovenSectionCallSites.has(`${file.path}:${opening.start}`) &&
          !b1UsesRowThreadForOverride &&
          !hasAttribute(opening, ROW_PROP)
        ) {
          const fields: string[] = [];
          const bindingStates: string[] = [];
          const spreadLocals = new Map<string, string>();
          const spreadAttributes = new Map<string, any>();
          for (const [prop, claim] of Object.entries(b1Instance.claims)) {
            if (claim.kind !== "claim" || claim.slot !== b1Instance.section) {
              continue;
            }
            let expression = JSON.stringify(claim.field);
            if (claim.conditional) {
              const key = `${claim.conditional.spread.start}:${claim.conditional.spread.end}`;
              const spread = (opening.attributes ?? []).find(
                (attribute: any) =>
                  attribute?.type === "JSXSpreadAttribute" &&
                  attribute.start === claim.conditional!.spread.start &&
                  attribute.end === claim.conditional!.spread.end,
              );
              if (!spread?.argument) continue;
              let local = spreadLocals.get(key);
              if (!local) {
                local = nextB1SpreadLocal();
                spreadLocals.set(key, local);
                spreadAttributes.set(key, spread);
              }
              expression =
                `(${local} != null && Object.prototype.hasOwnProperty.call(${local}, ${JSON.stringify(claim.field)})` +
                ` ? (${local}[${JSON.stringify(claim.field)}] !== undefined ? ${JSON.stringify(claim.field)} : "")` +
                ` : ${JSON.stringify(claim.conditional.otherwiseLabel)})`;
            }
            fields.push(`${JSON.stringify(prop)}: ${expression}`);
          }
          const stateForValue = (
            value: B1PropValue | undefined,
          ): "cms-field" | "not-cms" | "untraced" | "derived" => {
            if (!value) return "untraced";
            switch (value.kind) {
              case "field":
                return value.slot === b1Instance.section
                  ? "cms-field"
                  : "untraced";
              case "spread-field":
                return "untraced";
              case "derived":
                return value.slot === b1Instance.section
                  ? "derived"
                  : "untraced";
              case "literal":
              case "unset":
                return "not-cms";
              case "unknown":
                return "untraced";
            }
          };
          for (const prop of b1Instance.declaredFields) {
            const value = b1Instance.props[prop];
            // Keep the existing component-code-default path intact when this
            // call site simply does not pass the prop. `unset` is represented
            // by that dedicated source editor, not as a route-level binding.
            if (value?.kind === "unset") continue;
            const claim = b1Instance.claims[prop];
            let expression = JSON.stringify(stateForValue(value));
            if (claim?.kind === "claim" && claim.conditional) {
              const spreadKey = `${claim.conditional.spread.start}:${claim.conditional.spread.end}`;
              const local = spreadLocals.get(spreadKey);
              if (!local) {
                expression = JSON.stringify("untraced");
              } else {
                const sourceField = claim.field;
                const hasOwn =
                  `${local} != null && Object.prototype.hasOwnProperty.call(${local}, ${JSON.stringify(sourceField)})`;
                const conditionalFallback = claim.conditional.requiresOwnKey
                  ? "derived"
                  : value?.kind === "spread-field"
                    ? stateForValue(value.otherwise)
                    : "not-cms";
                const undefinedValueState = claim.conditional.requiresOwnKey
                  ? "derived"
                  : "not-cms";
                expression =
                  `(${hasOwn} ? (${local}[${JSON.stringify(sourceField)}] !== undefined` +
                  ` ? ${JSON.stringify("cms-field")} : ${JSON.stringify(undefinedValueState)})` +
                  ` : ${JSON.stringify(conditionalFallback)})`;
              }
            } else if (claim?.kind === "claim") {
              expression = JSON.stringify("cms-field");
            } else if (claim?.kind === "none") {
              expression = JSON.stringify(
                claim.state === "literal" || claim.state === "unset"
                  ? "not-cms"
                  : claim.state === "unknown"
                    ? "untraced"
                  : claim.state,
              );
            }
            bindingStates.push(`${JSON.stringify(prop)}: ${expression}`);
          }
          const hasExplicitCallsiteValue = b1Instance.declaredFields.some(
            (field) => b1Instance.props[field]?.kind !== "unset",
          );
          if (fields.length > 0 || hasExplicitCallsiteValue) {
            if (spreadLocals.size > 0 && node.start != null && node.end != null) {
              const locals = [...spreadLocals.values()];
              wrap(
                "evaluation",
                node.start,
                node.end,
                `${insideJsx ? "{" : ""}(() => { let ${locals.join(", ")}; return `,
                `; })()${insideJsx ? "}" : ""}`,
              );
              for (const [key, local] of spreadLocals) {
                const spread = spreadAttributes.get(key);
                if (spread?.argument?.start == null || spread.argument.end == null) {
                  continue;
                }
                insertions.push({
                  at: spread.argument.start,
                  text: `(${local} = (`,
                });
                insertions.push({ at: spread.argument.end, text: "))" });
              }
            }
            // Append editor metadata after the author's attributes. In
            // particular, a spread may assign one of the captured-once
            // locals above; reading it before that spread would make every
            // field appear unbound at runtime.
            const lastAttribute = (opening.attributes ?? []).at(-1);
            insertions.push({
              at: lastAttribute?.end ?? opening.name.end,
              text: ` ${ROW_PROP}={{ fields: { ${fields.join(", ")} }, bindingStates: { ${bindingStates.join(", ")} } }}`,
            });
          }
        }

        // A component rendered inside a section by another component: its
        // own fields are not provably the section's (`nestedCallSites`).
        if (
          opening?.name?.end != null &&
          nestedCallSites.has(`${file.path}:${opening.start}`) &&
          (!b1SectionInstances.has(`${file.path}:${opening.start}`) ||
            b1UsesRowThreadForOverride)
        ) {
          const sectionFields = sectionThreadFields.get(
            `${file.path}:${opening.start}`,
          );
          insertions.push({
            at: opening.name.end,
            text: ` ${ROW_PROP}={{ fields: ${sectionFields ? JSON.stringify(sectionFields) : "{}"} }}`,
          });
        }

        if (
          isHostElement(opening?.name) ||
          isAttributeForwardingComponent(
            opening?.name,
            attributeForwardingComponents,
          )
        ) {
          const parts: string[] = [];
          // Which file a reorder among these siblings would rewrite. The
          // outermost element of a file is where that answer changes, so it
          // is the one place worth stating it — everything below finds it by
          // looking up, exactly as the interpreter's own marking is found.
          if (!insideJsx && !hasAttribute(opening, SOURCE_FILE_ATTRIBUTE)) {
            parts.push(
              ` ${SOURCE_FILE_ATTRIBUTE}="${escapeAttribute(file.path)}"`,
            );
          }
          // The opening tag, not the tag name. One column to its right is a
          // different element as far as the editor is concerned: the Inspector
          // looks this value up in the parsed source to decide whether it can
          // edit the element at all, and a position that resolves to nothing
          // disables every style control on it.
          const position = opening.loc?.start;
          if (
            position &&
            !hasAttribute(opening, MORPH_SOURCE_LOCATION_ATTRIBUTE)
          ) {
            parts.push(
              ` ${MORPH_SOURCE_LOCATION_ATTRIBUTE}="${escapeAttribute(
                `${file.path}:${position.line}:${position.column + 1}`,
              )}"`,
            );
          }

          const thread =
            !arrayPath && node.start != null ? threadAt(node.start) : null;
          const sectionProp = thread?.sectionProps.get(node.start);
          const field =
            sectionProp ?? fieldForElement(node, arrayPath ? scope.item : null);
          const allowed = declared
            ? arrayPath
              ? (declared.rows.get(arrayPath)?.has(field ?? "") ?? false)
              : declared.top.has(field ?? "")
            : false;
          // Inside a component some list renders as its row. Its own `.map()`
          // is left as it was: a row holds no list, so nothing in one is the
          // outer row's content, and the editor refuses it there.

          if (field && allowed && !hasAttribute(opening, FIELD_ATTRIBUTE)) {
            // `default` is the proof that no call site passes this prop and
            // the declaration has one rewritable default; a passed prop or a
            // spread comes back as `code` here and is not marked.
            const codeDefault =
              thread !== null &&
              declared !== null &&
              sourceDefaultsFor(file.path, [...declared.top])[field]?.status ===
                "default";
            parts.push(
              thread
                ? threadedFieldAttributes(
                    thread.local,
                    field,
                    !hasAttribute(opening, FIELD_PATH_ATTRIBUTE),
                    codeDefault,
                  )
                : !arrayPath && unthreadableAt(node.start)
                  ? ` ${FIELD_ATTRIBUTE}=""`
                  : ` ${FIELD_ATTRIBUTE}="${escapeAttribute(field)}"`,
            );
          } else if (
            thread &&
            thread.roots.has(node.start) &&
            !(field && allowed) &&
            !hasAttribute(opening, FIELD_ATTRIBUTE) &&
            !hasAttribute(opening, FIELD_PATH_ATTRIBUTE)
          ) {
            // The element the component returns is the row itself, the way an
            // inline row's `<li>` is: what the tree lists and a reorder moves.
            parts.push(
              ` ${FIELD_ATTRIBUTE}={${thread.local}?.field}` +
                ` ${FIELD_PATH_ATTRIBUTE}={${thread.local}?.path}`,
            );
          }
          // A hand-written marker is kept as written, but it is only taken as
          // the element's field when the element provably renders that field.
          if (
            hasAttribute(opening, FIELD_ATTRIBUTE) &&
            !hasAttribute(opening, FIELD_REFUSED_ATTRIBUTE)
          ) {
            const marker = readAuthoredFieldMarker(opening);
            const refusal = authoredMarkerRefusal({
              marker,
              rendered: field,
              renderedIsField:
                declared === null || declared === undefined || allowed,
              rowOfArray:
                node.start != null ? rowElements.get(node.start) : undefined,
            });
            if (refusal) {
              parts.push(` ${FIELD_REFUSED_ATTRIBUTE}="${refusal}"`);
              const at = opening.loc?.start?.line;
              const named =
                marker === null
                  ? "a computed data-storefront-field"
                  : `data-storefront-field="${marker}"`;
              warnings.push({
                path: file.path,
                message:
                  `${at ? `Line ${at}: ` : ""}${named} ` +
                  (refusal === "conflict"
                    ? `names a field this element does not show (it shows "${field}").`
                    : "is on an element whose content cannot be traced to that field.") +
                  " Design will not edit it, so an edit cannot be stored in the wrong field; edit it in Code, or remove the marker and let Morph find the field.",
              });
            }
          }
          if (
            field &&
            allowed &&
            arrayPath &&
            scope.index &&
            !hasAttribute(opening, FIELD_PATH_ATTRIBUTE)
          ) {
            // A template expression, not a literal: the index is only known
            // once React runs the loop this element came out of.
            parts.push(
              ` ${FIELD_PATH_ATTRIBUTE}={\`${arrayPath}.\${${scope.index}}.${field}\`}`,
            );
          }
          if (
            arrayPath &&
            scope.item &&
            !hasAttribute(opening, ITEM_ID_ATTRIBUTE)
          ) {
            // Identity that survives a reorder, which the index cannot.
            parts.push(` ${ITEM_ID_ATTRIBUTE}={${scope.item}?.id}`);
          }

          if (parts.length > 0) {
            insertions.push({ at: opening.name.end, text: parts.join("") });
            count += 1;
          }
        } else if (
          !slotId &&
          node.start != null &&
          node.end != null &&
          !wrappedRows.has(node.start)
        ) {
          // Content shown through an opaque component. The markers cannot go on the
          // element, because an attribute put on a component arrives as a prop
          // it is free to ignore and would never reach the page. So it gets the
          // same wrapper a component row gets. Platform `morph/link` imports
          // are handled above because their contract explicitly forwards these
          // attributes to the anchor they render.
          //
          // A `span` rather than a `div`: this wraps content, and content sits
          // inside paragraphs. A `div` there would end the paragraph early in
          // the preview and nowhere else.
          //
          // No position travels with it. The wrapper is not in the author's
          // source, so a style edit aimed at it would have nothing to patch;
          // selecting for content is all it is for.
          const field = fieldForElement(node, arrayPath ? scope.item : null);
          const allowed = declared
            ? arrayPath
              ? (declared.rows.get(arrayPath)?.has(field ?? "") ?? false)
              : declared.top.has(field ?? "")
            : false;
          const thread = !arrayPath ? threadAt(node.start) : null;
          if (field && allowed) {
            const attributes = thread
              ? threadedFieldAttributes(
                  thread.local,
                  field,
                  true,
                )
              : !arrayPath && unthreadableAt(node.start)
                ? ` ${FIELD_ATTRIBUTE}=""`
                : ` ${FIELD_ATTRIBUTE}="${escapeAttribute(field)}"` +
                  (arrayPath && scope.index
                    ? ` ${FIELD_PATH_ATTRIBUTE}={\`${arrayPath}.\${${scope.index}}.${field}\`}`
                    : "") +
                  (arrayPath && scope.item
                    ? ` ${ITEM_ID_ATTRIBUTE}={${scope.item}?.id}`
                    : "");
            wrap(
              "content",
              node.start,
              node.end,
              `<span${readKeyAttributeSource(node, file.content) ?? ""}${attributes} style={{ display: "contents" }}>`,
              "</span>",
            );
            contentWrappers += 1;
            count += 1;
          }
        }
        noteComponentUse(node, parent);
      }

      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "leadingComments") continue;
        visit(
          value,
          arrayPath,
          scope,
          insideJsx || node.type === "JSXElement",
          node,
        );
      }
    };

    visit(ast.program.body, null, { item: null, index: null });

    if (
      (slotIds.length > 0 || contentWrappers > 0) &&
      CHILD_COUNTING_UTILITIES.test(file.content)
    ) {
      const wrapped =
        slotIds.length > 0
          ? "Sections here are"
          : "Content shown through a component here is";
      warnings.push({
        path: file.path,
        message: `${wrapped} spaced by a utility that counts children (space-y, space-x or divide). The Live Preview wraps each one, which such a rule notices, so the gaps will be missing in the preview but present in the build. Give each one its own padding instead — which also keeps the spacing correct when one is hidden or reordered.`,
      });
    }

    sections[file.path] = slotIds;
    if (insertions.length === 0) return file;

    // Every offset refers to the original source, so the pieces are joined in
    // one pass rather than spliced one at a time.
    const ordered = insertions
      .map((insertion, order) => ({ ...insertion, order }))
      .sort(compareInsertions);
    let content = "";
    let copied = 0;
    for (const insertion of ordered) {
      content += file.content.slice(copied, insertion.at) + insertion.text;
      copied = insertion.at;
    }
    content += file.content.slice(copied);
    // Below everything, so no line of the author's moves.
    if (noteUse) content += componentUseNoter(noteUse);
    annotated[file.path] = count;
    return { path: file.path, content };
  });

  return { files: out, annotated, sections, skipped, warnings, hideGuarded };
}
