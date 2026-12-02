// @vitest-environment node
import { describe, expect, it } from "vitest";
import { foreignRuntimeImports } from "../../../../scripts/route-manifest-runtime-imports.mjs";

describe("the route manifest runtime's import guard", () => {
  it("names an import that would not resolve inside a Theme workspace", () => {
    const source = [
      'import fs from "node:fs";',
      'import { join } from "node:path";',
      'import { parse } from "@babel/parser";',
      'import * as pathe from "pathe";',
    ].join("\n");
    expect(foreignRuntimeImports(source)).toEqual(["@babel/parser", "pathe"]);
  });

  it("passes a bundle whose imports are all Node builtins", () => {
    expect(
      foreignRuntimeImports('import fs from "node:fs";\nconst a = 1;\n'),
    ).toEqual([]);
  });
});
