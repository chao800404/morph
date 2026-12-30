// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  THEME_MORPH_SDK_ASTRO_MIDDLEWARE,
  THEME_MORPH_SDK_MODULES,
  themeMorphSdkAstroMiddlewareFile,
  themeMorphSdkFiles,
} from "./theme-morph-sdk";

/**
 * A dev server loads a module again after a save while a render, or Astro's
 * kept handler, still holds the copy from before: the page's `@morph/sdk/astro`
 * and the middleware are then of two loads. A draft read answered 500 "No
 * content source was configured." on staging (AstroWind, 2026-12-29).
 */
type Context = {
  request: Request;
  url: URL;
  routePattern?: string;
  params?: Record<string, string | undefined>;
};
type Middleware = {
  onRequest<T>(context: Context, next: () => Promise<T>): Promise<T>;
};
type Entry = {
  morphForRequest(): unknown;
  morph: { pages: { get(path: string): Promise<unknown> } };
};

let root: string;
const load = <T>(path: string) => import(/* @vite-ignore */ join(root, path)) as Promise<T>;
const middleware = () => load<Middleware>(THEME_MORPH_SDK_ASTRO_MIDDLEWARE);
const entry = () => load<Entry>(THEME_MORPH_SDK_MODULES["@morph/sdk/astro"]!);
const context = (origin: string): Context => ({
  url: new URL("https://theme.invalid/"),
  request: new Request("https://theme.invalid/", {
    headers: { "x-morph-content-origin": origin },
  }),
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "morph-sdk-reload-"));
  for (const file of [...themeMorphSdkFiles(), themeMorphSdkAstroMiddlewareFile()]) {
    mkdirSync(dirname(join(root, file.path)), { recursive: true });
    writeFileSync(join(root, file.path), file.content);
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a render whose modules were loaded at two times", () => {
  it("reads its source when only the page's SDK was loaded again", async () => {
    vi.resetModules();
    const before = await middleware();
    vi.resetModules();
    const page = await entry();

    await before.onRequest(context("https://draft.example"), async () => {
      expect(() => page.morphForRequest()).not.toThrow();
    });
  });

  it("reads its source when the middleware was loaded again behind Astro's kept handler", async () => {
    vi.resetModules();
    const before = await middleware();
    vi.resetModules();
    await middleware();
    const page = await entry();

    await before.onRequest(context("https://draft.example"), async () => {
      expect(() => page.morphForRequest()).not.toThrow();
    });
  });

  it("still has none outside a render", async () => {
    vi.resetModules();
    await middleware();
    const page = await entry();
    expect(() => page.morphForRequest()).toThrow("No content source was configured.");
  });
});

describe("a page Astro serves at a file's name (build.format)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each<[string, string, Record<string, string | undefined>, string]>([
    ["/", "/", {}, "/"],
    ["/about", "/about", {}, "/about"],
    ["/about/", "/about", {}, "/about/"],
    ["/about.html", "/about", {}, "/about"],
    ["/index.html", "/", {}, "/"],
    ["/docs/index.html", "/docs", {}, "/docs"],
    ["/docs/about.html", "/about", {}, "/docs/about"],
    ["/%E9%97%9C%E6%96%BC.html", "/關於", {}, "/%E9%97%9C%E6%96%BC"],
    ["/blog/one.html", "/blog/[slug]", { slug: "one" }, "/blog/one"],
    ["/blog.html", "/blog/[...path]", { path: undefined }, "/blog"],
    // Addresses of their own that end in ".html".
    ["/about.html", "/about.html", {}, "/about.html"],
    ["/about.html.html", "/about.html", {}, "/about.html"],
    ["/blog/one.html", "/blog/[slug].html", { slug: "one" }, "/blog/one.html"],
    ["/blog/one.html", "/blog/[slug]", { slug: "one.html" }, "/blog/one.html"],
  ])("reads %s of the route %s %j as %s", async (path, routePattern, params, expected) => {
    vi.resetModules();
    const { onRequest } = await middleware();
    const { morph } = await entry();
    const asked: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      asked.push(new URL(String(input instanceof Request ? input.url : input)).searchParams.get("path"));
      return Response.json({ slots: {}, hiddenSlots: [] });
    });
    await onRequest(
      { ...context("https://draft.example"), url: new URL(path, "https://theme.invalid"), routePattern, params },
      async () => {
        await morph.pages.get(path);
        await morph.pages.get("/other.html");
      },
    );
    // Only the page's own address is translated, never another it names.
    expect(asked).toEqual([expected, "/other.html"]);
  });
});
