// @vitest-environment node
import { createHash } from "node:crypto";
import * as ReactRouter from "@tanstack/react-router";
import * as ReactStart from "@tanstack/react-start";
import * as React from "react";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as JsxRuntime from "react/jsx-runtime";
import {
  LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE,
  LEGACY_STARTER_THEME_ROOT_ROUTE_V32_SOURCE,
  STARTER_THEME_CONTENT_MODULE_SOURCE,
  STARTER_THEME_ROOT_ROUTE_SOURCE,
} from "./starter-theme-v3-files";

/**
 * The content module, Starter 33 (2026-12-02).
 *
 * Starter 32's module declared its server function's input check through
 * `createServerFn().inputValidator()`. Start 1.168.61 still has it and warns
 * that it is deprecated; Start 1.170.39 removed it. `.validator()` is on
 * both, so Starter 33 writes that and a Theme keeps building across the next
 * toolchain move. Nothing else in the module changes.
 *
 * The other tests of this module hand it a stand-in `createServerFn`, which
 * would keep answering whatever the installed Start does. The last test here
 * loads the module against the installed `@tanstack/react-start` itself, so
 * an API the module calls and Start no longer has fails here.
 */

function evaluate(source: string, modules: Record<string, unknown>) {
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("exports", "require", compiled)(exports, (name: string) => {
    if (name in modules) return modules[name];
    throw new Error(`Unexpected import ${name}`);
  });
  return exports;
}

describe("the Starter content module, 32 to 33", () => {
  it("keeps Starter 32's module byte for byte, for the Themes that still have it", () => {
    expect(
      createHash("sha256")
        .update(LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE)
        .digest("hex"),
    ).toBe("f796ed2ccc585d1af5b321b4681e5b49aeba50d9ab789e40476b6a7d156e5c83");
  });

  it("renames the input check and adds the layout read, removing nothing of Starter 32's module", () => {
    expect(
      LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE.split(".inputValidator(")
        .length - 1,
    ).toBe(1);
    const current = STARTER_THEME_CONTENT_MODULE_SOURCE;
    expect(current).not.toContain("inputValidator");
    expect(current.split(".validator(").length - 1).toBe(2);
    expect(current).toContain("export const loadLayoutSlots = createIsomorphicFn()");
    expect(current).toContain(
      'hostedMorph.layouts.get("default", { path: data })',
    );
    // Every line of Starter 32's module is still there, in order.
    const kept = LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE.replace(
      ".inputValidator(",
      ".validator(",
    ).split("\n");
    const lines = current.split("\n");
    let at = 0;
    for (const line of kept) {
      const found = lines.indexOf(line, at);
      expect(found, line).toBeGreaterThanOrEqual(at);
      at = found + 1;
    }
  });

  it("loads against the installed @tanstack/react-start, with no stand-in for createServerFn", () => {
    // What the module calls on the builder is there on the installed Start.
    const builder = ReactStart.createServerFn({ method: "GET" }) as unknown as {
      validator?: unknown;
    };
    expect(typeof builder.validator).toBe("function");

    const pagesGet = () => Promise.resolve({ _hidden: [] });
    const content = evaluate(STARTER_THEME_CONTENT_MODULE_SOURCE, {
      react: React,
      "@morph/sdk/start": { morph: { pages: { get: pagesGet } } },
      // The installed package, as a Theme build resolves it.
      "@tanstack/react-start": ReactStart,
    }) as {
      content: unknown;
      isSectionHidden: unknown;
      loadContentSlots: unknown;
      MorphContentProvider: unknown;
      morph: { pages: { get: unknown } };
    };
    expect(typeof content.content).toBe("function");
    expect(typeof content.isSectionHidden).toBe("function");
    expect(typeof content.loadContentSlots).toBe("function");
    expect(content.MorphContentProvider).toBeDefined();
    expect(typeof content.morph.pages.get).toBe("function");
  });

  it("control: the same load fails on a Start that no longer has the method the module calls", () => {
    const withoutValidator = {
      ...ReactStart,
      createServerFn: (...args: Parameters<typeof ReactStart.createServerFn>) => {
        const builder = ReactStart.createServerFn(...args) as unknown as Record<
          string,
          unknown
        >;
        const { validator: _removed, ...rest } = builder;
        return rest;
      },
    };
    expect(() =>
      evaluate(STARTER_THEME_CONTENT_MODULE_SOURCE, {
        react: React,
        "@morph/sdk/start": { morph: { pages: { get: () => Promise.resolve({}) } } },
        "@tanstack/react-start": withoutValidator,
      }),
    ).toThrow(/validator is not a function/);
  });
});

/**
 * The root route, Starter 33.
 *
 * The root reads the page's content before anything renders, and a failed
 * read is the root's error (starter-v32-content-read-failure.test.ts). Since
 * router-core 1.171.35 that read also runs for an address no route matches.
 * Starter 33's root asks the router first: where it has already found the
 * location unmatched, there is no page to read, so the root reads only the
 * shared layout's content and the router shows the root's notFoundComponent
 * inside the store's layout, header and footer included. Both reads fail
 * closed: a failed one is the root's error, never a page with defaults.
 */
describe("the Starter root route, 32 to 33", () => {
  it("keeps Starter 32's root byte for byte, for the Themes that still have it", () => {
    expect(
      createHash("sha256")
        .update(LEGACY_STARTER_THEME_ROOT_ROUTE_V32_SOURCE)
        .digest("hex"),
    ).toBe("05825cee6111cbd79297456d503c051660dbd8bfef504b5da8e0167c64cf4bf8");
    expect(STARTER_THEME_ROOT_ROUTE_SOURCE).not.toBe(
      LEGACY_STARTER_THEME_ROOT_ROUTE_V32_SOURCE,
    );
  });

  it("asks the router's own not-found mark, declares a notFoundComponent, and has no bypass or error boundary", () => {
    const source = STARTER_THEME_ROOT_ROUTE_SOURCE;
    const asked = source.indexOf("matches.some((match) => match._notFound)");
    const layoutRead = source.indexOf("await loadLayoutSlots(location.pathname)");
    const pageRead = source.indexOf("await loadContentSlots(location.pathname)");
    expect(asked).toBeGreaterThan(-1);
    expect(layoutRead).toBeGreaterThan(asked);
    expect(pageRead).toBeGreaterThan(layoutRead);
    expect(source).toContain("notFoundComponent: NotFoundPage,");
    // The layout is always rendered with content behind it.
    expect(source).not.toContain("if (!morphContent)");
    expect(source).not.toMatch(/errorComponent|onError|catch/);
  });

  function site() {
    const pageReads: string[] = [];
    const layoutReads: string[] = [];
    let fail = false;
    const refuse = () => {
      throw Object.assign(new Error("refused"), { code: "no_content_source" });
    };
    const content = evaluate(STARTER_THEME_CONTENT_MODULE_SOURCE, {
      react: React,
      "@morph/sdk/start": {
        morph: {
          pages: {
            get: async (path: string) => {
              pageReads.push(path);
              if (fail) refuse();
              return { hero: { title: "page" }, header: { title: "store" }, _hidden: [] };
            },
          },
          layouts: {
            get: async (name: string, options: { path: string }) => {
              layoutReads.push(`${name}:${options.path}`);
              if (fail) refuse();
              return { header: { title: "store" }, _hidden: ["footer"] };
            },
          },
        },
      },
      "@tanstack/react-start": {
        // The browser side of the build: the isomorphic function is its
        // client branch, and a server function is a request whose answer is
        // the handler's.
        createIsomorphicFn: () => ({
          client: (client: unknown) => ({ server: () => client }),
        }),
        createServerFn: () => ({
          validator: (validate: (input: unknown) => unknown) => ({
            handler:
              (handler: (ctx: { data: unknown }) => Promise<unknown>) =>
              async ({ data }: { data: unknown }) =>
                handler({ data: validate(data) }),
          }),
        }),
      },
    });
    const root = evaluate(STARTER_THEME_ROOT_ROUTE_SOURCE, {
      react: React,
      "react/jsx-runtime": JsxRuntime,
      "@tanstack/react-router": ReactRouter,
      "../morph/content": content,
      "../layouts/StorefrontLayout": { default: () => null },
      "../styles/global.css": {},
    }) as { Route: ReactRouter.AnyRootRoute };
    const about = ReactRouter.createRoute({
      getParentRoute: () => root.Route,
      path: "/about",
      component: () => null,
    });
    const router: ReactRouter.AnyRouter = ReactRouter.createRouter({
      routeTree: root.Route.addChildren([about]),
      history: ReactRouter.createMemoryHistory({ initialEntries: ["/about"] }),
    });
    const go = async (path: string) => {
      router.history.push(path);
      await router.load();
      return router.state.matches as Array<{
        routeId: string;
        status: string;
        error?: unknown;
        context?: { morphContent?: unknown };
        _notFound?: boolean;
      }>;
    };
    return {
      root: root.Route,
      pageReads,
      layoutReads,
      go,
      failReads: () => (fail = true),
    };
  }
  const rootOf = (matches: Awaited<ReturnType<ReturnType<typeof site>["go"]>>) =>
    matches.find((match) => match.routeId === "__root__")!;

  it("gives the root a notFoundComponent, the router's own way to show an unmatched address inside the root", () => {
    expect(typeof site().root.options.notFoundComponent).toBe("function");
  });

  it("reads a matched page's content, and for an unmatched address only the shared layout's", async () => {
    const { pageReads, layoutReads, go } = site();
    const matched = await go("/about");
    expect(pageReads).toEqual(["/about"]);
    expect(layoutReads).toEqual([]);
    expect(matched.map((match) => match.status)).toEqual(["success", "success"]);

    const unmatched = await go("/no-such-page");
    expect(pageReads, "no page content is read for an unmatched address").toEqual([
      "/about",
    ]);
    expect(layoutReads).toEqual(["default:/no-such-page"]);
    expect(unmatched.some((match) => match._notFound)).toBe(true);
    expect(unmatched.some((match) => match.status === "error")).toBe(false);
    // The layout has its content behind it: what it stored, and what it hid.
    expect(rootOf(unmatched).context?.morphContent).toEqual({
      slots: { header: { title: "store" } },
      hiddenSlots: ["footer"],
    });
  });

  it("reads the layout for an unmatched address longer than a content path may be, so it is still not found", async () => {
    // The SDK refuses a path over 500 characters before sending anything
    // (invalid_path). No page has such a path, so the layout is read as an
    // address with no page renders it, under a path the SDK accepts.
    const { pageReads, layoutReads, go } = site();
    const overlong = `/${"x".repeat(600)}`;
    const unmatched = await go(overlong);
    expect(pageReads).toEqual([]);
    expect(layoutReads).toHaveLength(1);
    const sent = layoutReads[0]!.replace(/^default:/, "");
    expect(sent.length).toBeLessThanOrEqual(500);
    expect(sent.startsWith("/")).toBe(true);
    expect(overlong.startsWith(sent)).toBe(true);
    expect(unmatched.some((match) => match._notFound)).toBe(true);
    expect(unmatched.some((match) => match.status === "error")).toBe(false);
    expect(rootOf(unmatched).context?.morphContent).toEqual({
      slots: { header: { title: "store" } },
      hiddenSlots: ["footer"],
    });

    // A path the SDK accepts is sent as it is.
    const exact = `/${"y".repeat(499)}`;
    await go(exact);
    expect(layoutReads[1]).toBe(`default:${exact}`);
  });

  it("fails closed when the layout cannot be read for an unmatched address, as for a matched page", async () => {
    const { pageReads, layoutReads, go, failReads } = site();
    failReads();

    const unmatched = await go("/no-such-page");
    expect(pageReads).toEqual([]);
    expect(layoutReads).toEqual(["default:/no-such-page"]);
    expect(rootOf(unmatched).status).toBe("error");
    expect(String(rootOf(unmatched).error)).toContain("No content source.");

    const matched = await go("/about");
    expect(pageReads).toEqual(["/about"]);
    expect(rootOf(matched).status).toBe("error");
    expect(String(rootOf(matched).error)).toContain("No content source.");
  });
});
