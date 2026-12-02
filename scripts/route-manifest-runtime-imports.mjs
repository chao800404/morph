/**
 * The bundled route manifest runtime runs inside a Theme workspace, where
 * nothing of Morph's resolves: every import that survives bundling must be a
 * Node builtin. Returns the module names of the imports that are not.
 */
export function foreignRuntimeImports(source) {
  return [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)]
    .map((match) => match[1])
    .filter((name) => !name.startsWith("node:"));
}
