import { queryOptions } from "@tanstack/react-query";
import { PREVIEW_STARTER_INITIALIZING_ERROR } from "@/lib/storefront/editor/preview-serving";
import { startThemePreviewServer } from "@/server/storefront/storefront-theme-preview-server.serverFn";

/**
 * Says how long each stage of starting a preview took.
 *
 * Both transports measure this — `workspaceMs`, `workspaceMaterializeMs`,
 * `viteReadyMs` and the rest — and the sandbox server's own comment says why:
 * "returned stage timings make local and deployed latency measurable". The
 * server function has always returned them beside `readyMs`. Nothing read them,
 * so a preview that takes eight seconds in a container was one number with no
 * breakdown, and the only way to ask which stage was slow was to add logging to
 * find out — every time.
 *
 * Logged rather than surfaced in the UI because the audience is whoever is
 * looking at a slow start: in development that is a terminal, in a deployed
 * editor it is the browser console, and for the end-to-end suite it is
 * `page.on("console")`, which reads it without coupling to how the reply was
 * encoded. That coupling is not hypothetical — TanStack Start serialises server
 * function replies with seroval, so reading `timings` off the response body is
 * not property access, and a test that tried returned nothing at all.
 *
 * Once per editor and Theme, because the query is asked once and never
 * refetched. Entries are iterated rather than named so a new stage appears here
 * the moment it is measured.
 */
function reportPreviewServerTimings(
  result: Awaited<ReturnType<typeof startThemePreviewServer>>,
): void {
  if (!result.success) return;
  const { readyMs, timings, kind, attemptId } = result.data;
  // Three kinds of number, kept apart, because they answer different questions:
  // a count of calls, a cumulative total that may exceed wall time when calls
  // overlap, and a stage that is wall time. A first version suffixed every
  // number with `ms`, which reported 45 filesystem writes as 45 milliseconds —
  // a log that labels its own numbers wrongly is worse than one that omits them.
  // Grouped by the name rather than by a list, so a newly measured stage appears
  // here the moment it exists.
  const numbers = Object.entries(timings ?? {}).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  );
  const format = (entries: [string, number][]) =>
    entries
      .map(([name, value]) => `${name}=${value}${name.endsWith("Ms") ? "ms" : ""}`)
      .join(" ");
  const counts = numbers.filter(([name]) => name.endsWith("Calls"));
  const cumulative = numbers.filter(([name]) => name.endsWith("CumulativeMs"));
  const stages = numbers.filter(
    ([name]) => !name.endsWith("Calls") && !name.endsWith("CumulativeMs"),
  );
  // A reused start reports zeroes because nothing was started, which is not the
  // same fact as a start that was instant. Said out loud rather than left to be
  // inferred from a zero.
  const reuse = timings?.reusedProcess
    ? "reusedProcess"
    : timings?.workspaceReused
      ? "workspaceReused"
      : "";
  const parts = [
    `transport=${kind}`,
    // Matches the server's `[preview-observe] start` line for this attempt.
    attemptId ? `attempt=${attemptId}` : "",
    reuse ? `reuse=${reuse}` : "",
    stages.length ? `stages: ${format(stages)}` : "",
    cumulative.length ? `cumulative, may exceed wall: ${format(cumulative)}` : "",
    counts.length ? `counts: ${format(counts)}` : "",
  ].filter(Boolean);
  console.log(`[preview-server] ready in ${readyMs}ms | ${parts.join(" | ")}`);
}

/**
 * The dev server a Theme's Live Preview is served from.
 *
 * Always asked, because the answer is the server's to give. It resolves the
 * preview host before touching a container, so a deployment that has not
 * configured one refuses immediately and costs nothing — and the editor is
 * not left holding a second switch that has to agree with the first. Two of
 * them is how this came to look enabled while showing the old preview.
 *
 * Asked once per editor and Theme, and never retried on its own: starting one
 * runs a container, so a failing start that retried in the background would
 * keep doing that while the author works in a preview already showing them
 * something. It stays fresh indefinitely for the same reason — the container
 * is reattached by id, so asking again would only re-answer a question whose
 * answer has not changed.
 */
export const themePreviewServerQueries = {
  all: () => ["theme-preview-server"] as const,
  forTheme: (
    storefrontId: string,
    themeId: string,
    options?: Readonly<{
      waitForStarterInit?: () => Promise<
        { success: boolean } | null | undefined
      >;
    }>,
  ) =>
    queryOptions({
      queryKey: [...themePreviewServerQueries.all(), storefrontId, themeId],
      queryFn: async () => {
        const waitForStarterInit = options?.waitForStarterInit;
        if (waitForStarterInit) {
          const initial = await startThemePreviewServer({
            data: {
              storefrontId,
              themeId,
              deferIfStarterUninitialized: true,
            },
          });
          if (
            !initial.success &&
            initial.error === PREVIEW_STARTER_INITIALIZING_ERROR
          ) {
            const detail = await waitForStarterInit().catch(() => undefined);
            if (!detail?.success) {
              return initial;
            }
            const retried = await startThemePreviewServer({
              data: { storefrontId, themeId },
            });
            reportPreviewServerTimings(retried);
            return retried;
          }
          reportPreviewServerTimings(initial);
          return initial;
        }
        const result = await startThemePreviewServer({
          data: { storefrontId, themeId },
        });
        reportPreviewServerTimings(result);
        return result;
      },
      retry: false,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    }),
};
