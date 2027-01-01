/**
 * Whether what code draws is decided while the page runs: it comes from the
 * state React keeps for a component. Followed through the names of the file
 * itself, and said only where it is certain: a value that cannot be followed
 * is not said to be one.
 */
import type { Module, Node } from "./text-origin";

const STATE_HOOK =
  /^(?:useState|useReducer|useSyncExternalStore|useOptimistic|useActionState)$/;
const REACT = /^(?:react|preact\/(?:hooks|compat))$/;
const MAX_STEPS = 200;

const isNode = (value: unknown): value is Node =>
  typeof (value as { type?: unknown } | null)?.type === "string";
const isFunction = ({ type }: Node) =>
  /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(
    type,
  );

/** A value with a type written on it. */
const isWrapper = ({ type }: Node) =>
  /^TS(?:As|Satisfies|NonNull|Instantiation)Expression$|^TSTypeAssertion$/.test(
    type,
  );

function childrenOf(node: Node): Node[] {
  return Object.entries(node).flatMap(([name, value]) => {
    if (name === "loc" || name.endsWith("Comments")) return [];
    // A name of something, and not something named.
    if (
      !node.computed &&
      (name === "property" || (name === "key" && node.type !== "JSXElement"))
    ) {
      return [];
    }
    return (Array.isArray(value) ? value : [value]).filter(isNode);
  });
}

function namesIn(node: Node, found: Node[] = []): Node[] {
  // What an event does is not what is drawn; a type is no value.
  if (
    (/^TS/.test(node.type) && !isWrapper(node)) ||
    (node.type === "JSXAttribute" && /^on[A-Z]/.test(String(node.name.name)))
  ) {
    return found;
  }
  if (node.type === "Identifier") found.push(node);
  for (const child of childrenOf(node)) namesIn(child, found);
  return found;
}

/** Whether a pattern gives `name` a value. */
function gives(pattern: Node | null, name: string): boolean {
  if (!pattern) return false;
  switch (pattern.type) {
    case "Identifier":
      return pattern.name === name;
    case "ObjectPattern":
      return (pattern.properties as Node[]).some((property) =>
        gives((property.value ?? property.argument) as Node, name),
      );
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).some((element) =>
        gives(element, name),
      );
    case "AssignmentPattern":
      return gives(pattern.left, name);
    case "RestElement":
      return gives(pattern.argument, name);
    default:
      return false;
  }
}

/** What a file imports under a name, or null. */
function importedAs(name: string, program: Node | null) {
  for (const statement of (program?.body ?? []) as Node[]) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const one of statement.specifiers as Node[]) {
      if (one.local.name !== name) continue;
      return {
        from: String(statement.source.value),
        name: String(one.imported?.name ?? one.imported?.value ?? name),
      };
    }
  }
  return null;
}

/** Whether a value is what one of React's own state hooks gives. */
function isStateHook(node: Node | null | undefined, module: Module): boolean {
  if (node?.type !== "CallExpression") return false;
  let program: Node | null = node;
  while (program && program.type !== "Program") {
    program = module.parents.get(program) ?? null;
  }
  const { callee } = node;
  if (callee.type === "MemberExpression") {
    const object = String(callee.object.name ?? "");
    const from = importedAs(object, program)?.from;
    return (
      (from ? REACT.test(from) : object === "React") &&
      STATE_HOOK.test(String(callee.property?.name ?? ""))
    );
  }
  const name = String(callee.name ?? "");
  const imported = importedAs(name, program);
  if (imported) return REACT.test(imported.from) && STATE_HOOK.test(imported.name);
  // Declared nowhere in the file it is put there by the build.
  return (
    STATE_HOOK.test(name) &&
    !((program?.body ?? []) as Node[]).some((statement) => {
      const declared = statement.declaration ?? statement;
      return (
        declared.id?.name === name ||
        ((declared.declarations ?? []) as Node[]).some(({ id }) =>
          gives(id, name),
        )
      );
    })
  );
}

/** What is used of a value: of an object written out, the one field read. */
function usedOf(source: Node, name: Node, module: Module): Node | null {
  let value = source;
  while (isWrapper(value)) value = value.expression;
  const around = module.parents.get(name);
  if (
    value.type !== "ObjectExpression" ||
    !/^(?:Optional)?MemberExpression$/.test(around?.type ?? "") ||
    around!.object !== name ||
    around!.computed
  ) {
    return source;
  }
  const field = (value.properties as Node[]).find(
    ({ key, computed }) =>
      !computed &&
      key &&
      String(key.name ?? key.value) === String(around!.property.name),
  );
  if (field) return field.value ?? null;
  // Not written there by name: it may come with what is spread into it.
  const spread = (value.properties as Node[]).some(({ key }) => !key);
  return spread ? source : null;
}

/** What a name stands for where it is used: state, or what it is made of. */
function sourceOf(name: Node, module: Module): "state" | Node | null {
  const wanted = String(name.name);
  for (
    let inner = name, around = module.parents.get(name);
    around;
    inner = around, around = module.parents.get(around)
  ) {
    if (isFunction(around)) {
      if (!(around.params as Node[]).some((one) => gives(one, wanted))) {
        continue;
      }
      // A row is what its list is; what a component is given is not known.
      const call = module.parents.get(around);
      return call?.type === "CallExpression" &&
        call.callee.type === "MemberExpression" &&
        (call.arguments as Node[]).includes(around)
        ? call.callee.object
        : null;
    }
    if (around.type !== "BlockStatement" && around.type !== "Program") continue;
    for (const statement of around.body as Node[]) {
      const declared =
        statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : statement;
      if (declared?.type !== "VariableDeclaration") {
        if (declared?.id?.name === wanted) return null;
        continue;
      }
      for (const { id, init } of declared.declarations as Node[]) {
        if (!gives(id, wanted)) continue;
        if (!isStateHook(init, module)) return init;
        // Not the function that sets it.
        return id.type !== "ArrayPattern" || gives(id.elements[0], wanted)
          ? "state"
          : null;
      }
    }
    void inner;
  }
  return null;
}

/** Whether a value an expression is made of is state of a component. */
export function isFromState(expression: Node, module: Module): boolean {
  const queue = [expression];
  const seen = new Set<Node>();
  while (queue.length > 0 && seen.size < MAX_STEPS) {
    const node = queue.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const name of namesIn(node)) {
      const source = sourceOf(name, module);
      if (source === "state") return true;
      const used = source && usedOf(source, name, module);
      if (used) queue.push(used);
    }
  }
  return false;
}

/** What decides whether, and how often, something is drawn. */
function deciding(expression: Node): Node[] {
  switch (expression.type) {
    case "ConditionalExpression":
      return [expression.test];
    case "LogicalExpression":
      return [expression.left];
    case "CallExpression":
      return [expression.callee, ...(expression.arguments as Node[])].filter(
        (part) => !isFunction(part),
      );
    default:
      return [expression];
  }
}

/** Whether state alone decides what an element has in it. */
export function isFilledFromState(element: Node, module: Module): boolean {
  const drawn = (element.children as Node[]).filter(
    (child) =>
      !(child.type === "JSXText" && !String(child.value).trim()) &&
      !(
        child.type === "JSXExpressionContainer" &&
        child.expression.type === "JSXEmptyExpression"
      ),
  );
  return (
    drawn.length > 0 &&
    drawn.every(
      (child) =>
        child.type === "JSXExpressionContainer" &&
        deciding(child.expression).some((part) => isFromState(part, module)),
    )
  );
}
