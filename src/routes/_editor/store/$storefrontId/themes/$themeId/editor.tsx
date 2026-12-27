import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";
import { Button } from "@/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  useBlocker,
  useRouterState,
} from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import { classifyEditorNavigation } from "@/lib/storefront/editor/editor-leave-guard";
import {
  resolveEditorRouteView,
  type ThemeReadFailure,
} from "@/lib/storefront/editor/editor-read-lock";
import { VisualEditorPending } from "../../../../-components/visual-editor-pending";
import {
  VisualEditorShell,
  type EditorNavigationGuard,
} from "../../../../-components/visual-editor-shell";
import {
  editorRouteSearchOptions,
  editorSearchUpdate,
  useNormalizedEditorSearch,
} from "../../../../-components/editor-route-search";
import { storefrontThemeFileQueries } from "../../../../-queries/storefront-theme-files.queries";
import { storefrontThemeQueries } from "../../../../-queries/storefront-theme.queries";
import { themePreviewServerQueries } from "../../../../-queries/theme-preview-server.queries";
import { wakeThemePreviewServer } from "@/server/storefront/storefront-theme-preview-server.serverFn";

export const Route = createFileRoute(
  "/_editor/store/$storefrontId/themes/$themeId/editor",
)({
  // The search schema and middlewares: see `editorRouteSearchOptions`.
  ...editorRouteSearchOptions,
  // Keep the parent session guard on the server. On direct navigation send
  // VisualEditorPending immediately, then run the ordered reads in the browser.
  ssr: false,
  loader: async ({ context, params, cause }) => {
    const detailQuery = storefrontThemeQueries.detail(
      params.storefrontId,
      params.themeId,
    );
    const filesQuery = storefrontThemeFileQueries.tree(
      params.storefrontId,
      params.themeId,
    );

    // Its container takes longest to come up, so it does not wait for the
    // reads below. Not for a preload, nor when an open editor loads again.
    if (cause === "enter") {
      void wakeThemePreviewServer({ data: params }).catch(() => undefined);
    }

    // Context may initialise an empty Starter workspace with OCC. The file
    // tree must still be read after that settles.
    const detailPromise = context.queryClient.ensureQueryData(detailQuery);

    // Already-initialized Themes (every Astro Theme and every Start Theme
    // that already has files) start their Live Preview in parallel with
    // `detailQuery` instead of waiting for its round-trip. An empty
    // uninitialized Starter returns `PREVIEW_STARTER_INITIALIZING` without
    // touching a container and retries once after `detailPromise` settles.
    if (cause === "enter") {
      void context.queryClient.prefetchQuery(
        themePreviewServerQueries.forTheme(
          params.storefrontId,
          params.themeId,
          {
            waitForStarterInit: () => detailPromise,
          },
        ),
      );
    }

    const detail = await detailPromise;
    await context.queryClient.fetchQuery(filesQuery).catch(() => undefined);
    return detail;
  },
  pendingMs: 0,
  pendingMinMs: 250,
  pendingComponent: VisualEditorPending,
  component: VisualEditorRoute,
});

function VisualEditorRoute() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const routeContext = Route.useRouteContext();
  const query = useQuery(
    storefrontThemeQueries.detail(params.storefrontId, params.themeId),
  );
  const handleSearchChange = useCallback(
    (next: Partial<StorefrontThemeEditorSearch>) =>
      void navigate({
        search: editorSearchUpdate(next),
        replace: true,
      }),
    [navigate],
  );
  // Where the router is going rather than where it has loaded: `search` keeps
  // the old location until the new one's `beforeLoad` and loader finish, and
  // the router moves this back itself if that navigation fails or is replaced.
  // Leaving the editor, or switching to another page, first sends the edits
  // still waiting out their debounce; the shell decides when it may go (see
  // `createEditorLeaveGuard`). Reloading or closing the tab is the shell's own
  // `beforeunload`, which can only warn.
  const navigationGuardRef = useRef<EditorNavigationGuard | null>(null);
  const shouldBlockNavigation = useCallback(
    ({
      current,
      next,
    }: {
      current: { pathname: string; search: unknown };
      next: { pathname: string; search: unknown };
    }) => {
      const navigation = {
        current: {
          pathname: current.pathname,
          search: (current.search ?? {}) as Record<string, unknown>,
        },
        next: {
          pathname: next.pathname,
          search: (next.search ?? {}) as Record<string, unknown>,
        },
      };
      const kind = classifyEditorNavigation(
        navigation.current,
        navigation.next,
      );
      if (!kind) return false;
      return navigationGuardRef.current?.(kind, navigation) ?? false;
    },
    [],
  );
  useBlocker({
    shouldBlockFn: shouldBlockNavigation,
    enableBeforeUnload: false,
  });
  const navigatingRoutePath = useRouterState({
    select: (state) => {
      const routePath = (state.location.search as { routePath?: unknown })
        .routePath;
      return typeof routePath === "string" && routePath ? routePath : "/";
    },
  });

  // The data last read for this Theme. Once there is some, a read that fails
  // must not take the editor away: the author's unsaved work goes with it.
  // See `resolveEditorRouteView`.
  const themeKey = `${params.storefrontId}/${params.themeId}`;
  const lastLoaded = useRef<{
    key: string;
    context: Parameters<typeof VisualEditorShell>[0]["context"];
  } | null>(null);
  if (query.data?.success) {
    lastLoaded.current = { key: themeKey, context: query.data.data };
  }
  const view = resolveEditorRouteView(
    query,
    lastLoaded.current?.key === themeKey ? lastLoaded.current.context : null,
  );

  if (query.isPending) return <VisualEditorPending />;

  if (view.kind === "ready") {
    return (
      <ReadyVisualEditorRoute
        context={view.context}
        search={search}
        onSearchChange={handleSearchChange}
        navigatingRoutePath={navigatingRoutePath}
        navigationGuardRef={navigationGuardRef}
        currentUser={routeContext?.session?.user}
        themeRead={view.themeRead}
        themeReadSentUnder={view.sentUnder}
        onRetryThemeRead={() => void query.refetch()}
      />
    );
  }

  if (query.isError || !query.data) {
    return (
      <div className="flex h-svh items-center justify-center p-6">
        <div className="max-w-md rounded-lg border bg-component p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">Theme editor unavailable</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            The editor request failed. Retry after checking the Theme source or
            server diagnostic.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }

  // Never loaded: nothing to keep, so the failure is the page.
  return (
    <div className="flex h-svh items-center justify-center p-6">
      <div className="max-w-md rounded-lg border bg-component p-6 text-center shadow-sm">
        <h1 className="text-lg font-semibold">Theme editor unavailable</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {query.data.success ? null : query.data.message}
        </p>
      </div>
    </div>
  );
}

function ReadyVisualEditorRoute({
  context,
  search,
  onSearchChange,
  navigatingRoutePath,
  navigationGuardRef,
  currentUser,
  themeRead,
  themeReadSentUnder,
  onRetryThemeRead,
}: {
  context: Parameters<typeof VisualEditorShell>[0]["context"];
  search: StorefrontThemeEditorSearch;
  onSearchChange: (next: Partial<StorefrontThemeEditorSearch>) => void;
  navigatingRoutePath: string;
  navigationGuardRef: React.MutableRefObject<EditorNavigationGuard | null>;
  currentUser: Parameters<typeof VisualEditorShell>[0]["currentUser"];
  themeRead: ThemeReadFailure | null;
  themeReadSentUnder: number | undefined;
  onRetryThemeRead: () => void;
}) {
  const normalizedSearch = useNormalizedEditorSearch(
    context,
    search,
    onSearchChange,
  );

  return (
    <VisualEditorShell
      context={context}
      search={normalizedSearch}
      onSearchChange={onSearchChange}
      navigatingRoutePath={navigatingRoutePath}
      navigationGuardRef={navigationGuardRef}
      currentUser={currentUser}
      themeRead={themeRead}
      themeReadSentUnder={themeReadSentUnder}
      onRetryThemeRead={onRetryThemeRead}
    />
  );
}
