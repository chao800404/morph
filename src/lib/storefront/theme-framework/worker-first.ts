// Cloudflare's positive, literal directory rules. Other routing forms
// must stay refused until Core and both preview paths agree on them.
export function isWorkerFirstList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    value.every(
      (path) =>
        typeof path === "string" &&
        path.startsWith("/") &&
        path.endsWith("/*") &&
        path
          .slice(1, -2)
          .split("/")
          .every(
            (part) =>
              /^[a-zA-Z0-9_.~-]+$/.test(part) && part !== "." && part !== "..",
          ),
    )
  );
}

export function workerFirst(
  rules: readonly string[] | undefined,
  pathname: string,
): boolean {
  if (!rules) return false;
  // Include encoded spellings that Core's asset lookup would normalize.
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  return rules.some((rule) => decoded.startsWith(rule.slice(0, -1)));
}
