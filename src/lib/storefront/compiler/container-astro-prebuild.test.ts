// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AstroPrebuildStep } from "../theme-framework/astro-prebuild-scripts";
import {
  runContainerAstroPrebuild,
  runPreviewContainerAstroPrebuild,
} from "./container-astro-prebuild";

const script = (name: string): AstroPrebuildStep => ({
  kind: "script",
  path: `scripts/${name}`,
});
const tools = (binRoot: string) => ({
  binRoot,
  configPath: ".morph/astro.config.mjs",
  env: { NODE_ENV: "production" },
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** The container's shell, played by this machine's own. */
const session = {
  exec: (
    command: string,
    options?: { cwd?: string; env?: Record<string, string> },
  ) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("bash", ["-c", command], {
        cwd: options?.cwd,
        env: { PATH: process.env.PATH, ...options?.env } as unknown as NodeJS.ProcessEnv,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (code) => resolve({ exitCode: code ?? 137, stdout, stderr }));
    }),
};

async function workspace(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "morph-container-prebuild-"));
  dirs.push(root);
  for (const [name, content] of Object.entries({
    ".morph/astro.config.mjs": "export default {};",
    "src/page.astro": "<h1>Hello</h1>",
    "public/logo.png": "logo",
    // A site's own packages, reduced to what a step calls.
    "node_modules/.bin/astro": `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "check") process.exit(fs.existsSync("type-error") ? 1 : 0);
fs.mkdirSync(".astro", { recursive: true });
fs.writeFileSync(".astro/types.d.ts", "synced");
`,
    "node_modules/.bin/package.json": '{"type":"module"}',
    ...files,
  })) {
    const full = path.join(root, name);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  await fs.chmod(path.join(root, "node_modules/.bin/astro"), 0o755);
  return root;
}

async function digests(root: string) {
  const found: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isSymbolicLink()) found[rel] = `link:${await fs.readlink(full)}`;
      else if (entry.isDirectory()) await walk(full);
      else found[rel] = createHash("sha256").update(await fs.readFile(full)).digest("hex");
    }
  };
  await walk(root);
  return found;
}

const write = (file: string, content = "generated") =>
  `import fs from "node:fs"; import path from "node:path";
fs.mkdirSync(path.dirname("${file}"), { recursive: true }); fs.writeFileSync("${file}", ${JSON.stringify(content)});`;

it("validates every path before launch and stops after an unsuccessful generator", async () => {
  const exec = vi.fn(async () => ({ success: false }));
  const run = (name: string) =>
    runContainerAstroPrebuild(
      { exec },
      "/workspace",
      [script("a.js"), script(name)],
      tools("/pkgs"),
      () => 2000,
    );
  expect((await run("x.js;echo x")).ok).toBe(false);
  expect(exec).not.toHaveBeenCalled();
  expect((await run("b.mjs")).ok).toBe(false);
  expect(exec).toHaveBeenCalledTimes(1);
});

describe("a build's steps", () => {
  // Each later script reads what the steps before it wrote or cleared.
  const files = {
    "package.json": '{"type":"module"}',
    "scripts/a.mjs": write("dist/old.json"),
    "scripts/b.mjs": `import fs from "node:fs";
fs.mkdirSync("public/out", { recursive: true });
fs.writeFileSync("public/out/seen.json", JSON.stringify({
  old: fs.existsSync("dist/old.json"),
  types: fs.existsSync(".astro/types.d.ts") && fs.readFileSync(".astro/types.d.ts", "utf8"),
}));`,
  };
  const steps: AstroPrebuildStep[] = [
    script("a.mjs"),
    { kind: "clean", path: "dist" },
    { kind: "sync" },
    script("b.mjs"),
  ];

  it("leave byte for byte what the author's own command leaves", async () => {
    const native = await workspace(files);
    const command = "node scripts/a.mjs && rm -rf dist && astro sync && node scripts/b.mjs";
    const ran = await session.exec(command, {
      cwd: native,
      env: { PATH: `${native}/node_modules/.bin:${process.env.PATH}` },
    });
    expect(ran.exitCode, ran.stderr).toBe(0);

    const morph = await workspace(files);
    expect(
      await runContainerAstroPrebuild(session, morph, steps, tools(morph), () => 30_000),
    ).toEqual({ ok: true });
    expect(await digests(morph)).toEqual(await digests(native));
    expect(await fs.readFile(path.join(morph, "public/out/seen.json"), "utf8")).toBe(
      '{"old":false,"types":"synced"}',
    );
  });

  it("stop at the site's own check, and name a missing checker", async () => {
    const check: AstroPrebuildStep[] = [{ kind: "check", tool: "astro" }];
    const root = await workspace({ "type-error": "" });
    const run = () =>
      runContainerAstroPrebuild(session, root, check, tools(root), () => 30_000);
    expect(await run()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("needs @astrojs/check and typescript"),
    });
    for (const name of ["@astrojs/check", "typescript"]) {
      await fs.mkdir(path.join(root, "node_modules", name), { recursive: true });
    }
    expect(await run()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('"astro check" failed'),
    });
    await fs.rm(path.join(root, "type-error"));
    expect(await run()).toEqual({ ok: true });
  });
});

// The preview container is Linux; comparing with `tar -d` is GNU tar's.
const hasGnuTar = spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout?.includes("GNU tar");

describe.skipIf(!hasGnuTar)("a preview's steps", () => {
  const run = (root: string, names: string[], remaining = 30_000) =>
    runPreviewContainerAstroPrebuild(
      session,
      root,
      names.map(script),
      tools(root),
      () => remaining,
    );

  it("keep complete outputs", async () => {
    const root = await workspace({ "scripts/ok.mjs": write("public/gen/a.txt") });
    const before = await digests(root);
    expect(await run(root, ["ok.mjs"])).toEqual({ ok: true });
    const { "public/gen/a.txt": made, ...rest } = await digests(root);
    expect(made).toBeDefined();
    expect(rest).toEqual(before);
  });

  it.each([
    ["half its images are written", ["half.mjs"], "failed"],
    ["the second script fails", ["ok.mjs", "half.mjs"], "failed"],
    ["a source file is overwritten", ["source.mjs"], "src/page.astro"],
    ["a public file is overwritten", ["public.mjs"], "public/logo.png"],
    ["a source file is removed", ["remove.mjs"], "src/page.astro"],
    ["Morph's own file is overwritten", ["config.mjs"], ".morph/astro.config.mjs"],
    ["a file is added beside Morph's", ["morph.mjs"], ".morph/added.json"],
    ["a link is added", ["link.mjs"], "public/link"],
    ["a script never ends", ["ok.mjs", "hang.mjs"], "did not finish"],
  ])("put the workspace back when %s", async (_case, names, said) => {
    const root = await workspace({
      "scripts/ok.mjs": write("public/gen/a.txt"),
      "scripts/half.mjs": `${write("public/gen/b.txt")}\nthrow new Error("half");`,
      "scripts/source.mjs": write("src/page.astro", "changed"),
      "scripts/public.mjs": write("public/logo.png", "evil"),
      "scripts/remove.mjs": 'import fs from "node:fs"; fs.rmSync("src/page.astro");',
      "scripts/config.mjs": write(".morph/astro.config.mjs", "changed"),
      "scripts/morph.mjs": write(".morph/added.json"),
      "scripts/link.mjs": 'import fs from "node:fs"; fs.symlinkSync("/etc", "public/link");',
      "scripts/hang.mjs": `${write("public/gen/c.txt")}\nsetInterval(() => fs.writeFileSync("public/gen/late.txt", "late"), 100);`,
    });
    const before = await digests(root);
    const result = await run(root, names, names.includes("hang.mjs") ? 2_000 : 30_000);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(said) });
    expect(result).not.toHaveProperty("unusable");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await digests(root)).toEqual(before);
  });

  it("say so when the workspace cannot be put back", async () => {
    const root = await workspace({ "scripts/bad.mjs": 'throw new Error("no");' });
    const broken = {
      exec: async (...args: Parameters<typeof session.exec>) =>
        args[0].includes("tar -xf")
          ? { exitCode: 1, stdout: "", stderr: "disk full" }
          : session.exec(...args),
    };
    expect(
      await runPreviewContainerAstroPrebuild(
        broken,
        root,
        [script("bad.mjs")],
        tools(root),
        () => 30_000,
      ),
    ).toMatchObject({ ok: false, unusable: true });
  });
});

it("stops author steps on a failed offline command and includes the step", async () => {
  const { runContainerAuthorSteps } = await import("./container-astro-prebuild");
  const commands:string[]=[];
  const result=await runContainerAuthorSteps({exec:async (cmd:string)=>{
    commands.push(cmd);
    return {success:false,exitCode:1,stderr:"missing file"};
  }},"/workspace",[["node","tasks/check.mjs"],["never"]],"/opt/deps",()=>5000);
  expect(commands).toHaveLength(1);
  expect(commands[0]).toContain("author-offline.mjs");
  expect(result).toMatchObject({ok:false,reason:expect.stringContaining("node tasks/check.mjs")});
});

it("tells of each author step that ran, in order", async () => {
  const { runContainerAuthorSteps } = await import("./container-astro-prebuild");
  const ran: string[] = [];
  const result = await runContainerAuthorSteps(
    { exec: async () => ({ success: true, exitCode: 0, stdout: "", stderr: "" }) },
    "/workspace",
    [["astro", "check"], ["rm", "-rf", "dist"]],
    "/opt/deps",
    () => 5000,
    (step) => ran.push(step),
  );
  expect(result).toEqual({ ok: true });
  expect(ran).toEqual(["astro check", "rm -rf dist"]);
});
