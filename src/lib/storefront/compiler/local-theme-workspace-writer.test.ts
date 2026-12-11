// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalThemeWorkspaceWriter } from "./local-theme-workspace-writer";
import { materializeThemeSandboxWorkspace } from "./theme-sandbox-workspace";

/**
 * A Theme workspace on disk, laid out by the sandbox's own materializer.
 *
 * This is the claim the local preview transport rests on: laying out a
 * workspace is writing files, so the code that does it for a container does it
 * for a directory once it is given a writer. What is checked here is not "the
 * adapter writes files" but that the *materializer's* behaviour survives the
 * change of substrate — parent-first ordering, stale-file reconciliation, and
 * the things a dev server owns being left alone.
 *
 * Node environment: this exercises the real filesystem, not a jsdom shim.
 */

const roots: string[] = [];

async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "morph-theme-ws-"));
  roots.push(root);
  return { root, writer: new LocalThemeWorkspaceWriter({ root }) };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("materializing a Theme workspace into a local directory", () => {
  it("writes nested files, creating the directories first", async () => {
    const { root, writer } = await workspace();

    await materializeThemeSandboxWorkspace(writer, [
      { path: "/workspace/src/components/Hero.tsx", content: "hero" },
      { path: "/workspace/src/routes/index.tsx", content: "index" },
    ]);

    await expect(
      fs.readFile(path.join(root, "src/components/Hero.tsx"), "utf8"),
    ).resolves.toBe("hero");
    await expect(
      fs.readFile(path.join(root, "src/routes/index.tsx"), "utf8"),
    ).resolves.toBe("index");
  });

  it("removes what an older plan left, and leaves the dev server's own things", async () => {
    const { root, writer } = await workspace();
    // What a warm workspace has and a plan never names: dependencies, a Vite
    // cache. The materializer spares both by name, which is the same rule that
    // protects the sandbox image's toolchain.
    await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
    await fs.mkdir(path.join(root, ".vite"), { recursive: true });
    await fs.writeFile(path.join(root, ".vite/cache.json"), "{}");

    await materializeThemeSandboxWorkspace(writer, [
      { path: "/workspace/src/components/Hero.tsx", content: "hero" },
      { path: "/workspace/src/routes/index.tsx", content: "index" },
    ]);
    await materializeThemeSandboxWorkspace(writer, [
      { path: "/workspace/src/routes/index.tsx", content: "index" },
    ]);

    // Gone, because a deleted component could still satisfy an old import.
    await expect(
      fs.access(path.join(root, "src/components/Hero.tsx")),
    ).rejects.toThrow();
    await expect(
      fs.readFile(path.join(root, "src/routes/index.tsx"), "utf8"),
    ).resolves.toBe("index");
    // Kept: dependencies and the dev server's cache are not the plan's to remove.
    await expect(
      fs.access(path.join(root, "node_modules")),
    ).resolves.toBeUndefined();
    await expect(
      fs.readFile(path.join(root, ".vite/cache.json"), "utf8"),
    ).resolves.toBe("{}");
  });

  it("refuses a path that would escape the workspace root", async () => {
    const { writer } = await workspace();

    await expect(
      writer.writeFile("/workspace/../outside.txt", "nope"),
    ).rejects.toThrow(/outside the root/);
  });

  it("refuses a workspace root that is a symbolic link, and reconciles nothing through it", async () => {
    // Reconciliation deletes every file a plan does not name. Through a link
    // that would be the files of whatever the link points at (a toolchain
    // install, once a preview id could name one).
    const { root } = await workspace();
    const target = path.join(root, "target");
    await fs.mkdir(path.join(target, "pkg"), { recursive: true });
    await fs.writeFile(path.join(target, "pkg", "index.js"), "kept");
    const linked = path.join(root, "linked");
    await fs.symlink(target, linked, "dir");
    const writer = new LocalThemeWorkspaceWriter({ root: linked });

    await expect(
      materializeThemeSandboxWorkspace(writer, [
        { path: "/workspace/src/routes/index.tsx", content: "index" },
      ]),
    ).rejects.toThrow(/LOCAL_PREVIEW_WORKSPACE_ROOT_LINK/);
    await expect(
      writer.deleteFile("/workspace/pkg/index.js"),
    ).rejects.toThrow(/LOCAL_PREVIEW_WORKSPACE_ROOT_LINK/);
    await expect(
      fs.readFile(path.join(target, "pkg", "index.js"), "utf8"),
    ).resolves.toBe("kept");
    expect((await fs.readdir(target)).sort()).toEqual(["pkg"]);
  });
});

/**
 * A file the running dev server may be reading while it is replaced.
 *
 * CI run 47825403903: Vite compiled a route from a copy of the file cut at
 * byte 277 of 304 while a save was rewriting it in place, the hot import
 * failed, and the frame reloaded. A reader must see the old file or the new
 * one, never anything between.
 */
describe("replacing a file a dev server may be reading", () => {
  const ROUTE = "/workspace/src/routes/compat-other.tsx";

  it("never lets a concurrent reader see a partial file", async () => {
    const { root, writer } = await workspace();
    const target = path.join(root, "src/routes/compat-other.tsx");
    const short = "s".repeat(64 * 1024);
    const long = "L".repeat(1024 * 1024 + 7);
    await writer.mkdir("/workspace/src/routes", { recursive: true });
    await writer.writeFile(ROUTE, short);

    let writing = true;
    const torn: number[] = [];
    const reader = (async () => {
      let reads = 0;
      while (writing || reads === 0) {
        const text = await fs.readFile(target, "utf8");
        reads += 1;
        if (text !== short && text !== long) torn.push(text.length);
      }
      return reads;
    })();
    try {
      for (let round = 0; round < 60; round += 1) {
        await writer.writeFile(ROUTE, round % 2 === 0 ? long : short);
      }
    } finally {
      writing = false;
    }

    expect(await reader).toBeGreaterThan(0);
    expect(torn).toEqual([]);
  });

  it("replaces the file by one rename in its own directory, leaving nothing behind", async () => {
    const { root, writer } = await workspace();
    const dir = path.join(root, "src/routes");
    await writer.mkdir("/workspace/src/routes", { recursive: true });
    await writer.writeFile(ROUTE, "first");
    const before = await fs.stat(path.join(dir, "compat-other.tsx"));

    const renames: Array<[string, string]> = [];
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(((
      from: string,
      to: string,
    ) => {
      renames.push([String(from), String(to)]);
      return realRename(from, to);
    }) as never);
    try {
      await writer.writeFile(ROUTE, "second, longer");
    } finally {
      spy.mockRestore();
    }

    const after = await fs.stat(path.join(dir, "compat-other.tsx"));
    expect(after.ino).not.toBe(before.ino);
    expect(renames).toHaveLength(1);
    const [from, to] = renames[0]!;
    expect(to).toBe(path.join(dir, "compat-other.tsx"));
    // Same directory, so the rename never crosses a filesystem.
    expect(path.dirname(from)).toBe(dir);
    // A name neither TanStack's route generator nor a module graph takes:
    // dot-first (the generator skips dotfiles) and no module extension.
    expect(path.basename(from).startsWith(".")).toBe(true);
    expect(path.basename(from)).not.toMatch(/\.(m|c)?(j|t)sx?$|\.vue$|\.css$/);
    await expect(fs.readFile(to, "utf8")).resolves.toBe("second, longer");
    expect(await fs.readdir(dir)).toEqual(["compat-other.tsx"]);
  });

  it("keeps the mode of the file it replaces", async () => {
    const { root, writer } = await workspace();
    const target = path.join(root, "bin.sh");
    await writer.writeFile("/workspace/bin.sh", "#!/bin/sh\n");
    await fs.chmod(target, 0o755);

    await writer.writeFile("/workspace/bin.sh", "#!/bin/sh\necho\n");

    expect((await fs.stat(target)).mode & 0o777).toBe(0o755);
  });

  it("creates its temporary file with the mode of the file it replaces, never broader", async () => {
    const { root, writer } = await workspace();
    const target = path.join(root, "private.json");
    await writer.writeFile("/workspace/private.json", "{}");
    await fs.chmod(target, 0o600);

    // The temporary file's mode as it is the moment it exists, before
    // anything could chmod it.
    const created: number[] = [];
    const realWriteFile = fs.writeFile.bind(fs);
    const spy = vi.spyOn(fs, "writeFile").mockImplementation((async (
      file: string,
      ...rest: unknown[]
    ) => {
      await (realWriteFile as (...args: unknown[]) => Promise<void>)(file, ...rest);
      if (String(file).endsWith(".morph-write~")) {
        created.push((await fs.stat(String(file))).mode & 0o777);
      }
    }) as never);
    try {
      await writer.writeFile("/workspace/private.json", '{"secret":1}');
    } finally {
      spy.mockRestore();
    }

    expect(created).toEqual([0o600]);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
  });

  it("replaces a file whose name is as long as a filesystem allows", async () => {
    const { root, writer } = await workspace();
    // 255 bytes, the one-name limit of ext4, APFS and overlayfs, and within
    // the Theme path schema's 255 characters.
    const name = `${"a".repeat(251)}.tsx`;
    await writer.writeFile(`/workspace/${name}`, "first");

    await writer.writeFile(`/workspace/${name}`, "second");

    await expect(fs.readFile(path.join(root, name), "utf8")).resolves.toBe("second");
    expect(await fs.readdir(root)).toEqual([name]);
  });

  it("removes its temporary file when the replacement fails", async () => {
    const { root, writer } = await workspace();
    // A directory where the file would go: the rename cannot replace it.
    await fs.mkdir(path.join(root, "src/routes/taken.tsx"), { recursive: true });

    await expect(
      writer.writeFile("/workspace/src/routes/taken.tsx", "x"),
    ).rejects.toThrow();
    expect(await fs.readdir(path.join(root, "src/routes"))).toEqual(["taken.tsx"]);
  });
});
