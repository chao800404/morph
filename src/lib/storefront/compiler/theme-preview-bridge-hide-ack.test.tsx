// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import * as React from "react";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Await,
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  defer,
  notFound,
} from "@tanstack/react-router";
import { previewSectionSelector } from "@/lib/storefront/editor/preview-dom";
import { themePreviewBridgeEntrySource } from "./theme-preview-bridge-entry";
import { themeSectionGateSource } from "./theme-section-gate";

/**
 * M3 Hide approach E: when the bridge may acknowledge a Hide.
 *
 * A hidden section is one Morph's compiled guard does not render. A section
 * still in the DOM under a `hidden` attribute, or marked
 * `data-morph-section-hidden`, still rendered (with its stored values or its
 * defaults) and only looks hidden on the canvas; the published site would
 * show it. So only its absence acknowledges a Hide.
 *
 * The bridge's check is run as written, cut from the generated script.
 */

// jsdom has no CSS.escape, which the bridge's selector uses in a browser.
const cssGlobal = globalThis as { CSS?: { escape?: (value: string) => string } };
cssGlobal.CSS ??= {};
cssGlobal.CSS.escape ??= (value: string) => value.replace(/["\\]/g, "\\$&");

const BRIDGE = themePreviewBridgeEntrySource();
const start = BRIDGE.indexOf("function isSectionPresentationCommitted");
const end = BRIDGE.indexOf("function flushPendingPresentationTokens");
const committed = new Function(
  "previewSectionSelector",
  "document",
  "window",
  `${BRIDGE.slice(start, end)}\nreturn isSectionPresentationCommitted;`,
)(previewSectionSelector, document, window) as (
  sectionId: string,
  enabled: boolean,
) => boolean;

const page = (html: string) => {
  document.body.innerHTML = html;
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  routeContext.current = undefined;
  // What the gates reported belongs to one document.
  const holder = window as unknown as Record<string, unknown>;
  delete holder.__morphSectionGateCommits;
  delete holder.__morphSectionGateSlots;
  delete holder.__morphPreviewRouter;
});

const TSR_DEFERRED_PROMISE = Symbol.for("TSR_DEFERRED_PROMISE");

function pendingDeferred(): Promise<never> {
  const promise = new Promise<never>(() => {}) as Promise<never> & Record<symbol, unknown>;
  promise[TSR_DEFERRED_PROMISE] = { status: "pending" };
  return promise;
}

type StandInMatch = {
  routeId: string;
  status: string;
  context: unknown;
  loaderData?: unknown;
  error?: unknown;
  _notFound?: boolean;
  globalNotFound?: boolean;
};
/**
 * The router the preview hands the bridge, as far as the check reads it:
 * the page's matches, the root's carrying the route context its gates read.
 */
function showRouter(matches: StandInMatch[]) {
  (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = {
    state: { matches },
  };
}
const rootMatch = (context: unknown, status = "success"): StandInMatch => ({
  routeId: "__root__",
  status,
  context,
});
const leafMatch = (
  status = "success",
  extra: Partial<Pick<StandInMatch, "loaderData" | "error" | "_notFound" | "globalNotFound">> = {
    loaderData: { released: pendingDeferred() },
  },
): StandInMatch => ({
  routeId: "/rm-defer",
  status,
  context: {},
  ...extra,
});

/** The gate as the workspace carries it, with a stand-in router context. */
const routeContext = { current: undefined as unknown };
function loadGate() {
  const compiled = ts.transpileModule(themeSectionGateSource(), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const require = (name: string) => {
    if (name === "react") return React;
    if (name === "@tanstack/react-router") {
      return { useRouteContext: () => routeContext.current };
    }
    throw new Error(`Unexpected import ${name}`);
  };
  new Function("exports", "require", compiled)(exports, require);
  return exports as {
    MorphSectionGate: (props: { slot: string; render: () => React.ReactNode }) => React.ReactNode;
  };
}
const gate = loadGate();
const visibility = (hiddenSlots: string[]) => ({
  morphContent: { slots: {}, hiddenSlots },
});

describe("a Hide is acknowledged only once the section is gone", () => {
  it("found the check in the bridge", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  // Review of b4e81b2, N1: a section with no gate of Morph's in this document
  // (a Theme refused for Hide, a Starter 31 Theme, a section the author
  // guards) is hidden by being absent, as before the gate. Requiring a gate
  // there left the editor waiting ("Preview syncing") on a section already
  // hidden when it opened.
  it("acknowledges a Hide by absence when no gate for the section is in the document", () => {
    page(`<main><div data-storefront-section-id="other"></div></main>`);
    expect(committed("hero", false)).toBe(true);
  });

  it("does not take a section under a hidden attribute for a hidden one", () => {
    page(`<main><div data-storefront-section-id="hero" hidden style="display: contents"><h1>HERO-DEFAULT</h1></div></main>`);
    expect(committed("hero", false)).toBe(false);
  });

  it("does not take a section marked data-morph-section-hidden for a hidden one", () => {
    page(`<main><div data-storefront-section-id="hero" data-morph-section-hidden><h1>HERO-DEFAULT</h1></div></main>`);
    expect(committed("hero", false)).toBe(false);
  });

  it("control: a Show is acknowledged by one rendered, unmarked section", () => {
    page(`<main><div data-storefront-section-id="hero"><h1>Stored</h1></div></main>`);
    expect(committed("hero", true)).toBe(true);
    page(`<main><div data-storefront-section-id="hero" hidden></div></main>`);
    expect(committed("hero", true)).toBe(false);
  });
});

// Review P2-7: no section on the page is not the same as a Hide applied.
// The route may have rendered its error state, or a Suspense fallback may be
// on screen instead of it; only a gate that committed the section as hidden
// acknowledges a Hide, or (render finding 2, below) the hidden list every
// gate reads as it renders, on a page whose matches all loaded. These cases
// have no router, so neither is known.
describe("a Hide is acknowledged only by a committed render that hid it", () => {
  class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() {
      return { failed: true };
    }
    render() {
      return this.state.failed ? <p>The page could not be shown.</p> : this.props.children;
    }
  }

  it("acknowledges a Hide the gate committed", () => {
    routeContext.current = visibility(["hero"]);
    render(
      <main>
        <gate.MorphSectionGate
          slot="hero"
          render={() => <div data-storefront-section-id="hero">HERO</div>}
        />
      </main>,
    );
    expect(committed("hero", false)).toBe(true);
  });

  it("does not acknowledge a Hide while the route shows its error state", () => {
    // The page rendered the section through its gate; then the hide arrives
    // and the route fails instead of rendering it.
    routeContext.current = visibility([]);
    let fail = false;
    const Broken = () => {
      if (fail) throw new Error("the route failed");
      return null;
    };
    const Page = () => (
      <Boundary>
        <main>
          <Broken />
          <gate.MorphSectionGate
            slot="hero"
            render={() => <div data-storefront-section-id="hero">HERO</div>}
          />
        </main>
      </Boundary>
    );
    const view = render(<Page />);
    expect(committed("hero", true)).toBe(true);
    routeContext.current = visibility(["hero"]);
    fail = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      view.rerender(<Page />);
    } finally {
      errors.mockRestore();
    }
    expect(document.body.textContent).toContain("could not be shown");
    expect(committed("hero", false)).toBe(false);
  });

  it("does not acknowledge a Hide while a Suspense fallback stands in for the route", () => {
    // The page rendered the section through its gate; then the hide arrives
    // and the route suspends instead of rendering it.
    routeContext.current = visibility([]);
    let suspend = false;
    const never = new Promise<never>(() => {});
    const Suspends = () => {
      if (suspend) throw never;
      return null;
    };
    const Page = () => (
      <React.Suspense fallback={<p>Loading</p>}>
        <main>
          <Suspends />
          <gate.MorphSectionGate
            slot="hero"
            render={() => <div data-storefront-section-id="hero">HERO</div>}
          />
        </main>
      </React.Suspense>
    );
    const view = render(<Page />);
    expect(committed("hero", true)).toBe(true);
    routeContext.current = visibility(["hero"]);
    suspend = true;
    act(() => view.rerender(<Page />));
    expect(document.body.textContent).toContain("Loading");
    expect(committed("hero", false)).toBe(false);
  });
});

/**
 * Render finding 2 (#511): on /rm-defer a section hidden inside a deferred
 * <Await> lost its gate's commit each time a content refresh re-ran the
 * route's loader and the boundary suspended again on a new held value. The
 * frame answered its Hide token not-rendered, nothing asked again once the
 * value streamed, and the editor kept Show disabled. What the gate will
 * render is proven by the list it reads, the root route's context.
 */
describe("a hidden section a Suspense fallback stands in for (render finding 2)", () => {
  const never = new Promise<never>(() => {});
  /** The /rm-defer shape: the gated section rendered under a boundary. */
  function deferredPage(hidden: string[]) {
    routeContext.current = visibility(hidden);
    let suspend = false;
    const Deferred = () => {
      if (suspend) throw never;
      return (
        <gate.MorphSectionGate
          slot="hero"
          render={() => <div data-storefront-section-id="hero">HERO</div>}
        />
      );
    };
    const Page = () => (
      <main>
        <React.Suspense fallback={<p>Pending</p>}>
          <Deferred />
        </React.Suspense>
      </main>
    );
    const view = render(<Page />);
    return {
      suspend() {
        suspend = true;
        act(() => view.rerender(<Page />));
        expect(document.body.textContent).toContain("Pending");
      },
    };
  }

  it("acknowledges the Hide of a section its gate hid, while the fallback stands in", () => {
    const page = deferredPage(["hero"]);
    expect(committed("hero", false)).toBe(true);
    page.suspend();
    showRouter([rootMatch(routeContext.current), leafMatch()]);
    expect(committed("hero", false)).toBe(true);
  });

  it("still holds a Hide while the suspended boundary keeps the section's shown render (P2-7's shape)", () => {
    const page = deferredPage([]);
    expect(committed("hero", true)).toBe(true);
    routeContext.current = visibility(["hero"]);
    page.suspend();
    showRouter([rootMatch(routeContext.current), leafMatch()]);
    // React keeps what the boundary showed in the DOM, styled out of view,
    // while the fallback stands in: still rendered, so not a Hide applied.
    expect(document.querySelector('[data-storefront-section-id="hero"]')).not.toBeNull();
    expect(committed("hero", false)).toBe(false);
  });

  it("does not acknowledge it when the list the gates read does not hide it", () => {
    const page = deferredPage([]);
    page.suspend();
    showRouter([rootMatch(visibility(["other"])), leafMatch()]);
    expect(committed("hero", false)).toBe(false);
  });

  it("does not acknowledge it with no router to read the list from", () => {
    const page = deferredPage(["hero"]);
    page.suspend();
    expect(committed("hero", false)).toBe(false);
  });

  it.each(["error", "pending", "notFound", "redirected"])(
    "does not acknowledge it while a match of the page is %s",
    (status) => {
      const page = deferredPage(["hero"]);
      page.suspend();
      showRouter([rootMatch(visibility(["hero"])), leafMatch(status)]);
      expect(committed("hero", false)).toBe(false);
      showRouter([rootMatch(visibility(["hero"]), status), leafMatch()]);
      expect(committed("hero", false)).toBe(false);
    },
  );

  it.each([
    ["no root match", [leafMatch()]],
    ["no morphContent", [rootMatch({}), leafMatch()]],
    ["a list that is not a list", [rootMatch({ morphContent: { hiddenSlots: "hero" } }), leafMatch()]],
    ["a list with a non-string id", [rootMatch({ morphContent: { hiddenSlots: ["hero", 1] } }), leafMatch()]],
  ])("does not acknowledge it with %s", (_label, matches) => {
    const page = deferredPage(["hero"]);
    page.suspend();
    showRouter(matches as StandInMatch[]);
    expect(committed("hero", false)).toBe(false);
  });

  it("still holds a Hide while a mounted gate shows the section, whatever the list says", () => {
    routeContext.current = visibility([]);
    render(
      <main>
        <gate.MorphSectionGate slot="hero" render={() => <p>no section marker</p>} />
      </main>,
    );
    showRouter([rootMatch(visibility(["hero"])), leafMatch()]);
    expect(committed("hero", false)).toBe(false);
  });

  it("still holds a Hide while the section is in the DOM, whatever the list says", () => {
    const page = deferredPage(["hero"]);
    page.suspend();
    showRouter([rootMatch(visibility(["hero"])), leafMatch()]);
    const kept = document.createElement("div");
    kept.setAttribute("data-storefront-section-id", "hero");
    kept.setAttribute("hidden", "");
    document.body.appendChild(kept);
    expect(committed("hero", false)).toBe(false);
  });

  it("control: a Show is still answered only by the section on screen", () => {
    const page = deferredPage(["hero"]);
    page.suspend();
    showRouter([rootMatch(visibility([])), leafMatch()]);
    expect(committed("hero", true)).toBe(false);
  });

  it("does not acknowledge Hide when a match carries error or a not-found mark (either spelling) even if Suspense is suspended", () => {
    const page = deferredPage(["hero"]);
    page.suspend();

    showRouter([
      rootMatch(visibility(["hero"])),
      leafMatch("success", { loaderData: { released: pendingDeferred() }, error: new Error("boom") }),
    ]);
    expect(committed("hero", false)).toBe(false);

    showRouter([
      rootMatch(visibility(["hero"])),
      leafMatch("success", { loaderData: { released: pendingDeferred() }, globalNotFound: true }),
    ]);
    expect(committed("hero", false)).toBe(false);

    showRouter([
      rootMatch(visibility(["hero"])),
      leafMatch("success", { loaderData: { released: pendingDeferred() }, _notFound: true }),
    ]);
    expect(committed("hero", false)).toBe(false);
  });
});

/**
 * The same case through the frame's answer: the token the editor waits on
 * is answered applied, where it was answered not-applied (section-missing,
 * not-rendered) and never again. Run as written, cut from the script.
 */
describe("the frame's answer for a hidden section under a suspended boundary", () => {
  const ackStart = BRIDGE.indexOf("const pendingPresentationTokens = new Map();");
  const ackEnd = BRIDGE.indexOf("function withdrawAppliedPresentationAcks");

  function frame() {
    const posted: Array<Record<string, unknown>> = [];
    const lines: string[] = [];
    const build = new Function(
      "channel",
      "postPreviewToEditorMessage",
      "previewSectionSelector",
      "document",
      "window",
      "location",
      "console",
      "settleArrivalWithdrawal",
      "currentRoutePattern",
      "pendingArrivalWithdrawal",
      `${BRIDGE.slice(ackStart, ackEnd)}
      return { queuePresentationToken, flushPendingPresentationTokens };`,
    );
    const bridge = build(
      { previewSession: "s1" },
      (message: Record<string, unknown>) => posted.push(message),
      previewSectionSelector,
      document,
      window,
      window.location,
      { info: (line: string) => lines.push(line) },
      () => {},
      () => "/rm-defer",
      undefined,
    ) as {
      queuePresentationToken: (sectionId: string, enabled: boolean, token: unknown) => void;
      flushPendingPresentationTokens: () => void;
    };
    const answer = (operationId: string) => {
      bridge.queuePresentationToken("hero", false, {
        operationId,
        sectionId: "hero",
        routePath: "/rm-defer",
      });
      bridge.flushPendingPresentationTokens();
      return posted.at(-1);
    };
    return { answer, lines };
  }

  it("found the ack lifecycle in the bridge", () => {
    expect(ackStart).toBeGreaterThan(0);
    expect(ackEnd).toBeGreaterThan(ackStart);
  });

  it("answers applied while the fallback stands in, and before that answered not-rendered without a router", () => {
    routeContext.current = visibility(["hero"]);
    let suspend = false;
    const Deferred = () => {
      if (suspend) throw new Promise<never>(() => {});
      return (
        <gate.MorphSectionGate
          slot="hero"
          render={() => <div data-storefront-section-id="hero">HERO</div>}
        />
      );
    };
    const Page = () => (
      <React.Suspense fallback={<p>Pending</p>}>
        <Deferred />
      </React.Suspense>
    );
    const view = render(<Page />);
    suspend = true;
    act(() => view.rerender(<Page />));
    const { answer, lines } = frame();

    expect(answer("op-1")).toMatchObject({
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: "op-1",
      status: "not-applied",
      reason: "section-missing",
    });
    expect(lines.at(-1)).toContain("cause=not-rendered");

    showRouter([rootMatch(routeContext.current), leafMatch()]);
    expect(answer("op-2")).toMatchObject({
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: "op-2",
      status: "applied",
    });
    expect(document.querySelector('[data-storefront-section-id="hero"]')).toBeNull();
  });
});

describe("a gated section the page does not mount (review of b4e81b2, N1)", () => {
  it("acknowledges a Hide when the gate sits in a branch the page did not take", () => {
    routeContext.current = visibility(["hero"]);
    const showPromo = false;
    render(
      <main>
        {showPromo && (
          <gate.MorphSectionGate
            slot="hero"
            render={() => <div data-storefront-section-id="hero">HERO</div>}
          />
        )}
      </main>,
    );
    expect(committed("hero", false)).toBe(true);
  });

  it("still holds a Hide while a gate for it shows it", () => {
    routeContext.current = visibility([]);
    render(
      <main>
        <gate.MorphSectionGate slot="hero" render={() => <p>no section marker</p>} />
      </main>,
    );
    expect(committed("hero", false)).toBe(false);
  });
});

// Review of 8dcffba, R2: what the gates recorded belongs to the route they
// rendered on. After a client navigation, a section gated on the route left
// behind is not gated on this one, where hiding it is its absence.
describe("the gates a route rendered do not follow a client navigation", () => {
  it("acknowledges a Hide by absence on a route where the section has no gate", () => {
    window.history.pushState({}, "", "/route-a");
    routeContext.current = visibility([]);
    const view = render(
      <main>
        <gate.MorphSectionGate
          slot="hero"
          render={() => <div data-storefront-section-id="hero">HERO</div>}
        />
      </main>,
    );
    expect(committed("hero", true)).toBe(true);
    // Client navigation to route B, which renders hero with no gate; hidden
    // there, it is absent.
    window.history.pushState({}, "", "/route-b");
    view.rerender(<main><p>Route B</p></main>);
    expect(committed("hero", false)).toBe(true);
  });

  it("still asks route A's gate when the page returns to route A", () => {
    window.history.pushState({}, "", "/route-a");
    routeContext.current = visibility([]);
    const view = render(
      <main>
        <gate.MorphSectionGate slot="hero" render={() => <p>shown</p>} />
      </main>,
    );
    window.history.pushState({}, "", "/route-b");
    view.rerender(<main />);
    window.history.pushState({}, "", "/route-a");
    // Route A's gate is not mounted (its error state, say): not applied.
    expect(committed("hero", false)).toBe(false);
  });
});


describe("real @tanstack/react-router render-time error, notFound, sibling Suspense, and getter safety", () => {
  const hasRegisteredHiddenGate = (slot: string): boolean => {
    const commits = (
      window as unknown as {
        __morphSectionGateCommits?: Set<{ slot: string; hidden: boolean }>;
      }
    ).__morphSectionGateCommits;
    if (!(commits instanceof Set)) return false;
    for (const entry of commits) {
      if (entry.slot === slot && entry.hidden) return true;
    }
    return false;
  };

  it("refuses Hide when a child route throws a render-time Error even with a concurrently suspended unrelated sibling <Suspense>", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parentDeferred = defer(new Promise<string>(() => {}));
      let shouldThrow = false;
      const rootRoute = createRootRoute({
        beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
        loader: () => ({ parentDeferred }),
        component: () => {
          const { parentDeferred: pd } = rootRoute.useLoaderData() as {
            parentDeferred: ReturnType<typeof defer<string>>;
          };
          return (
            <div>
              <Await promise={pd} fallback={<span data-testid="sibling-fb">Sibling pending</span>}>
                {(v) => <span>{v}</span>}
              </Await>
              <Outlet />
            </div>
          );
        },
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        loader: () => ({ shouldThrow }),
        errorComponent: () => <div data-testid="err-screen">Error screen</div>,
        component: () => {
          const data = indexRoute.useLoaderData() as { shouldThrow: boolean };
          if (data.shouldThrow) throw new Error("render-time boom");
          return (
            <gate.MorphSectionGate
              slot="hero"
              render={() => <div data-storefront-section-id="hero">HERO</div>}
            />
          );
        },
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([indexRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await router.load();
      (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
      routeContext.current = visibility(["hero"]);
      window.history.pushState({}, "", "/");
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<RouterProvider router={router} />);
      });
      expect(hasRegisteredHiddenGate("hero")).toBe(true);
      expect(await view.findByTestId("sibling-fb")).toBeTruthy();
      expect(committed("hero", false)).toBe(true);
      shouldThrow = true;
      await act(async () => {
        await router.invalidate({ sync: true });
      });
      expect(await view.findByTestId("err-screen")).toBeTruthy();
      expect(await view.findByTestId("sibling-fb")).toBeTruthy();
      expect(router.state.matches.every((m) => m.status === "success")).toBe(true);
      expect(hasRegisteredHiddenGate("hero")).toBe(false);
      expect(committed("hero", false)).toBe(false);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("refuses Hide when a child route throws render-time notFound() even with a concurrently suspended unrelated sibling <Suspense>", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parentDeferred = defer(new Promise<string>(() => {}));
      let shouldNotFound = false;
      const rootRoute = createRootRoute({
        beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
        loader: () => ({ parentDeferred }),
        component: () => {
          const { parentDeferred: pd } = rootRoute.useLoaderData() as {
            parentDeferred: ReturnType<typeof defer<string>>;
          };
          return (
            <div>
              <Await promise={pd} fallback={<span data-testid="sibling-fb">Sibling pending</span>}>
                {(v) => <span>{v}</span>}
              </Await>
              <Outlet />
            </div>
          );
        },
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        loader: () => ({ shouldNotFound }),
        notFoundComponent: () => <div data-testid="nf-screen">Not Found screen</div>,
        component: () => {
          const data = indexRoute.useLoaderData() as { shouldNotFound: boolean };
          if (data.shouldNotFound) throw notFound();
          return (
            <gate.MorphSectionGate
              slot="hero"
              render={() => <div data-storefront-section-id="hero">HERO</div>}
            />
          );
        },
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([indexRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await router.load();
      (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
      routeContext.current = visibility(["hero"]);
      window.history.pushState({}, "", "/");
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<RouterProvider router={router} />);
      });
      expect(hasRegisteredHiddenGate("hero")).toBe(true);
      expect(committed("hero", false)).toBe(true);
      shouldNotFound = true;
      await act(async () => {
        await router.invalidate({ sync: true });
      });
      expect(await view.findByTestId("nf-screen")).toBeTruthy();
      expect(await view.findByTestId("sibling-fb")).toBeTruthy();
      expect(router.state.matches.every((m) => m.status === "success")).toBe(true);
      expect(hasRegisteredHiddenGate("hero")).toBe(false);
      expect(committed("hero", false)).toBe(false);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("confirms Hide with a real RouterProvider when <Await> is genuinely suspended, and refuses if the gate is unmounted instead of suspended", async () => {
    let currentDeferred = defer(Promise.resolve("ok"));
    let mountAwait = true;
    const rootRoute = createRootRoute({
      beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
      component: () => <Outlet />,
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      loader: () => ({ released: currentDeferred, mountAwait }),
      component: () => {
        const { released, mountAwait: showAwait } = indexRoute.useLoaderData() as {
          released: ReturnType<typeof defer<string>>;
          mountAwait: boolean;
        };
        if (!showAwait) return <div data-testid="unmounted-screen">No gate here</div>;
        return (
          <Await promise={released} fallback={<div data-testid="await-fb">Loading...</div>}>
            {() => (
              <gate.MorphSectionGate
                slot="hero"
                render={() => <div data-storefront-section-id="hero">HERO</div>}
              />
            )}
          </Await>
        );
      },
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
    routeContext.current = visibility(["hero"]);
    window.history.pushState({}, "", "/");
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
    });
    expect(hasRegisteredHiddenGate("hero")).toBe(true);
    expect(committed("hero", false)).toBe(true);
    // Suspend <Await> on a fresh pending deferred promise: gate is suspended inside Offscreen
    currentDeferred = defer(new Promise<string>(() => {}));
    await act(async () => {
      await router.invalidate({ sync: true });
    });
    expect(await view.findByTestId("await-fb")).toBeTruthy();
    expect(hasRegisteredHiddenGate("hero")).toBe(false);
    expect(committed("hero", false)).toBe(true);
    // Unmount <Await> completely while the deferred promise is still pending:
    // committed tree no longer has a suspended Suspense owning hero's gate -> must fail closed!
    mountAwait = false;
    await act(async () => {
      await router.invalidate({ sync: true });
    });
    expect(await view.findByTestId("unmounted-screen")).toBeTruthy();
    expect(committed("hero", false)).toBe(false);
  });

  it("fails closed without throwing when loaderData contains a throwing getter", () => {
    const loaderData: Record<string, unknown> = {};
    Object.defineProperty(loaderData, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = {
      state: {
        matches: [
          { routeId: "__root__", status: "success", context: visibility(["hero"]) },
          { routeId: "/defer", status: "success", loaderData },
        ],
      },
    };
    window.history.pushState({}, "", "/defer");
    routeContext.current = visibility([]);
    const view = render(
      <main>
        <gate.MorphSectionGate slot="hero" render={() => <p>shown</p>} />
      </main>,
    );
    view.rerender(<main />);
    expect(() => committed("hero", false)).not.toThrow();
    expect(committed("hero", false)).toBe(false);
  });

  it("still confirms Hide when an unrelated sibling widget catches its own React error while the target <Await> is suspended", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      class WidgetErrorBoundary extends React.Component<
        { children: React.ReactNode },
        { error: Error | null }
      > {
        state: { error: Error | null } = { error: null };
        static getDerivedStateFromError(error: Error) {
          return { error };
        }
        render() {
          if (this.state.error) return <span data-testid="widget-err">widget fallback</span>;
          return this.props.children;
        }
      }
      function BrokenWidget(): React.ReactNode {
        throw new Error("isolated widget boom");
      }
      let currentDeferred = defer(Promise.resolve("ok"));
      const rootRoute = createRootRoute({
        beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
        component: () => (
          <div>
            <WidgetErrorBoundary>
              <BrokenWidget />
            </WidgetErrorBoundary>
            <Outlet />
          </div>
        ),
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        loader: () => ({ released: currentDeferred }),
        component: () => {
          const { released } = indexRoute.useLoaderData() as {
            released: ReturnType<typeof defer<string>>;
          };
          return (
            <Await promise={released} fallback={<div data-testid="await-fb">Loading...</div>}>
              {() => (
                <gate.MorphSectionGate
                  slot="hero"
                  render={() => <div data-storefront-section-id="hero">HERO</div>}
                />
              )}
            </Await>
          );
        },
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([indexRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await router.load();
      (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
      routeContext.current = visibility(["hero"]);
      window.history.pushState({}, "", "/");
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<RouterProvider router={router} />);
      });
      expect(await view.findByTestId("widget-err")).toBeTruthy();
      expect(hasRegisteredHiddenGate("hero")).toBe(true);
      currentDeferred = defer(new Promise<string>(() => {}));
      await act(async () => {
        await router.invalidate({ sync: true });
      });
      expect(await view.findByTestId("await-fb")).toBeTruthy();
      expect(hasRegisteredHiddenGate("hero")).toBe(false);
      expect(committed("hero", false)).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("still confirms Hide when an ancestor class holds state.error while retaining the route <Outlet />", async () => {
    class AncestorWithWidgetError extends React.Component<
      { children: React.ReactNode },
      { error: Error }
    > {
      state = { error: new Error("unrelated header widget error") };
      render() {
        return (
          <div>
            <span data-testid="ancestor-widget-err">{this.state.error.message}</span>
            {this.props.children}
          </div>
        );
      }
    }
    let currentDeferred = defer(Promise.resolve("ok"));
    const rootRoute = createRootRoute({
      beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
      component: () => (
        <AncestorWithWidgetError>
          <Outlet />
        </AncestorWithWidgetError>
      ),
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      loader: () => ({ released: currentDeferred }),
      component: () => {
        const { released } = indexRoute.useLoaderData() as {
          released: ReturnType<typeof defer<string>>;
        };
        return (
          <Await promise={released} fallback={<div data-testid="await-fb">Loading...</div>}>
            {() => (
              <gate.MorphSectionGate
                slot="hero"
                render={() => <div data-storefront-section-id="hero">HERO</div>}
              />
            )}
          </Await>
        );
      },
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
    routeContext.current = visibility(["hero"]);
    window.history.pushState({}, "", "/");
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
    });
    expect(await view.findByTestId("ancestor-widget-err")).toBeTruthy();
    expect(hasRegisteredHiddenGate("hero")).toBe(true);
    currentDeferred = defer(new Promise<string>(() => {}));
    await act(async () => {
      await router.invalidate({ sync: true });
    });
    expect(await view.findByTestId("await-fb")).toBeTruthy();
    expect(hasRegisteredHiddenGate("hero")).toBe(false);
    expect(committed("hero", false)).toBe(true);
  });

  it("confirms Hide with a real RouterProvider when <Await> suspends on a plain un-deferred Promise (React 19 / createServerFn streaming)", async () => {
    let currentPromise: Promise<string> = Promise.resolve("ok");
    const rootRoute = createRootRoute({
      beforeLoad: () => ({ morphContent: { hiddenSlots: ["hero"] } }),
      component: () => <Outlet />,
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      loader: () => ({ released: currentPromise }),
      component: () => {
        const { released } = indexRoute.useLoaderData() as {
          released: Promise<string>;
        };
        return (
          <Await promise={released} fallback={<div data-testid="plain-await-fb">Loading...</div>}>
            {() => (
              <gate.MorphSectionGate
                slot="hero"
                render={() => <div data-storefront-section-id="hero">HERO</div>}
              />
            )}
          </Await>
        );
      },
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    (window as unknown as { __morphPreviewRouter?: unknown }).__morphPreviewRouter = router;
    routeContext.current = visibility(["hero"]);
    window.history.pushState({}, "", "/");
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
    });
    expect(hasRegisteredHiddenGate("hero")).toBe(true);
    expect(committed("hero", false)).toBe(true);
    // Plain un-deferred Promise (no TSR_DEFERRED_PROMISE symbol) — exact React 19 + seroval shape
    currentPromise = new Promise<string>(() => {});
    await act(async () => {
      await router.invalidate({ sync: true });
    });
    expect(await view.findByTestId("plain-await-fb")).toBeTruthy();
    expect(hasRegisteredHiddenGate("hero")).toBe(false);
    expect(committed("hero", false)).toBe(true);
  });
});
