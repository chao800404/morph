import type { Node } from "@babel/types";

export function literalOptions(value: Node | undefined, keys: string[]) {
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
    options.set(key, prop.value);
  }
  return options;
}
