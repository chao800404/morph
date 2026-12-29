import { describe, expect, it } from "vitest";
import { planThemeRelock } from "./theme-relock";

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
      command: "npm install --package-lock-only --ignore-scripts --legacy-peer-deps",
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
