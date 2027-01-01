// @vitest-environment node
import { createMemoryHistory } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";
import { themePreviewBridgeEntrySource } from "./theme-preview-bridge-entry";

/**
 * The frame-follow guard on a Client-only preview.
 *
 * A Client-only preview runs the Theme's router on memory history: the
 * page's own address never moves, whatever page the router shows. The frame
 * navigation epoch has to count the navigations the router committed, so a
 * frame-follow set-route the editor sent for a page the frame has already
 * left (the frame went on, or back, before it arrived) is refused, as it is
 * under Full Start's browser history.
 *
 * The bridge's routing code is run as written, cut from the generated
 * script, with a real TanStack memory history under a stand-in router.
 */

const BRIDGE = themePreviewBridgeEntrySource();
const ORIGIN = "https://preview.morph.test";
/** The capability-scoped address a Client-only build is served from. */
const SERVED_PATH = "/preview-build/build-1/token-1/";
const QUERY = "?morph-preview-session=s1";

type Posted = Record<string, unknown>;

/**
 * A router on memory history, as the Client-only bootstrap creates one:
 * `navigate` commits to the history (pushing a new entry, or replacing the
 * current one with `replace: true`), and the state names what it shows.
 */
function memoryRouter(initial = "/") {
  const history = createMemoryHistory({ initialEntries: [initial] });
  const navigate = vi.fn(
    async ({ to, replace }: { to: string; replace?: boolean }) => {
      if (replace) history.replace(to);
      else history.push(to);
    },
  );
  return {
    history,
    navigate,
    get state() {
      const pathname = history.location.pathname;
      return {
        location: { pathname },
        matches: [{ fullPath: pathname, pathname }],
      };
    },
  };
}

function clientPreview(router: ReturnType<typeof memoryRouter>) {
  const start = BRIDGE.indexOf("const documentNavigation =");
  const end = BRIDGE.indexOf("function clearSelectionAttributes");
  expect(start, "the bridge's routing code").toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const source = BRIDGE.slice(start, end);

  const posted: Posted[] = [];
  const withdrawn: string[] = [];
  const location = {
    pathname: SERVED_PATH,
    search: QUERY,
    origin: ORIGIN,
    href: `${ORIGIN}${SERVED_PATH}${QUERY}`,
    assign: () => {
      throw new Error("a Client-only preview never loads another document");
    },
  };
  const listen = () => {};
  const window = {
    __morphPreviewNavigation: undefined,
    __morphPreviewRouter: router,
    setTimeout: () => 0,
    addEventListener: listen,
  };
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
    "postedTypes",
    `let appliedRoutePath = null;
    const scheduleStructureReport = () => {};
    let selectedItem = null;
    let hoveredItem = null;
    ${source}
    const navigations = [];
    viewportNavigation = () => navigations.push(frameNavigationEpoch);
    const structured = [];
    viewportStructurePosted = (epoch) =>
      structured.push({ epoch, after: postedTypes().at(-1) });
    return { applyEditorRoute, reportStructure, syncFrameNavigationEpoch, navigations, structured };`,
  );
  const bridge = build(
    window,
    { getElementById: () => null, addEventListener: listen },
    location,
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
    (route: string) => withdrawn.push(route),
    () => posted.map((message) => message.type),
  ) as {
    applyEditorRoute: (message: Posted) => void;
    reportStructure: () => void;
    navigations: number[];
    structured: { epoch: number; after: unknown }[];
    syncFrameNavigationEpoch: () => number;
  };
  const structures = () =>
    posted.filter(
      (message) => message.type === "morph:storefront-preview-structure",
    );
  const lastEpoch = () => {
    bridge.reportStructure();
    return structures().at(-1)!.frameNavigationEpoch as number;
  };
  const answers = () =>
    posted.filter(
      (message) => message.type === "morph:storefront-preview-route-applied",
    );
  return { ...bridge, posted, withdrawn, structures, lastEpoch, answers };
}

const setRoute = (
  routePath: string,
  routeRequestId: number,
  intent: "author" | "frame-follow",
  followEpoch?: number,
) => ({
  type: "morph:storefront-preview-set-route",
  templateId: "template-1",
  routePath,
  routeRequestId,
  navigationIntent: intent,
  ...(followEpoch === undefined ? {} : { followEpoch }),
});

/** Lets the bridge's navigate-then-report chain run to its answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The page the editor opened on, sent by the editor as the author's page. */
async function openedOn(routePath: string) {
  const router = memoryRouter("/");
  const page = clientPreview(router);
  page.reportStructure();
  page.applyEditorRoute(setRoute(routePath, 1, "author"));
  await settle();
  expect(router.history.location.pathname).toBe(routePath);
  return { router, page };
}

describe("a Client-only preview (memory history) counting frame navigations", () => {
  it("refuses a frame-follow set-route for a page the frame went back from before it arrived", async () => {
    const { router, page } = await openedOn("/home");

    // A link inside the frame: the Theme's router commits /detail.
    await router.navigate({ to: "/detail" });
    const followedEpoch = page.lastEpoch();
    // The editor follows; its set-route is on its way when the frame goes
    // back by its own history.
    const follow = setRoute("/detail", 2, "frame-follow", followedEpoch);
    router.history.back();
    expect(router.history.location.pathname).toBe("/home");

    page.applyEditorRoute(follow);
    await settle();

    expect(
      router.history.location.pathname,
      "the frame stays where it went",
    ).toBe("/home");
    expect(
      router.navigate.mock.calls.filter(
        ([options]) => options.to === "/detail",
      ),
      "only the frame's own link went to /detail",
    ).toHaveLength(1);
    expect(page.answers().at(-1)).toMatchObject({
      routeRequestId: 2,
      routePath: "/home",
      status: "superseded",
    });
  });

  it("applies a frame-follow set-route that names the navigation the frame is still on", async () => {
    const { router, page } = await openedOn("/home");
    await router.navigate({ to: "/detail" });
    const epoch = page.lastEpoch();

    page.applyEditorRoute(setRoute("/detail", 2, "frame-follow", epoch));
    await settle();

    expect(router.history.location.pathname).toBe("/detail");
    expect(page.answers().at(-1)).toMatchObject({
      routeRequestId: 2,
      routePath: "/detail",
      status: "applied",
    });
  });

  it("advances the epoch exactly once for one navigation the router committed", async () => {
    const { router, page } = await openedOn("/home");
    const before = page.lastEpoch();
    const withdrawalsBefore = page.withdrawn.length;

    await router.navigate({ to: "/detail" });

    expect(page.lastEpoch()).toBe(before + 1);
    expect(page.withdrawn.slice(withdrawalsBefore)).toEqual(["/detail"]);

    router.history.back();
    expect(page.lastEpoch()).toBe(before + 2);
    router.history.forward();
    expect(page.lastEpoch()).toBe(before + 3);
    expect(page.navigations.slice(-3)).toEqual([before+1, before+2, before+3]);
    expect(page.withdrawn.slice(withdrawalsBefore)).toEqual([
      "/detail",
      "/home",
      "/detail",
    ]);
  });

  it("tells the viewport frame each structure it posted, after posting it, with its epoch", async () => {
    const { router, page } = await openedOn("/home");
    const before = page.lastEpoch();
    await router.navigate({ to: "/detail" });
    page.reportStructure();
    expect(page.structured.at(-1)).toEqual({
      epoch: before + 1,
      after: "morph:storefront-preview-structure",
    });
  });

  it("does not advance for repeated structure reports, renders or the editor's echo of the page on screen", async () => {
    const { router, page } = await openedOn("/home");
    await router.navigate({ to: "/detail" });
    const epoch = page.lastEpoch();
    const withdrawals = page.withdrawn.length;

    // Repeated structure reports and syncs.
    page.reportStructure();
    page.reportStructure();
    page.syncFrameNavigationEpoch();
    // A render that commits no navigation: the router re-reads the same
    // location (a content refresh), which history subscribers hear as a
    // replace of the entry on screen.
    router.history.replace("/detail");
    // The editor's answer to the frame's move: a set-route for the page the
    // frame is already on.
    page.applyEditorRoute(setRoute("/detail", 2, "frame-follow", epoch));
    await settle();

    expect(page.lastEpoch()).toBe(epoch);
    expect(page.withdrawn).toHaveLength(withdrawals);
    expect(page.answers().at(-1)).toMatchObject({
      routeRequestId: 2,
      status: "applied",
    });
  });

  it("takes up the router without counting a navigation: the served address is not a page", () => {
    const router = memoryRouter("/");
    const page = clientPreview(router);

    expect(page.lastEpoch()).toBe(0);
    expect(page.lastEpoch()).toBe(0);
    expect(page.withdrawn).toEqual([]);
  });

  it("still takes the author's page selection after any number of frame navigations", async () => {
    const { router, page } = await openedOn("/home");
    await router.navigate({ to: "/detail" });
    router.history.back();
    await router.navigate({ to: "/other" });

    page.applyEditorRoute(setRoute("/home", 5, "author"));
    await settle();

    expect(router.history.location.pathname).toBe("/home");
    expect(page.answers().at(-1)).toMatchObject({
      routeRequestId: 5,
      routePath: "/home",
      status: "applied",
    });
  });

  /**
   * The editor followed the frame to /detail; the frame went back Home by
   * itself before that request arrived, and the author's pick of /detail
   * replaced it. Either arrival order leaves the frame on the page picked.
   */
  describe("a stale frame-follow beside the author's pick that replaced it", () => {
    async function followThenBack() {
      const opened = await openedOn("/home");
      await opened.router.navigate({ to: "/detail" });
      const follow = setRoute(
        "/detail",
        2,
        "frame-follow",
        opened.page.lastEpoch(),
      );
      opened.router.history.back();
      expect(opened.router.history.location.pathname).toBe("/home");
      return { ...opened, follow, pick: setRoute("/detail", 3, "author") };
    }

    it("the stale request first: refused, then the pick is taken", async () => {
      const { router, page, follow, pick } = await followThenBack();
      page.applyEditorRoute(follow);
      await settle();
      expect(router.history.location.pathname).toBe("/home");
      expect(page.answers().at(-1)).toMatchObject({
        routeRequestId: 2,
        routePath: "/home",
        status: "superseded",
      });

      page.applyEditorRoute(pick);
      await settle();
      expect(router.history.location.pathname).toBe("/detail");
      expect(page.answers().at(-1)).toMatchObject({
        routeRequestId: 3,
        routePath: "/detail",
        status: "applied",
      });
    });

    it("the stale request late, after the pick: refused, and the frame stays on the page picked", async () => {
      const { router, page, follow, pick } = await followThenBack();
      page.applyEditorRoute(pick);
      await settle();
      expect(router.history.location.pathname).toBe("/detail");
      const navigations = router.navigate.mock.calls.length;

      page.applyEditorRoute(follow);
      await settle();
      expect(router.history.location.pathname).toBe("/detail");
      expect(router.navigate.mock.calls.length).toBe(navigations);
      expect(page.answers().at(-1)).toMatchObject({
        routeRequestId: 2,
        routePath: "/detail",
        status: "superseded",
      });
    });
  });

  /**
   * TanStack Router subscribes to its history before the bridge does: on a
   * navigation it takes up the new location at once, and its matches follow
   * only once the route has loaded. In between, the leaf match still names
   * the page being left. Once they are in, it reports the navigation
   * resolved.
   */
  function routerWithLateMatches(initial = "/") {
    const history = createMemoryHistory({ initialEntries: [initial] });
    let location = { pathname: initial };
    let matched = initial;
    const resolved: Array<() => void> = [];
    history.subscribe(() => {
      location = { pathname: history.location.pathname };
      const arriving = history.location.pathname;
      queueMicrotask(() => {
        matched = arriving;
        resolved.forEach((listener) => listener());
      });
    });
    return {
      history,
      navigate: vi.fn(async ({ to }: { to: string }) => {
        history.push(to);
      }),
      subscribe: (event: string, listener: () => void) => {
        if (event === "onResolved") resolved.push(listener);
        return () => {};
      },
      get state() {
        return {
          location,
          matches: [{ fullPath: matched, pathname: matched }],
        };
      },
    };
  }

  it("withdraws for the page arrived at, never for the page the router's matches still show", async () => {
    const router = routerWithLateMatches("/");
    const page = clientPreview(router);
    page.reportStructure();
    page.applyEditorRoute(setRoute("/home", 1, "author"));
    await settle();
    expect(page.withdrawn).toEqual(["/home"]);

    await router.navigate({ to: "/other" });
    await settle();

    expect(page.withdrawn).toEqual(["/home", "/other"]);
  });
});

describe("a set-route from the editor and the frame's history", () => {
  // Full Start shares one browser history between the editor and the frame.
  // A set-route that pushed a frame entry made the author's single Back pop
  // only that frame entry, leaving the editor's own address where it was; a
  // Back before route-applied then left frame-follow blocked for good
  // (#534 CI, selection-field-frame-navigated.spec.ts). The editor's move is
  // already in the editor's address, so the frame replaces its entry.
  it("navigates the frame without adding a history entry", async () => {
    const router = memoryRouter("/");
    const page = clientPreview(router);
    page.reportStructure();
    const before = router.history.length;

    page.applyEditorRoute(setRoute("/home", 1, "author"));
    await settle();
    page.applyEditorRoute(setRoute("/detail", 2, "author"));
    await settle();

    expect(router.history.location.pathname).toBe("/detail");
    expect(router.history.length, "no entry added by the editor's moves").toBe(
      before,
    );
    for (const [options] of router.navigate.mock.calls) {
      expect(options).toMatchObject({ replace: true });
    }
  });

  it("leaves a link the author follows inside the frame as its own entry", async () => {
    const { router } = await openedOn("/home");
    const before = router.history.length;
    // The Theme's own link: a push, Back returns to /home.
    await router.navigate({ to: "/detail" });
    expect(router.history.length).toBe(before + 1);
    router.history.back();
    expect(router.history.location.pathname).toBe("/home");
  });
});
