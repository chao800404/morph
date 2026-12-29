/**
 * One step a site's build runs before its framework's own command, already
 * checked and named by kind: a runner builds each command itself and never
 * passes the project's text to a shell.
 */
export type NativePrebuildStep =
  | Readonly<{ kind: "script"; path: string }>
  | Readonly<{ kind: "clean"; path: "dist" | ".astro" }>
  | Readonly<{ kind: "sync" }>
  | Readonly<{ kind: "check"; tool: "astro" | "tsc" }>;

/** Literal argv, never shell text. The framework command stays platform-owned. */
export type AuthorStep = readonly [string, ...string[]];
export type AuthorSteps = Readonly<{
  before: readonly AuthorStep[];
  after: readonly AuthorStep[];
}>;

/** Reject paths, switches and shell syntax that could replace the executable. */
export function authorExecutable(step: AuthorStep, modules: string, node: string, bun: string): string {
  const [name] = step;
  if (name === "node") return node;
  if (name === "bun") return bun;
  if (!/^[a-zA-Z0-9_][\w.-]*$/.test(name)) throw new Error("Invalid build executable");
  return modules + "/.bin/" + name;
}
