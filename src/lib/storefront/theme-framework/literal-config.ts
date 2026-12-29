import type { ImportDeclaration, Node } from "@babel/types";

/** TypeScript erases these wrappers. Inspect the runtime value, never the asserted type. */
export function runtimeValue(value: Node): Node {
  while (
    value.type === "TSAsExpression" ||
    value.type === "TSSatisfiesExpression" ||
    value.type === "TSTypeAssertion" ||
    value.type === "TSNonNullExpression" ||
    value.type === "ParenthesizedExpression"
  )
    value = value.expression;
  return value;
}

export function literalOptions(value: Node | undefined, keys: string[]) {
  if (value) value = runtimeValue(value);
  if (value?.type !== "ObjectExpression") return null;
  const options = new Map<string, Node>();
  for (const prop of value.properties) {
    if (
      prop.type !== "ObjectProperty" ||
      prop.computed ||
      prop.shorthand ||
      prop.value.type === "AssignmentPattern" ||
      prop.value.type === "ArrayPattern" ||
      prop.value.type === "ObjectPattern" ||
      prop.value.type === "RestElement"
    )
      return null;
    const key =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "StringLiteral"
          ? prop.key.value
          : null;
    if (!key || !keys.includes(key) || options.has(key)) return null;
    options.set(key, runtimeValue(prop.value));
  }
  return options;
}

/** An inline type specifier does not introduce a runtime binding. */
export function singleRuntimeImport(decl: ImportDeclaration) {
  if (decl.importKind === "type") return null;
  const runtime = decl.specifiers.filter(
    (spec) => spec.type !== "ImportSpecifier" || spec.importKind !== "type",
  );
  return runtime.length === 1 ? runtime[0] : null;
}
