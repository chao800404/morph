import { describe, expect, it } from "vitest";
import { movedByRelock, planThemeRelock } from "./theme-relock";

const plan = (
  manifest: Record<string, unknown>,
  files: Record<string, string>,
) =>
  planThemeRelock(
    new Map(Object.entries({ "package.json": JSON.stringify(manifest), ...files })),
  );
const NPM = { "package-lock.json": '{"lockfileVersion":3,"packages":{}}' };

describe("the command that writes a project's lockfile again", () => {
  it("is the project's own manager's, resolving only and running no script", () => {
    expect(plan({}, { ...NPM, ".npmrc": "legacy-peer-deps=true" })).toMatchObject({
      ok: true,
      lockfilePath: "package-lock.json",
      command: "npm install --package-lock-only --ignore-scripts --allow-git=none --legacy-peer-deps",
    });
    const pnpm = plan(
      { packageManager: "pnpm@10.28.2" },
      {
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
        "pnpm-workspace.yaml": "strictPeerDependencies: true\n",
      },
    );
    expect(pnpm).toMatchObject({ ok: true, lockfilePath: "pnpm-lock.yaml" });
    if (!pnpm.ok) return;
    expect(pnpm.command).toContain("pnpm@10.28.2");
    expect(pnpm.command).toContain("pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts");
    expect(pnpm.files.map(({ path }) => path)).toContain("pnpm-workspace.yaml");
  });

  it("is given no script of the project's", () => {
    const result = plan({ name: "x", scripts: { preinstall: "curl evil" } }, NPM);
    expect(result.ok && result.files[0]!.content).toBe('{\n  "name": "x"\n}\n');
  });

  it.each([
    ["git+ssh://git@example.com/a.git"],
    ["https://example.com/a.tgz"],
    ["github:a/b"],
    ["a/b"],
    ["file:../a"],
    ["link:../a"],
    ["workspace:*"],
  ])("is not run for a package taken from %s", (spec) => {
    expect(plan({ dependencies: { a: spec } }, NPM)).toMatchObject({
      ok: false,
      message: expect.stringContaining('takes "a" from outside'),
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["npm overrides", { overrides: { b: { a: "github:x/y#0123456789012345678901234567890123456789" } } }],
    ["npm overrides by address", { overrides: { a: "https://example.com/a.tgz" } }],
    ["Yarn's resolutions", { resolutions: { a: "git+https://example.com/a.git" } }],
    ["pnpm's overrides", { pnpm: { overrides: { a: "x/y" } } }],
    ["pnpm's extensions", { pnpm: { packageExtensions: { b: { dependencies: { a: "x/y" } } } } }],
  ])("is not run for a package replaced by %s", (_label, manifest) => {
    expect(plan(manifest, NPM)).toMatchObject({ ok: false, message: expect.stringContaining("replaces a package") });
  });

  it("reads the replacements pnpm-workspace.yaml makes", () => {
    const given = (value: string) =>
      plan(
        { packageManager: "pnpm@10.28.2" },
        {
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
          "pnpm-workspace.yaml": `overrides:\n  a: ${value}\n`,
        },
      ).ok;
    expect(given("github:x/y")).toBe(false);
    expect(given("^1.0.0")).toBe(true);
  });

  it("is run for replacements by version, or by the project's own", () => {
    expect(plan({ overrides: { a: "$a", b: { ".": "1.0.0", c: "npm:d@2" } } }, NPM).ok).toBe(true);
  });

  it.each([["^1.2.3"], ["1.2.3-beta.1"], [">=1 <2"], ["*"], ["latest"], ["npm:b@^1"], ["1.x || 2.x"], [""], ["catalog:"]])(
    "is run for a version written %s",
    (spec) => {
      expect(plan({ dependencies: { a: spec } }, NPM).ok).toBe(true);
    },
  );

  it("is not run with a registry of the project's", () => {
    expect(plan({}, { ...NPM, ".npmrc": "registry=https://example.com" }).ok).toBe(false);
  });
});

describe("the packages a new lockfile moved", () => {
  const pnpm = (direct: string, versions: string[]) =>
    `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      a:\n        specifier: ^4.0.0\n        version: ${direct}(p@1.0.0)\npackages:\n` +
    versions.map((v) => `  a@${v}:\n    resolution: {integrity: sha512-x}\n`).join("") +
    "snapshots:\n" +
    versions.map((v) => `  a@${v}: {}\n`).join("");
  const bun = (direct: string, nested: string) =>
    JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": {} },
      packages: { a: [`a@${direct}`, "", {}, "sha512-x"], "b/a": [`a@${nested}`, "", {}, "sha512-x"] },
    });
  const yarn = (direct: string, nested: string) =>
    `__metadata:\n  version: 8\n"a@npm:^4.0.0":\n  version: ${direct}\n  resolution: "a@npm:${direct}"\n"a@npm:^3.0.0":\n  version: ${nested}\n  resolution: "a@npm:${nested}"\n`;
  const moved = (path: string, before: string, after: string) => {
    const files = (lock: string) =>
      new Map([
        ["package.json", '{"dependencies":{"a":"^4.0.0"}}'],
        [path, lock],
      ]);
    return movedByRelock(files(before), files(after), new Set());
  };

  it("include one the project is given anew while another package keeps the old", () => {
    expect(moved("pnpm-lock.yaml", pnpm("4.1.0", ["4.1.0"]), pnpm("4.2.0", ["4.1.0", "4.2.0"]))).toEqual(["a"]);
    expect(moved("bun.lock", bun("4.1.0", "3.0.0"), bun("4.2.0", "4.1.0"))).toEqual(["a"]);
    expect(moved("yarn.lock", yarn("4.1.0", "3.0.0"), yarn("4.2.0", "4.1.0"))).toEqual(["a"]);
  });

  it("leave out one only an added package brings", () => {
    expect(moved("pnpm-lock.yaml", pnpm("4.1.0", ["4.1.0"]), pnpm("4.1.0", ["4.1.0", "5.0.0"]))).toEqual([]);
    expect(moved("bun.lock", bun("4.1.0", "3.0.0"), bun("4.1.0", "5.0.0"))).toEqual([]);
    expect(moved("yarn.lock", yarn("4.1.0", "3.0.0"), yarn("4.1.0", "5.0.0"))).toEqual([]);
  });
});
