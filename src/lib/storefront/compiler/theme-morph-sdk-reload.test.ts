// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
type Middleware = {
  onRequest<T>(context: { request: Request }, next: () => Promise<T>): Promise<T>;
};
type Entry = { morphForRequest(): unknown };

let root: string;
const load = <T>(path: string) => import(/* @vite-ignore */ join(root, path)) as Promise<T>;
const middleware = () => load<Middleware>(THEME_MORPH_SDK_ASTRO_MIDDLEWARE);
const entry = () => load<Entry>(THEME_MORPH_SDK_MODULES["@morph/sdk/astro"]!);
const context = (origin: string) => ({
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
