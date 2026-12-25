// @vitest-environment node
/**
 * The site's own formatting, against what Prettier itself resolves from the
 * same files on disk.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getFileInfo, resolveConfig } from "prettier";
import { afterEach, describe, expect, it } from "vitest";

import {
  isFormattablePath,
  readSiteFormat,
  type FormatConfigFile,
} from "./editor-code-format-config";
import { formatEditorCode, formatEditorCodeNow } from "./editor-code-formatter";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});

const toFiles = (files: Record<string, string>): FormatConfigFile[] =>
  Object.entries(files).map(([path, content]) => ({ path, content }));

async function onDisk(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "morph-format-"));
  folders.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const EDITOR_CONFIG = `root = true
[*]
indent_style = space
indent_size = 4
max_line_length = 100
[*.{ts,tsx}]
indent_style = tab
end_of_line = lf
[docs/**.json]
indent_size = 8
`;

describe("the site's formatting, as Prettier resolves it", () => {
  const cases: Record<string, Record<string, string>> = {
    "JSON .prettierrc": { ".prettierrc": `{ "semi": false, "tabWidth": 4 }` },
    "YAML .prettierrc": {
      ".prettierrc": "singleQuote: true\nprintWidth: 60\n",
    },
    "a trailing comma": { ".prettierrc": `{\n  "semi": false,\n}` },
    "an empty file": { ".prettierrc": "" },
    "JSON5 with comments": {
      ".prettierrc.json5": `{\n  // ours\n  semi: false,\n}`,
    },
    "package.json": {
      "package.json": `{"name":"site","prettier":{"singleQuote":true}}`,
      ".prettierrc": `{"semi":false}`,
    },
    "a package.json that only depends on Prettier": {
      "package.json": `{"devDependencies":{"prettier":"3"}}`,
      ".prettierrc": `{"semi":false}`,
    },
    "an ES module": {
      "prettier.config.mjs": `/** @type {import("prettier").Config} */\nconst config = { singleQuote: true };\nexport default config;\n`,
    },
    "a CommonJS module": {
      ".prettierrc.cjs": `module.exports = { semi: false };\n`,
    },
    "the nearest folder": {
      ".prettierrc": `{"semi":false}`,
      "src/.prettierrc.json": `{"singleQuote":true}`,
    },
    overrides: {
      ".prettierrc": JSON.stringify({
        semi: false,
        overrides: [
          { files: "*.{ts,tsx}", options: { tabWidth: 3 } },
          {
            files: ["src/**/*.tsx"],
            excludeFiles: "src/a/Hero.tsx",
            options: { printWidth: 50 },
          },
          { files: "*.css", options: { singleQuote: true } },
        ],
      }),
    },
    "EditorConfig under it": {
      ".prettierrc": `{"printWidth":90}`,
      ".editorconfig": EDITOR_CONFIG,
    },
  };
  const paths = [
    "src/a/Hero.tsx",
    "src/b/List.tsx",
    "src/site.css",
    "docs/a.json",
  ];

  it.each(Object.entries(cases))("%s", async (_name, files) => {
    const root = await onDisk(files);
    for (const path of paths) {
      const site = await readSiteFormat(path, toFiles(files));
      const expected = await resolveConfig(join(root, path), {
        editorconfig: true,
        useCache: false,
      });
      expect(site, path).toEqual({
        kind: "configured",
        options: expected,
        missingPlugins: [],
      });
    }
  });

  it("leaves out what .prettierignore names", async () => {
    const files = {
      ".prettierrc": "{}",
      ".prettierignore":
        "# ours\nsrc/vendor/\n*.min.css\n/a.css\n!keep.min.css\n",
    };
    const root = await onDisk(files);
    for (const path of [
      "src/vendor/x.ts",
      "src/site.min.css",
      "src/keep.min.css",
      "a.css",
      "src/a.css",
    ]) {
      const site = await readSiteFormat(path, toFiles(files));
      const { ignored } = await getFileInfo(join(root, path), {
        ignorePath: join(root, ".prettierignore"),
      });
      expect(site.kind === "ignored", path).toBe(ignored);
    }
  });

  it.each([
    ["a shared package", { "package.json": `{"prettier":"@acme/prettier"}` }],
    [
      "a computed module",
      { "prettier.config.js": `export default { semi: !process.env.CI };` },
    ],
    [
      "a module that imports its base",
      {
        "prettier.config.js": `import base from "x";\nexport default { ...base };`,
      },
    ],
    ["TOML", { ".prettierrc.toml": "semi = false\n" }],
    ["broken JSON", { ".prettierrc": `{"semi": ` }],
    ["comments in JSON", { ".prettierrc.json": `{"semi":false} // ours` }],
  ])("does not follow %s", async (_name, files) => {
    const list = toFiles(files as Record<string, string>);
    expect((await readSiteFormat("src/a.ts", list)).kind).toBe("unreadable");
    await expect(formatEditorCode("a  =  1", "src/a.ts", list)).resolves.toBe(
      "a  =  1",
    );
    const now = await formatEditorCodeNow("a  =  1", "src/a.ts", list);
    expect(now.content).toBe("a  =  1");
    expect(now.note).toContain("cannot be read");
  });
});

describe("a save and the Format command", () => {
  const typed = "const a = {b:1}\n";

  it("a save writes the text as typed when the site configures nothing", async () => {
    for (const files of [[], toFiles({ ".editorconfig": EDITOR_CONFIG })]) {
      await expect(formatEditorCode(typed, "src/a.ts", files)).resolves.toBe(
        typed,
      );
    }
  });

  it("a save formats as the site configures it", async () => {
    await expect(
      formatEditorCode(
        typed,
        "src/a.ts",
        toFiles({ ".prettierrc": `{"semi":false,"bracketSpacing":false}` }),
      ),
    ).resolves.toBe("const a = {b: 1}\n");
  });

  it("the command formats without a configuration, keeping EditorConfig", async () => {
    await expect(formatEditorCodeNow(typed, "src/a.ts", [])).resolves.toEqual({
      content: "const a = { b: 1 };\n",
      note: null,
    });
    const { content } = await formatEditorCodeNow(
      "function f(){return 1}",
      "src/a.ts",
      toFiles({ ".editorconfig": EDITOR_CONFIG }),
    );
    expect(content).toBe("function f() {\n\treturn 1;\n}\n");
  });

  it("a plugin that cannot run here stops a save, and the command names it", async () => {
    const files = toFiles({
      ".prettierrc": `{"plugins":["prettier-plugin-astro","prettier-plugin-tailwindcss"]}`,
    });
    await expect(formatEditorCode(typed, "src/a.ts", files)).resolves.toBe(
      typed,
    );
    await expect(
      formatEditorCodeNow(typed, "src/a.ts", files),
    ).resolves.toEqual({
      content: "const a = { b: 1 };\n",
      note: "Formatted without prettier-plugin-tailwindcss.",
    });
  });

  it("a plugin for another language stops nothing", async () => {
    const files = toFiles({
      ".prettierrc": `{"plugins":["prettier-plugin-astro"]}`,
    });
    await expect(formatEditorCode(typed, "src/a.ts", files)).resolves.toBe(
      "const a = { b: 1 };\n",
    );
  });

  it("names the files it can format", () => {
    expect(
      ["a.tsx", "a.mjs", "a.scss", "a.json"].every(isFormattablePath),
    ).toBe(true);
    expect(["a.astro", "a.md", ".gitignore"].some(isFormattablePath)).toBe(
      false,
    );
  });
});
