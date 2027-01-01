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
 * The answer to a set-route for a page the frame's router has no route for.
 *
 * A document built before a page was added is asked to open it. Its router
 * matches nothing, shows its not-found page under the root route, and the
 * leaf the bridge reads names `/`: the answer said `/`, applied, as if the
 * frame had gone Home. The answer still says where the frame is, as an
 * editor that knows no better reads it, and now also says the route asked
 * for is not in the router's route tree (`routeMatched: false`).
 *
 * The bridge's routing code is run as written, cut from the generated
 * script. The route tree is the real router's, the version this repository
 * installs; the navigation is a stand-in that lands where that router does,
 * on the root, for a path its tree lacks.
 */

const BRIDGE = themePreviewBridgeEntrySource();
const ORIGIN = "https://preview.morph.test";
const SERVED_PATH = "/preview-build/build-1/token-1/";
const QUERY = "?morph-preview-session=s1";

type Posted = Record<string, unknown>;
type TreeAnswer = [
  unknown[],
  Record<string, string>,
  { id: string; fullPath: string; path?: string } | undefined,
];

/** The route tree of a Theme with Home, a page, a section and a product. */
function themeRouteTree() {
  const rootRoute = createRootRoute({});
  const home = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const about = createRoute({ getParentRoute: () => rootRoute, path: "/about" });
  const product = createRoute({
    getParentRoute: () => rootRoute,
    path: "/products/$slug",
  });
  const real = createRouter({
    routeTree: rootRoute.addChildren([home, about, product]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  } as never) as unknown as {
    getMatchedRoutes: (pathname: string) => TreeAnswer;
  };
  return (pathname: string) => real.getMatchedRoutes(pathname);
}

/**
 * A router that commits a navigation to memory history and shows the leaf
 * its route tree matches for the whole path; for any other path, the root,
 * whose pattern reads `/`.
 */
function router(
  getMatchedRoutes: ((pathname: string) => unknown) | undefined,
  tree = themeRouteTree(),
) {
  const history = createMemoryHistory({ initialEntries: ["/"] });
  return {
    history,
    navigate: vi.fn(async ({ to }: { to: string }) => {
      history.replace(to);
    }),
    ...(getMatchedRoutes ? { getMatchedRoutes } : {}),
    get state() {
      const pathname = history.location.pathname;
      const [, params, found] = tree(pathname);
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
}

function preview(handed: ReturnType<typeof router>) {
  const start = BRIDGE.indexOf("const documentNavigation =");
  const end = BRIDGE.indexOf("function clearSelectionAttributes");
  expect(start, "the bridge's routing code").toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const posted: Posted[] = [];
  const listen = () => {};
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
    `let appliedRoutePath = null;
    const scheduleStructureReport = () => {};
    let selectedItem = null;
    let hoveredItem = null;
    ${BRIDGE.slice(start, end)}
    return { applyEditorRoute };`,
  );
  const bridge = build(
    {
      __morphPreviewNavigation: undefined,
      __morphPreviewRouter: handed,
      setTimeout: () => 0,
      addEventListener: listen,
    },
    { getElementById: () => null, addEventListener: listen },
    {
      pathname: SERVED_PATH,
      search: QUERY,
      origin: ORIGIN,
      href: `${ORIGIN}${SERVED_PATH}${QUERY}`,
      assign: () => {
        throw new Error("a Client-only preview never loads another document");
      },
    },
    { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    { warn: () => {} },
    { previewSession: "s1" },
    (message: Posted) => posted.push(message),
    () => [],
    { finish: () => {} },
    () => {},
    () => {},
    () => {},
    false,
    () => {},
    () => {},
  ) as { applyEditorRoute: (message: Posted) => void };
  /** The frame's answer to a set-route for `routePath`. */
  return async (routePath: string) => {
    bridge.applyEditorRoute({
      type: "morph:storefront-preview-set-route",
      templateId: "template-1",
      routePath,
      routeRequestId: 7,
      navigationIntent: "author",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const answers = posted.filter(
      (message) => message.type === "morph:storefront-preview-route-applied",
    );
    expect(answers).toHaveLength(1);
    return answers[0]!;
  };
}

describe("a set-route for a page the frame's router may not have", () => {
  it.each([
    ["a page added after the document was built", "/n"],
    ["a path under a page that has no such child", "/about/extra"],
    ["a dynamic route's parent, which is no page", "/products"],
  ])(
    "answers where it is, and that the route asked for is not in its tree: %s",
    async (_label, routePath) => {
      const tree = themeRouteTree();
      const answer = await preview(router(tree))(routePath);
      expect(answer).toEqual({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 7,
        routePath: "/",
        status: "applied",
        routeMatched: false,
      });
    },
  );

  it.each([
    ["Home", "/", "/"],
    ["a page", "/about", "/about"],
    ["a page spelled with a trailing slash", "/about/", "/about"],
    ["a dynamic route's page", "/products/hat", "/products/$slug"],
    // A page whose loader then says not found is still a route of the tree.
    ["a dynamic route's page that may not exist", "/products/gone", "/products/$slug"],
    ["a dynamic route's own pattern", "/products/$slug", "/products/$slug"],
  ])(
    "says nothing more for a route its tree has: %s",
    async (_label, routePath, pattern) => {
      const answer = await preview(router(themeRouteTree()))(routePath);
      expect(answer).toEqual({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 7,
        routePath: pattern,
        status: "applied",
      });
    },
  );

  it.each([
    ["has no route tree to ask", undefined],
    [
      "throws when asked",
      () => {
        throw new Error("the router refused");
      },
    ],
    ["answers something else than its tuple", () => ({ foundRoute: undefined })],
  ])(
    "says nothing more, as before, for a router that %s",
    async (_label, getMatchedRoutes) => {
      const answer = await preview(router(getMatchedRoutes))("/n");
      expect(answer).toEqual({
        type: "morph:storefront-preview-route-applied",
        routeRequestId: 7,
        routePath: "/",
        status: "applied",
      });
    },
  );
});
