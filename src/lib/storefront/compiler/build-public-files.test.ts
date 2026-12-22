// @vitest-environment node
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  markPublicFilesCommand,
  parseUnreadFiles,
  publicCopyDirectories,
  publicSourcePath,
  unreadFilesCommand,
  withPublicCopies,
} from "./build-public-files";

// The container is Linux: access times, O_NOATIME, GNU find.
describe.runIf(process.platform === "linux")(
  "which public files a build only copied, on a real shell",
  () => {
    const root = mkdtempSync(join(tmpdir(), "morph-public-files-"));
    const hook = join(root, "hook.cjs");
    const site = join(root, "site");
    const bash = (command: string) => {
      const ran = spawnSync("bash", ["-c", command], { encoding: "utf8" });
      return { code: ran.status, stdout: ran.stdout };
    };
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    /** Lays the site out, runs `script` as a build with the hook, and lists what stayed unread. */
    const build = (
      script: string,
      options: { file?: string; after?: string } = {},
    ) => {
      rmSync(site, { recursive: true, force: true });
      mkdirSync(join(site, "public/img"), { recursive: true });
      writeFileSync(join(site, "public/img/a.png"), "aaaa");
      writeFileSync(join(site, "public/b.bin"), "bb");
      expect(bash(markPublicFilesCommand(site, hook)).code).toBe(0);
      const entry = join(site, options.file ?? "build.mjs");
      mkdirSync(join(entry, ".."), { recursive: true });
      writeFileSync(
        entry,
        `import fs, { copyFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
fs.mkdirSync("dist/img", { recursive: true });
const copyAll = () => { for (const name of ["img/a.png", "b.bin"]) { if (statSync("public/" + name).isDirectory()) continue; copyFileSync("public/" + name, "dist/" + name); } };
${script}`,
      );
      const ran = spawnSync("node", [entry], {
        cwd: site,
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: `--require=${hook}` },
      });
      expect(ran.stderr).toBe("");
      if (options.after) bash(`cd ${site} && ${options.after}`);
      const listed = bash(unreadFilesCommand(site));
      expect(listed.code).toBe(0);
      return [...parseUnreadFiles(listed.stdout)].sort();
    };
    const all = [
      "dist/b.bin",
      "dist/img/a.png",
      "public/b.bin",
      "public/img/a.png",
    ];

    it("keeps the mark on a file that was only copied, and on its copy", () => {
      expect(build("copyAll();")).toEqual(all);
      expect(bash(`cat ${site}/dist/img/a.png ${site}/dist/b.bin`).stdout).toBe(
        "aaaabb",
      );
      expect(existsSync(join(site, "public/.morph-probe"))).toBe(false);
    });

    it("keeps it through every way Node copies a file", () => {
      expect(
        build(`await fs.promises.copyFile("public/b.bin", "dist/b.bin");
await new Promise((resolve, reject) => fs.copyFile("public/img/a.png", "dist/img/a.png", (error) => error ? reject(error) : resolve()));`),
      ).toEqual(all);
    });

    it.each([
      ["read before the copy", `fs.readFileSync("public/b.bin"); copyAll();`],
      ["read after the copy", `copyAll(); await readFile("public/b.bin");`],
      [
        "read by another program",
        `copyAll(); (await import("node:child_process")).execSync("cat public/b.bin");`,
      ],
      ["asked for its size", `copyAll(); void statSync("public/b.bin").size;`],
      [
        "asked for its size through a promise",
        `copyAll(); void (await fs.promises.stat("public/b.bin")).size;`,
      ],
    ])("drops it from a file the build %s", (_label, script) => {
      expect(build(script)).not.toContain("public/b.bin");
      expect(build(script)).toContain("public/img/a.png");
    });

    it("drops it from a copy that was read, even when its times are then set from the source", () => {
      expect(
        build(`copyAll(); fs.readFileSync("dist/b.bin");
const { atime, mtime } = fs.statSync("public/b.bin"); fs.utimesSync("dist/b.bin", atime, mtime);`),
      ).toEqual(all.filter((path) => path !== "dist/b.bin"));
    });

    it("drops it from a file copied in a way it does not know", () => {
      expect(
        build(`fs.cpSync("public", "dist", { recursive: true });`),
      ).toEqual([]);
    });

    // What Astro 7.5 does after every build (core/fs copyTimestamps).
    const timestamps = `copyAll();
for (const name of ["img/a.png", "b.bin"]) {
  const source = await fs.promises.stat("public/" + name), copy = await fs.promises.lstat("dist/" + name);
  if (source.size !== copy.size) throw new Error("size");
  for (const path of ["public/" + name, "dist/" + name]) { const file = await fs.promises.open(path, "r"); await file.read(Buffer.alloc(8), 0, 8, 0); await file.close(); }
  await fs.promises.utimes("dist/" + name, source.atime, source.mtime);
}`;

    it("does not count the framework's own comparison of a file with its copy", () => {
      expect(
        build(timestamps, { file: "node_modules/astro/dist/core/fs/index.js" }),
      ).toEqual(all);
      expect(build(timestamps)).toEqual([]);
    });

    it("leaves the shell it is written into as it was", () => {
      // The Sandbox SDK runs every command of a build in one shell.
      const after = "false; trap; pwd; echo alive";
      for (const command of [
        markPublicFilesCommand(site, hook),
        unreadFilesCommand(site),
      ]) {
        const ran = bash(`cd /; ${command} > /dev/null; ${after}`);
        expect(ran.stdout).toBe("/\nalive\n");
      }
    });

    it("turns access times on where the disk is mounted without them", () => {
      const tools = join(root, "noatime");
      const mounted = join(root, "mounted");
      mkdirSync(tools, { recursive: true });
      const tool = (name: string, script: string) =>
        writeFileSync(join(tools, name), `#!/bin/sh\n${script}\n`, {
          mode: 0o755,
        });
      // A read moves nothing until the disk is mounted again.
      tool("cat", `[ -e ${mounted} ] && exec /bin/cat "$@"; true`);
      tool("mount", `echo "$@" > ${mounted}`);
      const other = join(root, "remounted");
      cpSync(join(site, "public"), join(other, "public"), { recursive: true });
      const mark = `PATH=${tools}:$PATH; ${markPublicFilesCommand(other, hook)}`;
      expect(bash(mark).code).toBe(0);
      const target = bash(`stat -c %m ${other}`).stdout;
      expect(bash(`cat ${mounted}`).stdout).toBe(
        `-o remount,bind,atime,relatime ${target}`,
      );
      expect([
        ...parseUnreadFiles(bash(unreadFilesCommand(other)).stdout),
      ]).toContain("public/b.bin");

      // A disk that has them is left as it is.
      rmSync(mounted);
      tool("cat", `exec /bin/cat "$@"`);
      expect(bash(mark).code).toBe(0);
      expect(existsSync(mounted)).toBe(false);
    });

    it("answers no where reads leave access times alone", () => {
      const frozen = join(root, "bin");
      mkdirSync(frozen, { recursive: true });
      writeFileSync(join(frozen, "cat"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(frozen, "mount"), "#!/bin/sh\n", { mode: 0o755 });
      cpSync(join(site, "public"), join(root, "other/public"), {
        recursive: true,
      });
      expect(
        bash(
          `PATH=${frozen}:$PATH; ${markPublicFilesCommand(join(root, "other"), hook)}`,
        ).code,
      ).not.toBe(0);
    });
  },
);

describe("the artifacts that are untouched copies of public files", () => {
  const file = (path: string, sha256: string, size = 3) => ({
    path,
    sha256,
    size,
    mimeType: "image/png",
    read: async () => new Uint8Array(),
  });
  const source = (path: string, digest: string, sizeBytes = 3) => ({
    path,
    digest,
    sizeBytes,
  });
  const named = (
    artifacts: ReturnType<typeof file>[],
    binaryFiles: ReturnType<typeof source>[],
    unread: string[],
  ) =>
    withPublicCopies(artifacts, {
      unread: new Set(unread),
      outputPath: (artifact) => artifact.path.replace("runtime/client", "dist"),
      copyDirectories: ["runtime/client"],
      binaryFiles,
    })
      .filter((artifact) => artifact.publicCopy)
      .map((artifact) => artifact.path);

  it("names a copy when neither it nor its source was read", () => {
    const artifacts = [
      file("runtime/client/a.png", "a"),
      file("runtime/server/index.js", "s"),
    ];
    const sources = [source("public/a.png", "a")];
    expect(named(artifacts, sources, ["public/a.png", "dist/a.png"])).toEqual([
      "runtime/client/a.png",
    ]);
    expect(named(artifacts, sources, ["public/a.png"])).toEqual([]);
    expect(named(artifacts, sources, ["dist/a.png"])).toEqual([]);
  });

  it("names nothing whose bytes are not the source's, or whose source is not a binary file of the build", () => {
    const unread = ["public/a.png", "dist/a.png"];
    expect(
      named(
        [file("runtime/client/a.png", "b")],
        [source("public/a.png", "a")],
        unread,
      ),
    ).toEqual([]);
    expect(
      named(
        [file("runtime/client/a.png", "a", 4)],
        [source("public/a.png", "a")],
        unread,
      ),
    ).toEqual([]);
    expect(named([file("runtime/client/a.png", "a")], [], unread)).toEqual([]);
  });

  it("names none of a file's copies once its bytes are somewhere else too", () => {
    const unread = [
      "public/a.png",
      "dist/a.png",
      "public/twin.png",
      "dist/twin.png",
    ];
    const sources = [
      source("public/a.png", "a"),
      source("public/twin.png", "a"),
    ];
    const twins = [
      file("runtime/client/a.png", "a"),
      file("runtime/client/twin.png", "a"),
    ];
    expect(named(twins, sources, unread)).toEqual(
      twins.map(({ path }) => path),
    );
    expect(
      named([...twins, file("runtime/server/embedded", "a")], sources, unread),
    ).toEqual([]);
  });

  it("knows the directories a build copies to, and the source of a file in one", () => {
    const directories = publicCopyDirectories({
      clientAssetsDirectory: "runtime/client",
      previewEntry: "preview/index.html",
    });
    expect(directories).toEqual(["runtime/client", "preview"]);
    expect(publicSourcePath("runtime/client/img/a.png", directories)).toBe(
      "public/img/a.png",
    );
    expect(publicSourcePath("preview/img/a.png", directories)).toBe(
      "public/img/a.png",
    );
    expect(publicSourcePath("runtime/server/a.png", directories)).toBeNull();
    expect(publicCopyDirectories({ previewEntry: "index.html" })).toEqual([]);
    expect(publicCopyDirectories(undefined)).toEqual([]);
  });

  it("names both copies of a build that also builds its preview page", () => {
    const artifacts = [
      file("runtime/client/a.png", "a"),
      file("preview/a.png", "a"),
      file("preview/index.html", "h"),
    ];
    const names = (unread: string[]) =>
      withPublicCopies(artifacts, {
        unread: new Set(unread),
        outputPath: (artifact) => `dist/${artifact.path}`,
        copyDirectories: ["runtime/client", "preview"],
        binaryFiles: [source("public/a.png", "a")],
      }).flatMap((artifact) => (artifact.publicCopy ? [artifact.path] : []));
    const unread = [
      "public/a.png",
      "dist/runtime/client/a.png",
      "dist/preview/a.png",
    ];
    expect(names(unread)).toEqual(["runtime/client/a.png", "preview/a.png"]);
    // One copy was looked at: what was made of it is not known.
    expect(names(unread.slice(0, 2))).toEqual([]);
  });
});
