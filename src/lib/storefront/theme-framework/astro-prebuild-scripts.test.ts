import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { planNativeAstroBuild } from "./astro-native-build";
import {
  astroPrebuildStepLabel,
  planAstroPrebuildScripts,
  prebuildOfflinePreloadSource,
  previewPrebuildSteps,
} from "./astro-prebuild-scripts";

function astroBaseFiles(scripts: Record<string, unknown>, extra: Array<{ path: string; content: string }> = []) {
  return [
    {
      path: "package.json",
      content: JSON.stringify({
        name: "sample-astro",
        type: "module",
        scripts,
        dependencies: { astro: "^6.1.1" },
      }),
    },
    {
      path: "astro.config.mjs",
      content: `import { defineConfig } from "astro/config";\nexport default defineConfig({ output: "static" });\n`,
    },
    {
      path: "src/pages/index.astro",
      content: `<h1>Hello</h1>\n`,
    },
    ...extra,
  ];
}

describe("planAstroPrebuildScripts", () => {
  it("returns none when scripts.prebuild is absent or empty", () => {
    expect(planAstroPrebuildScripts(astroBaseFiles({ build: "astro build" }))).toEqual({
      kind: "none",
      hasPredev: false,
    });
    expect(planAstroPrebuildScripts(astroBaseFiles({ prebuild: "   ", predev: "node scripts/a.mjs" }))).toEqual({
      kind: "none",
      hasPredev: true,
      predevScript: "node scripts/a.mjs",
    });
  });

  it("accepts a single literal node scripts/<name>.mjs step", () => {
    const plan = planAstroPrebuildScripts(
      astroBaseFiles(
        { prebuild: "node scripts/gen.mjs", build: "astro build" },
        [{ path: "scripts/gen.mjs", content: "console.log('ok');" }],
      ),
    );
    expect(plan).toEqual({
      kind: "steps",
      steps: [{ kind: "script", path: "scripts/gen.mjs" }],
      hasPredev: false,
    });
  });

  it("accepts multi-step && chains of existing literal scripts and reports predev metadata", () => {
    const plan = planAstroPrebuildScripts(
      astroBaseFiles(
        {
          predev: "node scripts/generate-responsive-images.mjs",
          prebuild:
            "node scripts/generate-responsive-images.mjs && node scripts/generate-og-images.mjs && node scripts/generate-agent-skills.mjs",
          build: "astro build",
        },
        [
          { path: "scripts/generate-responsive-images.mjs", content: "" },
          { path: "scripts/generate-og-images.mjs", content: "" },
          { path: "scripts/generate-agent-skills.mjs", content: "" },
        ],
      ),
    );
    expect(plan).toEqual({
      kind: "steps",
      steps: [
        { kind: "script", path: "scripts/generate-responsive-images.mjs" },
        { kind: "script", path: "scripts/generate-og-images.mjs" },
        { kind: "script", path: "scripts/generate-agent-skills.mjs" },
      ],
      hasPredev: true,
      predevScript: "node scripts/generate-responsive-images.mjs",
    });
  });

  it.each([
    ["semicolon chaining", "node scripts/a.mjs; rm -rf /"],
    ["pipe", "node scripts/a.mjs | cat"],
    ["command substitution", "node scripts/$(whoami).mjs"],
    ["single ampersand background", "node scripts/a.mjs &"],
    ["flags", "node --eval console.log(1)"],
    ["arbitrary binary", "curl https://example.com"],
    ["rm command", "rm -rf public/images"],
    ["path traversal", "node scripts/../evil.mjs"],
    ["quoted path", 'node "scripts/a.mjs"'],
    ["missing script file", "node scripts/missing.mjs"],
    ["nested unsupported subdir", "node scripts/sub/a.mjs"],
    ["non-script directory", "node tools/a.mjs"],
  ])("refuses unsupported prebuild: %s", (_label, prebuild) => {
    const plan = planAstroPrebuildScripts(
      astroBaseFiles(
        { prebuild, build: "astro build" },
        [{ path: "scripts/a.mjs", content: "" }],
      ),
    );
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") {
      expect(plan.refusal.code).toBe("NATIVE_PREBUILD_UNSUPPORTED");
    }
  });

  const labels = (prebuild: string) => {
    const plan = planAstroPrebuildScripts(
      astroBaseFiles({ prebuild }, [
        { path: "scripts/a.mjs", content: "" },
        { path: "scripts/b.mjs", content: "" },
      ]),
    );
    return plan.kind === "steps"
      ? {
          build: plan.steps.map(astroPrebuildStepLabel),
          preview: previewPrebuildSteps(plan.steps).map(astroPrebuildStepLabel),
        }
      : plan.kind;
  };

  it.each([
    // The site's own gate: a build runs it, a preview does not.
    ["astro check && tsc --noEmit", ["astro check", "tsc --noEmit"], []],
    [
      "astro check && node scripts/a.mjs",
      ["astro check", "node scripts/a.mjs"],
      ["node scripts/a.mjs"],
    ],
    // `astro build` syncs first itself; a script has no one else to do it.
    [
      "astro sync && node scripts/a.mjs && astro sync",
      ["astro sync", "node scripts/a.mjs"],
      ["astro sync", "node scripts/a.mjs"],
    ],
    [
      "node scripts/a.mjs && rimraf ./dist && node scripts/b.mjs",
      ["node scripts/a.mjs", "rm -rf dist", "node scripts/b.mjs"],
      ["node scripts/a.mjs", "rm -rf dist", "node scripts/b.mjs"],
    ],
    ["rm -rf .astro/", ["rm -rf .astro"], []],
    ["astro sync && tsc --noEmit", ["astro sync", "tsc --noEmit"], []],
  ])("keeps each step in the author's order: %s", (prebuild, build, preview) => {
    expect(labels(prebuild)).toEqual({ build, preview });
  });

  it("leaves a lone sync to astro build", () => {
    expect(labels("astro sync")).toBe("none");
  });

  it.each([
    ["astro check && astro build", [["astro","check"]], []],
    ["tsc && astro build", [["tsc"]], []],
    ["astro build", [], []],
    ["astro build && astro check", [], [["astro","check"]]],
  ] as const)("plans the actual check instead of warning and skipping: %s", (build,before,after) => {
    const plan = planNativeAstroBuild(astroBaseFiles({ build }));
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.authorSteps).toEqual(build === "astro build" ? undefined : {before,after});
    expect(plan.warnings?.map(w=>w.code) ?? []).not.toContain("NATIVE_BUILD_CHECK_NOT_RUN");
  });

  it("refuses a step that goes through a package runner", () => {
    const files = astroBaseFiles({ prebuild: "npx astro check", build: "astro build" });
    expect(planAstroPrebuildScripts(files)).toMatchObject({
      kind: "refused",
      refusal: { code: "NATIVE_PREBUILD_UNSUPPORTED" },
    });
  });

  it.each([
    "tsc",
    "astro build",
    "rm -rf dist src",
    "rm -rf dist/../src",
    "astro check && curl https://example.com",
  ])("refuses a step that does more: %s", (prebuild) => {
    expect(planAstroPrebuildScripts(astroBaseFiles({ prebuild })).kind).toBe(
      "refused",
    );
  });

  it("refuses exceeding step limit (9 steps)", () => {
    const names = Array.from({ length: 9 }, (_, i) => `scripts/s${i}.mjs`);
    const plan = planAstroPrebuildScripts(
      astroBaseFiles(
        { prebuild: names.map((n) => `node ${n}`).join(" && ") },
        names.map((path) => ({ path, content: "" })),
      ),
    );
    expect(plan.kind).toBe("refused");
    if (plan.kind === "refused") {
      expect(plan.refusal.message).toMatch(/exceeding the limit of 8/);
    }
  });

  it("wires prebuildSteps into planNativeAstroBuild and refuses unsupported prebuild", () => {
    const ok = planNativeAstroBuild(
      astroBaseFiles(
        {
          predev: "node scripts/gen.mjs",
          prebuild: "node scripts/gen.mjs",
          build: "astro build",
        },
        [{ path: "scripts/gen.mjs", content: "console.log('hi');" }],
      ),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.prebuildSteps).toEqual([{ kind: "script", path: "scripts/gen.mjs" }]);
      expect(ok.warnings?.some((w) => w.code === "NATIVE_PREDEV_NOT_AUTO_RUN")).toBe(true);
    }

    const bad = planNativeAstroBuild(
      astroBaseFiles({
        prebuild: "node scripts/gen.mjs && curl https://example.com",
        build: "astro build",
      }),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("NATIVE_PREBUILD_UNSUPPORTED");
    }
  });

  it("blocks outbound network access via prebuildOfflinePreloadSource", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morph-prebuild-net-"));
    try {
      const preload = path.join(tmp, "preload.mjs");
      const script = path.join(tmp, "probe.mjs");
      fs.writeFileSync(preload, prebuildOfflinePreloadSource(), "utf8");
      fs.writeFileSync(
        script,
        `import http from "node:http";
import childProcess from "node:child_process";
let fetchErr = "";
try { await fetch("https://example.com"); } catch (e) { fetchErr = String(e); }
let httpErr = "";
try { http.request("http://example.com"); } catch (e) { httpErr = String(e); }
let spawnErr = "";
try { childProcess.spawn("sh", ["-c", "echo hi"]); } catch (e) { spawnErr = String(e); }
console.log(JSON.stringify({ fetchErr, httpErr, spawnErr }));
`,
        "utf8",
      );
      const out = execFileSync(
        process.execPath,
        ["--unhandled-rejections=strict", "--import", preload, script],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(out.trim()) as {
        fetchErr: string;
        httpErr: string;
        spawnErr: string;
      };
      expect(parsed.fetchErr).toMatch(/NATIVE_PREBUILD_NETWORK_BLOCKED/);
      expect(parsed.httpErr).toMatch(/NATIVE_PREBUILD_NETWORK_BLOCKED/);
      expect(parsed.spawnErr).toMatch(/NATIVE_PREBUILD_SUBPROCESS_BLOCKED/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("traces workspace file and directory reads while keeping network and child_process blocked", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morph-prebuild-trace-"));
    try {
      fs.mkdirSync(path.join(tmp, "data"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "data/items.json"), "[]", "utf8");
      const preload = path.join(tmp, "preload.mjs");
      const trace = path.join(tmp, ".morph/trace.jsonl");
      const script = path.join(tmp, "gen.mjs");
      fs.writeFileSync(
        preload,
        prebuildOfflinePreloadSource({ workspaceRoot: tmp, traceFile: trace }),
        "utf8",
      );
      fs.writeFileSync(
        script,
        `import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import childProcess from "node:child_process";
await readdir("data");
readFileSync("data/items.json", "utf8");
let netErr = "";
try { await fetch("https://example.com"); } catch (e) { netErr = String(e); }
let cpErr = "";
try { childProcess.execSync("echo x"); } catch (e) { cpErr = String(e); }
console.log(JSON.stringify({ netErr, cpErr }));
`,
        "utf8",
      );
      const out = execFileSync(
        process.execPath,
        ["--unhandled-rejections=strict", "--import", preload, script],
        { cwd: tmp, encoding: "utf8" },
      );
      const parsed = JSON.parse(out.trim()) as { netErr: string; cpErr: string };
      expect(parsed.netErr).toMatch(/NATIVE_PREBUILD_NETWORK_BLOCKED/);
      expect(parsed.cpErr).toMatch(/NATIVE_PREBUILD_SUBPROCESS_BLOCKED/);
      const lines = fs
        .readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; path: string; recursive?: boolean });
      expect(lines).toContainEqual({ kind: "dir", path: "data" });
      expect(lines).toContainEqual({ kind: "file", path: "data/items.json" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("ordered author steps", () => {
  it("keeps checks before and local commands after Astro, including postbuild", () => {
    expect(planNativeAstroBuild(astroBaseFiles({
      build: "astro check && astro build && indexer --site dist",
      postbuild: "node copy.mjs",
    }, [{ path: "copy.mjs", content: "export {}" }]))).toMatchObject({
      ok: true,
      authorSteps: { before: [["astro","check"]], after: [["indexer","--site","dist"],["node","copy.mjs"]] },
    });
  });
  it.each(["astro build && node ../bad.js", "astro build | cat", "astro build && curl http://host", "astro build && astro build", "astro build && node $(echo)", "astro build &&", "wrangler types && astro build", "PUBLIC_X=1 astro build"])("runs no part of %s, and says so", build => {
    const plan = planNativeAstroBuild(astroBaseFiles({ build }));
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.authorSteps).toBeUndefined();
    expect(plan.command.slice(0, 2)).toEqual(["astro", "build"]);
    expect(plan.warnings?.map((w) => w.code)).toContain("NATIVE_BUILD_STEPS_NOT_RUN");
  });
  it("names every step it did not run, through the pre and post scripts", () => {
    const plan = planNativeAstroBuild(astroBaseFiles({
      build: "astro check && astro build | cat && node verify.mjs",
      postbuild: "node copy.mjs",
    }));
    if (!plan.ok) throw new Error(plan.message);
    const message = plan.warnings?.find((w) => w.code === "NATIVE_BUILD_STEPS_NOT_RUN")?.message;
    for (const step of ["`astro check`", "`astro build | cat`", "`node verify.mjs`", "`node copy.mjs`"])
      expect(message).toContain(step);
  });
  it.each([
    ["rm -rf dist && astro build", [["rm", "-rf", "dist"]], []],
    ["astro build && cp -r extra dist/extra", [], [["cp", "-r", "extra", "dist/extra"]]],
    ["cross-env NODE_ENV=production astro build", [], []],
    ["NODE_OPTIONS=--max-old-space-size=8192 astro build && npx indexer --site dist", [], [["indexer", "--site", "dist"]]],
    ["pnpm exec astro check && astro build", [["astro", "check"]], []],
  ] as const)("runs the steps of %s", (build, before, after) => {
    const plan = planNativeAstroBuild(astroBaseFiles({ build }));
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.authorSteps).toEqual({ before, after });
    expect(plan.warnings?.map((w) => w.code) ?? []).not.toContain("NATIVE_BUILD_STEPS_NOT_RUN");
  });
});
