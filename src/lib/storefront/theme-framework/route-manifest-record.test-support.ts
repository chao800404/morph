/**
 * What the sandbox's bounded record read (`routeRecordReadCommand`) answers,
 * for tests that stand in for a container. Written out here, not built from
 * the production constants, so the frame the parser accepts is pinned by the
 * tests that use it.
 */
export type RouteRecordAnswer = Readonly<{ stdout: string; exitCode: number }>;

const frame = (kind: string, bytes: Uint8Array) =>
  `morph-route-record ${kind} ${bytes.length}\n${Buffer.from(bytes).toString("base64")}\nmorph-route-record-end\n`;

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
