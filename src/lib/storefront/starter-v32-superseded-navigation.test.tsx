import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  importToolchainModule,
  localThemeToolchainModules,
} from "./compiler/local-theme-toolchain";
import { THEME_START_TOOLCHAIN } from "./compiler/theme-start-toolchain";
import {
  STARTER_THEME_CONTENT_MODULE_SOURCE,
  STARTER_THEME_ROOT_ROUTE_SOURCE,
} from "./starter-theme-v3-files";

/**
 * Starter 32 on the published site: the root's content after client
 * navigations that overlap.
 *
 * CI run 46817589239 (start-render-modes-release.spec.ts:340) navigated
 * `/rm-fn?render=client`, Back, Forward and `/rm-defer` while the first
 * navigation's root read was still in flight. Three root reads then ran
 * together, two for `/rm-fn` (the Back and Forward navigations, by then
 * superseded) and one for `/rm-defer`, and `/rm-defer` rendered with
 * `/rm-fn`'s content: every slot of its own at its component default and its
 * hidden sections shown.
 *
 * The root reads the page in `beforeLoad`, and TanStack Router keeps one root
 * match for every location (its id is the route id and the root's path, the
 * same for all of them). A navigation that is no longer the latest still
 * finishes its `beforeLoad` and writes its context into that one match, which
 * by then is the latest navigation's.
 *
 * Executes the shipped root route and content module with the real router;
 * only the page read itself (the server function's handler) is held, so the
 * test decides when each answer arrives. This is a test harness, never an
 * untrusted-source sandbox.
 *
 * The router is the Theme's, not the Morph app's: the Start toolchain's
 * `@tanstack/react-router`, with that toolchain's own React and React DOM
 * rendering it (the router's hooks belong to the React it imports, so one
 * React, the toolchain's, runs everything here). The app is on another
 * router version, and a regression in the Theme's would pass on the app's.
 * Types are the app's declarations; the values are the toolchain's. No JSX
 * in this file: an element made here must be made by that same React.
 */

type ReactRouter = typeof import("@tanstack/react-router");
type ReactModule = typeof import("react");
type ReactDomClient = typeof import("react-dom/client");

const TOOLCHAIN_MODULES = localThemeToolchainModules("tanstack-start");
/** A CommonJS package imported as ESM: its exports, named or under default. */
const interop = <T,>(module: T): T =>
  ((module as { default?: T }).default ?? module) as T;

let ReactRouter: ReactRouter;
let React: ReactModule;
let JsxRuntime: unknown;
let ReactDom: ReactDomClient;
let ReactDomVersion: string;

beforeAll(async () => {
  ReactRouter = await importToolchainModule<ReactRouter>(
    TOOLCHAIN_MODULES,
    "@tanstack/react-router",
  );
  React = interop(
    await importToolchainModule<ReactModule>(TOOLCHAIN_MODULES, "react"),
  );
  JsxRuntime = interop(
    await importToolchainModule<unknown>(TOOLCHAIN_MODULES, "react/jsx-runtime"),
  );
  ReactDom = interop(
    await importToolchainModule<ReactDomClient>(
      TOOLCHAIN_MODULES,
      "react-dom/client",
    ),
  );
  ReactDomVersion = interop(
    await importToolchainModule<{ version: string }>(TOOLCHAIN_MODULES, "react-dom"),
  ).version;
  // React's `act` asks for this before it will batch a test's updates.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

const act = (work: () => Promise<void> | void) =>
  React.act(async () => {
    await work();
  });

const mounted: Array<{ unmount: () => void; container: HTMLElement }> = [];

async function render(element: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDom.createRoot(container);
  mounted.push({ unmount: () => root.unmount(), container });
  await act(() => root.render(element));
}

afterEach(async () => {
  for (const { unmount, container } of mounted.splice(0)) {
    await act(() => unmount());
    container.remove();
  }
});

type AnyRouter = import("@tanstack/react-router").AnyRouter;
type AnyRootRoute = import("@tanstack/react-router").AnyRootRoute;

type Held = { path: string; settle: (page: unknown) => void; settled: boolean };

const page = (path: string) => ({
  [`slot${path.replace(/\W/g, "-")}`]: { heading: `stored for ${path}` },
  _hidden: [],
});

function transpile(source: string) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
}

function evaluate(source: string, modules: Record<string, unknown>) {
  const exports: Record<string, unknown> = {};
  const requireModule = (name: string) => {
    if (name in modules) return modules[name];
    throw new Error(`Unexpected import ${name}`);
  };
  new Function("exports", "require", transpile(source))(exports, requireModule);
  return exports;
}

function starterSite() {
  const held: Held[] = [];
  const pagesGet = (path: string) =>
    new Promise((settle) => held.push({ path, settle, settled: false }));
  const content = evaluate(STARTER_THEME_CONTENT_MODULE_SOURCE, {
    react: React,
    "@morph/sdk/start": { morph: { pages: { get: pagesGet } } },
    "@tanstack/react-start": {
      createIsomorphicFn: () => ({
        client: (client: unknown) => ({ server: () => client }),
      }),
      // In the browser the server function is a request of its own; its
      // handler's answer is what that request returns.
      createServerFn: () => ({
        validator: (validate: (input: unknown) => unknown) => ({
          handler:
            (handler: (ctx: { data: unknown }) => Promise<unknown>) =>
            async ({ data }: { data: unknown }) =>
              handler({ data: validate(data) }),
        }),
      }),
    },
  }) as {
    content: (slotId: string) => Record<string, unknown>;
  };
  const root = evaluate(STARTER_THEME_ROOT_ROUTE_SOURCE, {
    react: React,
    "react/jsx-runtime": JsxRuntime,
    "@tanstack/react-router": ReactRouter,
    "../morph/content": content,
    "../layouts/StorefrontLayout": {
      default: ({ children }: { children: React.ReactNode }) => children,
    },
    "../styles/global.css": {},
  }) as { Route: AnyRootRoute };
  const rootRoute = root.Route;
  // The document shell (<html>, <head>) is not what this test is about and
  // jsdom cannot mount it inside a container.
  delete (rootRoute.options as { shellComponent?: unknown }).shellComponent;

  const Page = ({ path }: { path: string }) => {
    const slot = content.content(`slot${path.replace(/\W/g, "-")}`);
    return React.createElement(
      "main",
      { "data-page": path },
      (slot.heading as string | undefined) ?? "component default",
    );
  };
  const route = (path: string) =>
    ReactRouter.createRoute({
      getParentRoute: () => rootRoute,
      path,
      validateSearch: (search: Record<string, unknown>) => search,
      component: () => React.createElement(Page, { path }),
    });
  // A Theme's router, not this app's: typed loosely so the app's registered
  // route tree does not apply.
  const router: AnyRouter = ReactRouter.createRouter({
    routeTree: rootRoute.addChildren([
      route("/rm-ssr"),
      route("/rm-fn"),
      route("/rm-defer"),
    ]),
    history: ReactRouter.createMemoryHistory({ initialEntries: ["/rm-ssr"] }),
  });

  /** Answers the oldest unanswered read of `path` (or the newest, `last`). */
  const answer = (path: string, last = false) => {
    const open = held.filter((read) => read.path === path && !read.settled);
    const read = last ? open[open.length - 1] : open[0];
    if (!read) throw new Error(`no read of ${path} is waiting`);
    read.settled = true;
    read.settle(page(path));
  };
  const waiting = () =>
    held.filter((read) => !read.settled).map((read) => read.path);
  return { router, answer, waiting };
}

/** A client navigation, by path: the Theme's routes, not this app's registered ones. */
const navigate = (
  router: AnyRouter,
  options: { to: string; search?: Record<string, unknown> },
) =>
  (
    router.navigate as (options: {
      to: string;
      search?: Record<string, unknown>;
    }) => Promise<void>
  )(options);

/** Lets the router and React finish whatever an answer started. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe("Starter 32 root content across overlapping client navigations", () => {
  it("runs on the Start toolchain's router and React, not the Morph app's", () => {
    const installed = (name: string) =>
      (
        JSON.parse(
          readFileSync(
            path.join(TOOLCHAIN_MODULES, ...name.split("/"), "package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version;
    expect(installed("@tanstack/react-router")).toBe(
      THEME_START_TOOLCHAIN.reactRouter,
    );
    // One React: the copy the toolchain's router resolves is the one that
    // renders here.
    expect(React.version).toBe(installed("react"));
    expect(ReactDomVersion).toBe(installed("react-dom"));
  });

  it("renders the latest navigation's page with that page's content when an older navigation's read answers last", async () => {
    const { router, answer, waiting } = starterSite();
    await render(React.createElement(ReactRouter.RouterProvider, { router }));
    await settle();
    answer("/rm-ssr");
    await settle();
    expect(document.querySelector("main")?.textContent).toBe(
      "stored for /rm-ssr",
    );

    await act(async () => void navigate(router, { to: "/rm-fn" }));
    await settle();
    answer("/rm-fn");
    await settle();
    expect(document.querySelector("main")?.textContent).toBe(
      "stored for /rm-fn",
    );

    // The spec's sequence: a navigation whose read is still in flight, then
    // Back, Forward and a navigation to /rm-defer before that read answers.
    await act(
      async () =>
        void navigate(router, { to: "/rm-fn", search: { render: "client" } }),
    );
    await settle();
    await act(async () => router.history.back());
    await settle();
    await act(async () => router.history.forward());
    await settle();
    await act(async () => void navigate(router, { to: "/rm-defer" }));
    await settle();
    answer("/rm-fn");
    await settle();
    // Back, Forward and /rm-defer each read the root's page.
    expect(waiting()).toEqual(["/rm-fn", "/rm-fn", "/rm-defer"]);

    // The latest navigation's read answers first, a superseded one last.
    answer("/rm-fn", true);
    await settle();
    answer("/rm-defer");
    await settle();
    answer("/rm-fn");
    await settle();

    expect(router.state.location.pathname).toBe("/rm-defer");
    expect(document.querySelector("main")?.getAttribute("data-page")).toBe(
      "/rm-defer",
    );
    expect(document.querySelector("main")?.textContent).toBe(
      "stored for /rm-defer",
    );
  });
});
