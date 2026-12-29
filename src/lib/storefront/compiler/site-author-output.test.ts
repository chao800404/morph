// @vitest-environment node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHOR_SITE_OUTPUT_PATH,
  withAuthorSiteOutput,
} from "./site-author-output";
import { CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY } from "../theme-framework/cloudflare-build-output";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function workspace(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "author-output-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  const run = async (command: string) => {
    try {
      const { stdout } = await promisify(execFile)("sh", ["-c", command], { cwd: root });
      return { ok: true, stdout };
    } catch (error) {
      return { ok: false, stdout: String(error) };
    }
  };
  const read = (name: string) => fs.readFile(path.join(root, name), "utf8").catch(() => null);
  return { root, run, read };
}

describe("the site's output, as the author's own steps find it", () => {
  it.each(["dist/client", CLOUDFLARE_BUILD_OUTPUT_ASSETS_DIRECTORY])(
    "is dist/ while the steps run, and back in %s after them",
    async (real) => {
      const site = await workspace({
        [AUTHOR_SITE_OUTPUT_PATH]: `${real}\n`,
        [`${real}/index.html`]: "<!-- c --><p>hi</p>",
        "dist/keep.txt": "adapter",
      });
      const result = await withAuthorSiteOutput(site.run, async () => {
        expect(await site.read("dist/index.html")).toContain("hi");
        expect(await site.read("dist/client/index.html")).toBeNull();
        await fs.writeFile(path.join(site.root, "dist/index.html"), "<p>hi</p>");
        await fs.mkdir(path.join(site.root, "dist/pagefind"));
        await fs.writeFile(path.join(site.root, "dist/pagefind/pagefind.js"), "x");
        return { ok: true as const };
      });
      expect(result).toEqual({ ok: true });
      expect(await site.read(`${real}/index.html`)).toBe("<p>hi</p>");
      expect(await site.read(`${real}/pagefind/pagefind.js`)).toBe("x");
      expect(await site.read("dist/keep.txt")).toBe("adapter");
      expect(await site.read("dist/pagefind/pagefind.js")).toBeNull();
    },
  );

  it("is left where it is when the build recorded nothing, or another place", async () => {
    for (const record of [undefined, "../outside", "src"]) {
      const site = await workspace({
        ...(record ? { [AUTHOR_SITE_OUTPUT_PATH]: record } : {}),
        "dist/client/index.html": "a",
        "src/x": "b",
      });
      await withAuthorSiteOutput(site.run, async () => {
        expect(await site.read("dist/client/index.html")).toBe("a");
        expect(await site.read("src/x")).toBe("b");
        return { ok: true as const };
      });
      expect(await site.read("dist/client/index.html")).toBe("a");
    }
  });

  it("fails when the steps took dist away or made it a link", async () => {
    for (const command of ["rm -rf dist", "rm -rf dist && ln -s /tmp dist"]) {
      const site = await workspace({
        [AUTHOR_SITE_OUTPUT_PATH]: "dist/client",
        "dist/client/index.html": "a",
      });
      expect(
        await withAuthorSiteOutput(site.run, async () => {
          await site.run(command);
          return { ok: true as const };
        }),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("dist") });
    }
  });

  it("passes on a step's own failure", async () => {
    const site = await workspace({
      [AUTHOR_SITE_OUTPUT_PATH]: "dist/client",
      "dist/client/index.html": "a",
    });
    expect(
      await withAuthorSiteOutput(site.run, async () => ({ ok: false as const, reason: "no" })),
    ).toEqual({ ok: false, reason: "no" });
  });
});
