// @vitest-environment node
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";
import { themePreviewBridgeEntrySource } from "./theme-preview-bridge-entry";

/**
 * A set-route for a page added after the frame's document was built, sent
 * before the page's route tree has been applied there: the author clicks the
 * new page's row while its preview is still being prepared.
 *
 * The frame's router has no route for the page. Navigating it there anyway
 * puts the frame's address on the new page's path, showing its not-found
 * page, and the in-place apply of the page's tree refuses a frame whose
 * address is the page being changed: the add then costs a full preview
 * recovery. A frame that stays where it is takes the tree in place, and the
 * set-route the editor sends after it opens the page.
 *
 * The bridge's routing code and its route-tree apply are run as written, cut
 * from the generated script; only the module import of the generated route
 * tree is the test's own. Route trees are the real router's, the version
 * this repository installs. The navigation is a stand-in that moves the
 * frame's address as a browser history does.
 */

const BRIDGE = themePreviewBridgeEntrySource();
const ORIGIN = "https://preview.morph.test";
const ROUTE_TREE_IMPORT = "await import(/* @vite-ignore */ path)";

type Posted = Record<string, unknown>;
type TreeAnswer = [
  unknown[],
  Record<string, string>,
  { id: string; fullPath: string; path?: string } | undefined,
];
type RealRouter = {
  getMatchedRoutes: (pathname: string) => TreeAnswer;
  routesByPath: Record<string, unknown>;
};

/** A Theme's route tree: Home, a page, and the pages added since. */
function themeRouteTree(added: string[] = []) {
  const rootRoute = createRootRoute({});
  const paths = ["/", "/about", ...added];
  return rootRoute.addChildren(
    paths.map((path) => createRoute({ getParentRoute: () => rootRoute, path })),
  );
}

function realRouter(routeTree: unknown) {
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  } as never) as unknown as RealRouter;
}

/** The frame: its address, its router, and the bridge code under test. */
function frame() {
  const location = {
    pathname: "/",
    search: "",
    origin: ORIGIN,
    href: `${ORIGIN}/`,
    assign: () => {
      throw new Error("a Client-only preview never loads another document");
    },
  };
  let real = realRouter(themeRouteTree());
  const router = {
    navigate: vi.fn(async ({ to }: { to: string }) => {
      location.pathname = to;
      location.href = `${ORIGIN}${to}`;
    }),
    getMatchedRoutes: (pathname: string) => real.getMatchedRoutes(pathname),
    update: vi.fn(({ routeTree }: { routeTree: unknown }) => {
      real = realRouter(routeTree);
    }),
    get routesByPath() {
      return real.routesByPath;
    },
    get state() {
      const pathname = location.pathname;
      const [, params, found] = real.getMatchedRoutes(pathname);
      const whole = found !== undefined && params["**"] === undefined;
      return {
        location: { pathname },
        matches: [
          whole
            ? { routeId: found.id, fullPath: found.fullPath, pathname }
            : { routeId: "__root__", fullPath: "/", pathname: "/" },
        ],
      };
    },
  };

  const routingStart = BRIDGE.indexOf("const documentNavigation =");
  const routingEnd = BRIDGE.indexOf("function clearSelectionAttributes");
  const treeStart = BRIDGE.indexOf("async function applyFixedPageRouteTree(");
  const treeEnd = BRIDGE.indexOf("function fixedPageHmrRefusal(");
  expect(routingStart, "the bridge's routing code").toBeGreaterThan(-1);
  expect(routingEnd).toBeGreaterThan(routingStart);
  expect(treeStart, "the bridge's route-tree apply").toBeGreaterThan(routingEnd);
  expect(treeEnd).toBeGreaterThan(treeStart);
  const treeApply = BRIDGE.slice(treeStart, treeEnd);
  expect(treeApply.split(ROUTE_TREE_IMPORT)).toHaveLength(2);

  const posted: Posted[] = [];
  const listen = () => {};
  const importRouteTree = vi.fn(async (_path: string) => ({
    routeTree: themeRouteTree(["/n"]),
  }));
  const build = new Function(
    "window",
    "document",
    "location",
    "sessionStorage",
    "console",
    "channel",
    "postPreviewToEditorMessage",
    "collectPreviewEditableNodes",
    "inlineEditor",
    "syncDragHandle",
    "drawOverlays",
    "restoreSelectedSection",
    "selectionEnabled",
    "withdrawAppliedPresentationAcks",
    "flushArrivedPresentationTokens",
    "importRouteTree",
    `let appliedRoutePath = null;
    const scheduleStructureReport = () => {};
    let selectedItem = null;
    let hoveredItem = null;
    let pendingStyleRevision = 1;
    ${BRIDGE.slice(routingStart, routingEnd)}
    ${treeApply.replace(ROUTE_TREE_IMPORT, "await importRouteTree(path)")}
    return { applyEditorRoute, applyFixedPageRouteTree };`,
  );
  const bridge = build(
    {
      __morphPreviewNavigation: undefined,
      __morphPreviewRouter: router,
      setTimeout: () => 0,
      addEventListener: listen,
    },
    { getElementById: () => null, addEventListener: listen },
    location,
    { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    { warn: () => {}, info: () => {} },
    { previewSession: "s1" },
    (message: Posted) => posted.push(message),
    () => [],
    { finish: () => {}, editingElement: () => null },
    () => {},
    () => {},
    () => {},
    false,
    () => {},
    () => {},
    importRouteTree,
  ) as {
    applyEditorRoute: (message: Posted) => void;
    applyFixedPageRouteTree: (
      fixedPage: { routePath: string; added: boolean },
      styleRevision: number,
    ) => Promise<void>;
  };

  /** The frame's answer to a set-route for `routePath`. */
  const setRoute = async (routePath: string, routeRequestId: number) => {
    bridge.applyEditorRoute({
      type: "morph:storefront-preview-set-route",
      templateId: "template-1",
      routePath,
      routeRequestId,
      navigationIntent: "author",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const answers = posted.filter(
      (message) =>
        message.type === "morph:storefront-preview-route-applied" &&
        message.routeRequestId === routeRequestId,
    );
    expect(answers).toHaveLength(1);
    return answers[0]!;
  };
  /** The in-place apply of the tree written for the added page. */
  const applyAddedPageTree = (routePath: string) =>
    bridge.applyFixedPageRouteTree({ routePath, added: true }, 1);

  return { location, router, setRoute, applyAddedPageTree, importRouteTree };
}

describe("a set-route for an added page, before its route tree is applied in the frame", () => {
  it("leaves the frame where it is and answers that the route is not in its tree", async () => {
    const { location, router, setRoute } = frame();

    const answer = await setRoute("/n", 7);

    expect(router.navigate).not.toHaveBeenCalled();
    expect(location.pathname).toBe("/");
    expect(answer).toEqual({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 7,
      routePath: "/",
      status: "applied",
      routeMatched: false,
    });
  });

  it("then takes the page's tree in place", async () => {
    const { router, setRoute, applyAddedPageTree, importRouteTree } = frame();
    await setRoute("/n", 7);

    await expect(applyAddedPageTree("/n")).resolves.toBeUndefined();

    expect(importRouteTree).toHaveBeenCalledOnce();
    expect(router.update).toHaveBeenCalledOnce();
    expect(Object.keys(router.routesByPath)).toContain("/n");
  });

  it("then opens the page on the set-route sent after the tree", async () => {
    const { location, router, setRoute, applyAddedPageTree } = frame();
    await setRoute("/n", 7);
    await applyAddedPageTree("/n");

    const answer = await setRoute("/n", 8);

    expect(router.navigate).toHaveBeenCalledOnce();
    expect(router.navigate).toHaveBeenCalledWith({ to: "/n", replace: true });
    expect(location.pathname).toBe("/n");
    expect(answer).toEqual({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 8,
      routePath: "/n",
      status: "applied",
    });
  });

  it("still navigates at once to a page its tree has", async () => {
    const { location, router, setRoute } = frame();

    const answer = await setRoute("/about", 7);

    expect(router.navigate).toHaveBeenCalledWith({ to: "/about", replace: true });
    expect(location.pathname).toBe("/about");
    expect(answer).toEqual({
      type: "morph:storefront-preview-route-applied",
      routeRequestId: 7,
      routePath: "/about",
      status: "applied",
    });
  });
});
