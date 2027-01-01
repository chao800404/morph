/**
 * An icon used in a component's source: which package it is from, and the same
 * use with another icon of that package.
 */
import { parseSource } from "../editor/text-promotion";

type Node = { type: string; start: number; end: number } & Record<
  string,
  unknown
>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Node).type === "string";

function* nodesOf(value: unknown): Generator<Node> {
  if (Array.isArray(value)) {
    for (const entry of value) yield* nodesOf(entry);
  } else if (isNode(value)) {
    yield value;
    for (const [key, child] of Object.entries(value)) {
      if (key !== "loc" && !key.endsWith("Comments")) yield* nodesOf(child);
    }
  }
}

const NAMES = new Set(["Identifier", "JSXIdentifier"]);

/** The names a parameter or a declaration gives, not those it reads. */
function boundNames(target: unknown): string[] {
  if (!isNode(target)) return [];
  switch (target.type) {
    case "Identifier":
      return [target.name as string];
    case "ObjectPattern":
      return (target.properties as Node[]).flatMap((property) =>
        boundNames(property.type === "RestElement" ? property : property.value),
      );
    case "ArrayPattern":
      return (target.elements as unknown[]).flatMap(boundNames);
    case "AssignmentPattern":
      return boundNames(target.left);
    case "RestElement":
      return boundNames(target.argument);
    case "TSParameterProperty":
      return boundNames(target.parameter);
    default:
      return [];
  }
}

/** Everything the file names itself, in any of its scopes. */
const declaredNames = (nodes: readonly Node[]): Set<string> =>
  new Set(
    nodes.flatMap((node) => [
      ...(/^(?:VariableDeclarator|Function(?:Declaration|Expression)|Class(?:Declaration|Expression)|TSEnumDeclaration|TSModuleDeclaration)$/.test(
        node.type,
      )
        ? boundNames(node.id)
        : []),
      ...(Array.isArray(node.params) ? node.params.flatMap(boundNames) : []),
      ...(node.type === "CatchClause" ? boundNames(node.param) : []),
    ]),
  );

/** Names that are labels of a property: they do not read the icon. */
function labels(nodes: readonly Node[]): Set<unknown> {
  const found = new Set<unknown>();
  for (const node of nodes) {
    if (/^(?:Optional)?MemberExpression$/.test(node.type) && !node.computed) {
      found.add(node.property);
    } else if (
      /^(?:Object|Class)(?:Property|Method)$/.test(node.type) &&
      !node.computed
    ) {
      found.add(node.key);
    } else if (node.type === "JSXAttribute") found.add(node.name);
    else if (node.type === "JSXMemberExpression") found.add(node.property);
  }
  return found;
}

type Use = Readonly<{
  name: string;
  module: string;
  /** The names of the tag, from its end to its beginning. */
  tags: readonly Node[];
  specifier: Node;
  siblings: readonly Node[];
  nodes: readonly Node[];
  declared: ReadonlySet<string>;
}>;

type File = Readonly<{
  nodes: readonly Node[];
  declared: ReadonlySet<string>;
  labelled: ReadonlySet<unknown>;
}>;

/** One file is asked about once for each of its icons. */
let last: Readonly<{ source: string; file: File | null }> | null = null;

function readFile(source: string): File | null {
  if (last?.source === source) return last.file;
  const ast = parseSource(source) as unknown as { program: unknown } | null;
  const nodes = ast && [...nodesOf(ast.program)];
  const file = nodes && {
    nodes,
    declared: declaredNames(nodes),
    labelled: labels(nodes),
  };
  last = { source, file };
  return file;
}

function readUse(source: string, start: number): Use | null {
  const file = readFile(source);
  if (!file) return null;
  const { nodes, declared, labelled } = file;
  const element = nodes.find(
    (node) => node.type === "JSXElement" && node.start === start,
  );
  const opening = element?.openingElement as Node | undefined;
  const tag = opening?.name as Node | undefined;
  if (tag?.type !== "JSXIdentifier") return null;
  const name = tag.name as string;
  let found: Pick<Use, "module" | "specifier" | "siblings"> | null = null;
  const own = new Set<Node>();
  for (const node of nodes) {
    if (node.type !== "ImportDeclaration") continue;
    const siblings = node.specifiers as Node[];
    for (const specifier of siblings) {
      const local = specifier.local as Node;
      if (local.name !== name) continue;
      const module = (node.source as Node).value as string;
      // A file of the site's own is no package: what it holds is not known.
      if (
        specifier.type !== "ImportSpecifier" ||
        node.importKind === "type" ||
        specifier.importKind === "type" ||
        importedName(specifier) === "default" ||
        !/^(?:@[\w-]+\/)?[a-z\d][^:]*$/i.test(module)
      ) {
        return null;
      }
      own.add(local).add(specifier.imported as Node);
      found = { module, specifier, siblings };
    }
  }
  if (!found) return null;
  // Said anew anywhere, the name may be of something else here.
  if (declared.has(name)) return null;
  const closing = element!.closingElement as Node | null;
  const end = closing?.name as Node | undefined;
  return {
    name,
    ...found,
    tags: end ? [end, tag] : [tag],
    nodes: nodes.filter(
      (node) =>
        NAMES.has(node.type) &&
        node.name === name &&
        !own.has(node) &&
        !labelled.has(node),
    ),
    declared,
  };
}

/** The package the icon at `start` is from; null when none says it. */
export function iconUseAt(
  source: string,
  start: number,
): Readonly<{ name: string; module: string }> | null {
  const use = readUse(source, start);
  return use && { name: importedName(use.specifier), module: use.module };
}

const importedName = (specifier: Node) => {
  const imported = specifier.imported as Node;
  return (imported.name ?? imported.value) as string;
};

/** `source` with the icon at `start` drawn by `next` of the same package. */
export function replaceIcon(
  source: string,
  start: number,
  next: string,
): string | null {
  const use = readUse(source, start);
  if (!use || !/^[A-Z][A-Za-z0-9]*$/.test(next)) return null;
  const { specifier, siblings, tags, nodes, declared } = use;
  if (importedName(specifier) === next) return source;
  const held = siblings.find(
    (other) =>
      other.type === "ImportSpecifier" &&
      other.importKind !== "type" &&
      importedName(other) === next &&
      !declared.has((other.local as Node).name as string),
  );
  let local = held ? ((held.local as Node).name as string) : next;
  if (!held) {
    const taken = new Set(source.match(/[A-Za-z_$][\w$]*/g));
    for (let count = 2; taken.has(local); count += 1) local = `${next}${count}`;
  }
  const edits: [number, number, string][] = tags.map((tag) => [
    tag.start,
    tag.end,
    local,
  ]);
  const named = local === next ? next : `${next} as ${local}`;
  const lastUse = nodes.every((node) => tags.includes(node));
  if (!held) {
    edits.push(
      lastUse
        ? [specifier.start, specifier.end, named]
        : [specifier.end, specifier.end, `, ${named}`],
    );
  } else if (lastUse) {
    // With the comma beside it. With a comment there too, it is left unused.
    const after = /^\s*,[ \t]*/.exec(source.slice(specifier.end));
    const before = /,\s*$/.exec(source.slice(0, specifier.start));
    if (after)
      edits.push([specifier.start, specifier.end + after[0].length, ""]);
    else if (before && /^\s*\}/.test(source.slice(specifier.end))) {
      edits.push([specifier.start - before[0].length, specifier.end, ""]);
    }
  }
  return edits
    .sort((one, other) => other[0] - one[0])
    .reduce(
      (text, [from, to, put]) => text.slice(0, from) + put + text.slice(to),
      source,
    );
}
