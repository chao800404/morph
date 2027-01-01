/**
 * The names an `.astro` frontmatter gives the tag of an element:
 * `const Tag = wide ? "div" : "span"`, `const { as: Tag = "h2" } = Astro.props`.
 * `<Tag>` is then an element of that file, as `<h2>` would be.
 *
 * Self-contained: its text is also put in the preview's Astro plugin.
 */
export function astroTextTagNames(body: unknown): string[] {
  type Any = Record<string, any>;
  const isTag = (node: Any | null | undefined): boolean => {
    if (!node) return false;
    if (/^TS(?:As|Satisfies|NonNull)Expression$|^ParenthesizedExpression$/.test(node.type)) {
      return isTag(node.expression);
    }
    if (node.type === "ConditionalExpression") {
      return isTag(node.consequent) && isTag(node.alternate);
    }
    // `as ?? "div"`: whoever gives another one gives a tag as well.
    if (node.type === "LogicalExpression" && node.operator !== "&&") {
      return isTag(node.right);
    }
    return (
      /^(?:String)?Literal$/.test(node.type) &&
      typeof node.value === "string" &&
      /^[a-z][a-z0-9-]*$/.test(node.value)
    );
  };
  const names: string[] = [];
  for (const statement of Array.isArray(body) ? (body as Any[]) : []) {
    if (!statement || statement.type !== "VariableDeclaration") continue;
    for (const { id, init } of statement.declarations as Any[]) {
      if (id.type === "Identifier" && isTag(init)) names.push(id.name);
      if (id.type !== "ObjectPattern") continue;
      for (const { value } of id.properties as Any[]) {
        if (
          value?.type === "AssignmentPattern" &&
          value.left.type === "Identifier" &&
          isTag(value.right)
        ) {
          names.push(value.left.name);
        }
      }
    }
  }
  return names.filter((name) => /^[A-Z]/.test(name));
}
