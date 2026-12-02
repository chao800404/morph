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

  it("changes only how the server function declares its input check", () => {
    expect(
      LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE.split(".inputValidator(")
        .length - 1,
    ).toBe(1);
    expect(STARTER_THEME_CONTENT_MODULE_SOURCE).toBe(
      LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE.replace(
        ".inputValidator(",
        ".validator(",
      ),
    );
    expect(STARTER_THEME_CONTENT_MODULE_SOURCE).not.toContain("inputValidator");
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
 * router-core 1.171.35 that read also runs for an address no route matches,
 * so an unknown address with no readable content answered 500, not 404.
 * Starter 33's root asks the router first: where it has already found the
 * location unmatched, the root reads nothing and shows only the router's
 * not-found page. Every matched page still reads, and still fails closed.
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

  it("asks the router's own not-found mark before the read, and still has no error boundary", () => {
    const source = STARTER_THEME_ROOT_ROUTE_SOURCE;
    const asked = source.indexOf("matches.some((match) => match._notFound)");
    const read = source.indexOf("await loadContentSlots(location.pathname)");
    expect(asked).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(asked);
    expect(source.slice(asked, read)).toContain("return { morphContent: null };");
    // With nothing read, the layout is not rendered at all.
    expect(source).toContain("if (!morphContent) return <Outlet />;");
    expect(source).not.toMatch(/errorComponent|onError|catch/);
  });

  function site() {
    const reads: string[] = [];
    let fail = false;
    const content = evaluate(STARTER_THEME_CONTENT_MODULE_SOURCE, {
      react: React,
      "@morph/sdk/start": {
        morph: {
          pages: {
            get: async (path: string) => {
              reads.push(path);
              if (fail) throw new Error("No content source.");
              return { _hidden: [] };
            },
          },
        },
      },
      "@tanstack/react-start": {
        // The browser side of the build: the isomorphic function is its
        // client branch, and the server function is a request whose answer
        // is the handler's.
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
        _notFound?: boolean;
      }>;
    };
    return { router, reads, go, failReads: () => (fail = true) };
  }

  it("reads a matched page's content, and answers an unmatched address as not found without reading", async () => {
    const { reads, go } = site();
    const matched = await go("/about");
    expect(reads).toEqual(["/about"]);
    expect(matched.map((match) => match.status)).toEqual(["success", "success"]);

    const unmatched = await go("/no-such-page");
    expect(reads, "nothing is read for an unmatched address").toEqual(["/about"]);
    expect(unmatched.some((match) => match._notFound)).toBe(true);
    expect(unmatched.some((match) => match.status === "error")).toBe(false);
  });

  it("answers an unmatched address as not found even where no content can be read, and still fails a matched page", async () => {
    const { reads, go, failReads } = site();
    failReads();

    const unmatched = await go("/no-such-page");
    expect(reads).toEqual([]);
    expect(unmatched.some((match) => match._notFound)).toBe(true);
    expect(unmatched.some((match) => match.status === "error")).toBe(false);

    // Fail closed for a page that exists: the read's failure is the root's.
    const matched = await go("/about");
    expect(reads).toEqual(["/about"]);
    const rootMatch = matched.find((match) => match.routeId === "__root__")!;
    expect(rootMatch.status).toBe("error");
    expect(String(rootMatch.error)).toContain("MorphContentError");
  });
});
