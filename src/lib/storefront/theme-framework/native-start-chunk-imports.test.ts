// @vitest-environment node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { chunkImports } from "./native-start-proof";

const read = (code: string, mode?: "script-or-module") =>
  chunkImports("dist/server/assets/a.js", code, "dist/server", mode);
const NONE = { static: [], dynamic: [], reserved: [], sentinels: [], strings: [] };

describe("what a built chunk imports", () => {
  it("finds every kind wherever it is written", () => {
    const code = `
      import a from "./b.js"; import "node:fs"; export * from "../index.js"; export { c } from "/assets/c.js";
      const load = () => { class A { static { import("./d.js"); } m() { return () => import(\`./e.js\`); } } };
      const o = { k: [require("./f.js")] };
      function g() { if (a) { switch (a) { case 1: import("@morph/sdk/start"); } } return import(\`@morph/sdk/\${a}\`); }
      for (const x of [import("./h.js")]) label: { import(a); }
    `;
    const found = read(code);
    expect(found.static).toEqual([
      "dist/server/assets/b.js",
      "dist/server/index.js",
      "dist/server/assets/c.js",
    ]);
    expect(found.dynamic).toEqual(
      ["d", "e", "f", "h"].map((name) => `dist/server/assets/${name}.js`),
    );
    expect(found.reserved).toEqual(["@morph/sdk/start", "<computed>"]);
  });

  it("takes only the exact sentinel statement", () => {
    const set = (value: string, target = "globalThis") =>
      `Reflect.set(${target}, Symbol.for("morph.sdk.sentinel"), ${value})`;
    expect(read(`${set('"one"')}; (() => { ${set("`two`")}, 0 })()`).sentinels).toEqual(["one", "two"]);
    for (const code of [
      JSON.stringify(set('"x"')),
      `/* ${set('"x"')} */`,
      set('"x"', "self"),
      set("x"),
      set('"x"').replace("Reflect.set", "Reflect?.set"),
      set('"x"').replace("Reflect.set(", "Reflect.set?.("),
      set('"x"').replace("Reflect.set", 'Reflect["set"]'),
    ]) {
      expect(read(code).sentinels, code).toEqual([]);
    }
  });

  it("keeps long strings, where an inline worker's code is", () => {
    const text = "w".repeat(64);
    expect(read(`f("${text}", \`${text}\`, "short")`).strings).toEqual([text, text]);
  });

  it("reads a public script as a module, else as a classic script, and refuses neither", () => {
    expect(read("with (a) { import('./x.js') }", "script-or-module")).toEqual({
      ...NONE,
      dynamic: ["dist/server/assets/x.js"],
    });
    expect(() => read("with (a) {}")).toThrow(/not JavaScript Morph can read/);
    expect(() => read("let let = (", "script-or-module")).toThrow(/public directory/);
    // What was found before the module reading failed is not counted twice.
    expect(read("import('./x.js'); with (a) {}", "script-or-module").dynamic).toHaveLength(1);
  });

  it("reads a chunk whose tree would not fit in the memory it has", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morph-chunk-"));
    try {
      await build({
        stdin: {
          contents: `import { chunkImports } from "./native-start-proof";
            const code = 'const table = () => { ' + "f({ a: [1, 2, 3], b: x => x.y.z(1) });".repeat(100_000) + ' }; import("./end.js");';
            console.log(code.length, JSON.stringify(chunkImports("out/a.js", code, "out").dynamic));`,
          resolveDir: __dirname,
          loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: path.join(dir, "read.mjs"),
        tsconfig: path.resolve("tsconfig.json"),
        logLevel: "silent",
      });
      // Its whole tree is several hundred megabytes.
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--max-old-space-size=80",
        path.join(dir, "read.mjs"),
      ]);
      expect(stdout.trim()).toMatch(/^3[0-9]{6} \["out\/end\.js"\]$/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
