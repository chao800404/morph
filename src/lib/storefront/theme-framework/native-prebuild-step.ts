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
