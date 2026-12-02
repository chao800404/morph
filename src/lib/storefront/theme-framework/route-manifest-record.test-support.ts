/**
 * What the sandbox's bounded record read (`routeRecordReadCommand`) answers,
 * for tests that stand in for a container. Written out here, not built from
 * the production constants, so the frame the parser accepts is pinned by the
 * tests that use it.
 */
export type RouteRecordAnswer = Readonly<{ stdout: string; exitCode: number }>;

/**
 * A command's stdout as the Sandbox SDK's `exec` hands it back. The
 * container (`@cloudflare/sandbox` 0.12.14, sandbox-container/src/session.ts,
 * `parseLogFile`) records the output line by line and joins the lines with
 * a newline again, so the last line's own newline is gone: what the script
 * printed as `...end\n` arrives as `...end`. Every answer a fake container
 * gives below has been through this, because every real one has.
 */
export function asSandboxExecReturns(printed: string): string {
  const lines = printed.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}

/** What the script prints, byte for byte. */
export const routeRecordFramePrinted = (kind: string, bytes: Uint8Array) =>
  `morph-route-record ${kind} ${bytes.length}\n${Buffer.from(bytes).toString("base64")}\nmorph-route-record-end\n`;

const frame = (kind: string, bytes: Uint8Array) =>
  asSandboxExecReturns(routeRecordFramePrinted(kind, bytes));

/** A record read whole: exit 0 and the complete frame. */
export function routeRecordTextAnswer(text: string): RouteRecordAnswer {
  return { stdout: frame("text", new TextEncoder().encode(text)), exitCode: 0 };
}

/** Something at the path that is not a record to read: its kind, exit 3. */
export function routeRecordKindAnswer(
  kind: "absent" | "symlink" | "not-regular" | "too-large",
): RouteRecordAnswer {
  return { stdout: frame(kind, new Uint8Array()), exitCode: 3 };
}

/** The answer for whatever a fake container holds at the path. */
export function routeRecordAnswerFor(
  text: string | null | undefined,
): RouteRecordAnswer {
  if (text === null || text === undefined)
    return routeRecordKindAnswer("absent");
  return new TextEncoder().encode(text).length > 256 * 1024
    ? routeRecordKindAnswer("too-large")
    : routeRecordTextAnswer(text);
}
