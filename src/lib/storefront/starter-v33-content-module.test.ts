// @vitest-environment node
import { createHash } from "node:crypto";
import * as ReactStart from "@tanstack/react-start";
import * as React from "react";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE,
  STARTER_THEME_CONTENT_MODULE_SOURCE,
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
