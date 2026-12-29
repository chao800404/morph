// @vitest-environment node
import { describe, expect, it } from "vitest";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  ASTRO_75_PROJECT_MANIFEST,
  MANAGED_LOCKFILES,
  astro75ProjectFiles,
  managedProjectFiles,
  startPnpmFixtureFiles,
  type ManagedLockfile as Lock,
} from "./theme-dependency-install.test-support";
import { readThemeLockfile } from "./theme-lockfiles";

const ALL = Object.keys(MANAGED_LOCKFILES) as Lock[];

type File = { path: string; content: string };
function project(
  lock: Lock,
  change: {
    lockfile?: (text: string) => string;
    manifest?: Record<string, unknown>;
    files?: File[];
  } = {},
): File[] {
  const { path } = MANAGED_LOCKFILES[lock];
  return [
    ...managedProjectFiles(lock, change.manifest).map((file) =>
      file.path === path && change.lockfile
        ? { path, content: change.lockfile(file.content) }
        : file,
    ),
    ...(change.files ?? []),
  ];
}
const plan = (files: File[]) =>
  planThemeDependencyInstall(files, selectThemeToolchain("astro", files));
function installed(files: File[]) {
  const planned = plan(files);
  if (!planned.ok) throw new Error(planned.message);
  if (!planned.install) throw new Error("nothing is installed");
  return planned.install;
}
const refusal = (files: File[]) => {
  const planned = plan(files);
  return planned.ok ? "accepted" : planned.message;
};

describe("a Theme installed by its own package manager", () => {
  it.each(ALL)("%s: read whole, on the toolchain its Astro chooses", (lock) => {
    const files = project(lock);
    expect(
      selectThemeToolchain("astro", files).directDependencies.astro,
    ).toBe("7.5.2");
    const install = installed(files);
    expect(install.manager).toMatchObject({
      name: lock === "yarn-classic" ? "yarn" : lock,
      version: MANAGED_LOCKFILES[lock].version,
      lockfilePath: MANAGED_LOCKFILES[lock].path,
    });
    expect(install.lockfile).toBe(MANAGED_LOCKFILES[lock].content);
    // What a page may import, before anything is installed.
    expect(install.packageNames).toEqual(
      expect.arrayContaining(["astro", "vite", "@astrojs/cloudflare", "ms"]),
    );
    expect(install.warnings).toEqual([]);
  });

  it("the four lockfiles name the same platform packages npm's does", () => {
    const versions = (lock: Lock) => {
      const read = readThemeLockfile(
        lock === "yarn-classic" ? "yarn" : lock,
        MANAGED_LOCKFILES[lock].content,
      );
      if (!read.ok) throw new Error(read.detail);
      const of = (name: string) =>
        read.packages.find((locked) => locked.name === name)!;
      return {
        astro: of("astro").version,
        vite: of("astro").dependency("vite"),
        adapterVite: of("@astrojs/cloudflare").dependency("vite"),
        plugin: of("@cloudflare/vite-plugin").version,
        unpinned: read.packages.filter((locked) => !locked.pinned),
        elsewhere: read.packages.filter((locked) => locked.source !== null),
      };
    };
    for (const lock of ALL) {
      expect(versions(lock), lock).toEqual({
        astro: "7.5.2",
        vite: ["8.4.4"],
        adapterVite: ["8.4.4"],
        plugin: "2.0.3",
        unpinned: [],
        elsewhere: [],
      });
    }
  });

  it("packageManager says the version, and decides between lockfiles", () => {
    const named = { manifest: { packageManager: "pnpm@11.2.0+sha512.ab" } };
    expect(installed(project("pnpm", named)).manager?.version).toBe("11.2.0");
    const both = (manifest = {}) =>
      project("pnpm", {
        manifest,
        files: [{ path: "bun.lock", content: MANAGED_LOCKFILES.bun.content }],
      });
    expect(refusal(both())).toMatch(/pnpm-lock\.yaml and bun\.lock/);
    expect(
      installed(both({ packageManager: "bun@1.3.5" })).manager,
    ).toMatchObject({ name: "bun", version: "1.3.5" });
    // npm's lockfile stands as it did where nothing says otherwise.
    const npm = astro75ProjectFiles("shop");
    const beside = [...npm, { path: "yarn.lock", content: MANAGED_LOCKFILES.yarn.content }];
    expect(installed(beside)).toEqual(installed(npm));
    expect(installed(npm).manager).toBeUndefined();
  });

  it("another manager, version or setting is another installed set", () => {
    const keys = [
      installed(project("pnpm")),
      installed(project("pnpm", { manifest: { packageManager: "pnpm@10.0.0" } })),
      installed(
        project("pnpm", {
          files: [{ path: "pnpm-workspace.yaml", content: "allowBuilds:\n  esbuild: true\n" }],
        }),
      ),
      installed(project("bun")),
    ].map(({ installKey }) => installKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("what a lockfile may not install, whoever's it is", () => {
  it.each(ALL)("%s: Astro, or the Vite it loads, at another major", (lock) => {
    const other = (from: string, to: string) =>
      refusal(project(lock, { lockfile: (text) => text.replaceAll(from, to) }));
    expect(other("8.4.4", "9.0.0")).toMatch(/vite 9\.0\.0.*with vite 8\.4\.4/);
    // Brought by another package, so pinned and not added beside it.
    expect(other("8.4.4", "9.0.0")).toMatch(
      lock === "pnpm" ? /under "overrides" in pnpm-workspace/ : /under "resolutions" in package\.json/,
    );
    expect(other("7.5.2", "8.0.1")).toMatch(
      /astro 8\.0\.1.*with astro 7\.5\.2.* add astro@7\.5\.2`/,
    );
  });

  it("pnpm: the Vite before a security patch installs, as the only one", () => {
    const start = (vite: string) => {
      const files = startPnpmFixtureFiles().map((file) =>
        ["pnpm-lock.yaml", "package.json"].includes(file.path)
          ? { ...file, content: file.content.replaceAll("8.3.8", vite) }
          : file,
      );
      return planThemeDependencyInstall(
        files,
        selectThemeToolchain("tanstack-start", files),
      );
    };
    expect(start("8.3.3")).toMatchObject({
      ok: true,
      install: {
        manager: { name: "pnpm" },
        warnings: [
          expect.stringMatching(/installs vite 8\.3\.3, and vite 8\.3\.8 fixes/),
        ],
      },
    });
    expect(start("8.3.4")).toMatchObject({
      install: null,
      notUsed: { message: expect.stringContaining("vite 8.3.4") },
    });
  });

  it("a second copy of the framework or of React; a plugin's own Vite is a warning", () => {
    const second = (entry: string) => (text: string) =>
      text
        .replace("\npackages:\n", `\npackages:\n\n  ${entry}:\n    resolution: {integrity: sha512-aa==}\n`)
        .replace("\nsnapshots:\n", `\nsnapshots:\n\n  ${entry}: {}\n`);
    expect(refusal(project("pnpm", { lockfile: second("astro@7.4.4") }))).toMatch(
      /astro 7\.4\.4/,
    );
    expect(
      installed(project("pnpm", { lockfile: second("vite@7.1.0") })).warnings,
    ).toEqual([expect.stringContaining("own vite 7.1.0")]);

    // A tool's own Vite must not force the framework back to the baseline.
    const distinct = project("pnpm", {
      lockfile: text => second("vite@7.1.0")(text.replaceAll("8.4.4", "8.4.6")),
    });
    expect(installed(distinct).warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("vite 8.4.6"),
      expect.stringContaining("own vite 7.1.0"),
    ]));

    const start = (change: (text: string) => string) => {
      const files = startPnpmFixtureFiles().map((file) =>
        file.path === "pnpm-lock.yaml"
          ? { ...file, content: change(file.content) }
          : file,
      );
      return planThemeDependencyInstall(
        files,
        selectThemeToolchain("tanstack-start", files),
      );
    };
    expect(start((text) => text)).toMatchObject({
      ok: true,
      install: { manager: { name: "pnpm" }, warnings: [] },
    });
    // A Start Theme refused keeps the toolchain it was built on, and says why.
    expect(start(second("react@18.3.1"))).toMatchObject({
      ok: true,
      install: null,
      notUsed: { message: expect.stringContaining("more than one copy of react") },
    });
  });

  it("Morph's own packages, a directory, a private host, an unpinned commit", () => {
    const from = (resolution: string, id = "ms@2.1.3") =>
      refusal(
        project("pnpm", {
          lockfile: (text) =>
            text.replace("\npackages:\n", `\npackages:\n\n  '${id}':\n    resolution: ${resolution}\n`),
        }),
      );
    expect(from("{integrity: sha512-aa==}", "@morph/sdk@1.0.0")).toMatch(
      /THEME_DEPS_PLATFORM_PACKAGE/,
    );
    expect(from("{directory: ../x, type: directory}", "x@file:../x")).toMatch(
      /local directory/,
    );
    const host = from("{tarball: https://npm.corp.example/secret-token/x.tgz}", "x@1.0.0");
    expect(host).toMatch(/npm\.corp\.example/);
    expect(host).not.toMatch(/secret-token/);
    const commit = "a".repeat(40);
    const github = "https://codeload.github.com/o/x/tar.gz";
    expect(from(`{tarball: ${github}/main}`, `x@${github}/main`)).toMatch(
      /THEME_DEPS_GIT_REF_UNPINNED/,
    );
    expect(
      from(`{tarball: ${github}/${commit}}`, `x@${github}/${commit}`),
    ).toBe("accepted");
  });

  it("workspaces, a lockfile it cannot read, and Bun's binary one", () => {
    expect(
      refusal(
        project("pnpm", {
          files: [{ path: "pnpm-workspace.yaml", content: "packages:\n  - apps/*\n" }],
        }),
      ),
    ).toMatch(/workspace packages/);
    for (const lock of ALL) {
      expect(refusal(project(lock, { lockfile: () => "{{{" })), lock).toMatch(
        /THEME_DEPS_LOCKFILE_UNSUPPORTED/,
      );
    }
    const binary = project("bun").map((file) =>
      file.path === "bun.lock" ? { path: "bun.lockb", content: "" } : file,
    );
    expect(refusal(binary)).toMatch(/bun\.lockb/);
  });

  it("an adapter the project does not declare: pnpm would let nothing import it", () => {
    const { "@astrojs/cloudflare": _, ...dependencies } = JSON.parse(
      ASTRO_75_PROJECT_MANIFEST,
    ).dependencies;
    expect(refusal(
        project("pnpm", { manifest: { dependencies: { ...dependencies, ms: "2.1.3" } } }),
      )).toMatch(
      /does not declare "@astrojs\/cloudflare".*pnpm add/,
    );
  });
});

describe("the project's own settings of its package manager", () => {
  const settingsOf = (lock: Lock, files: File[], manifest = {}) => {
    const { manager, ignoredNpmrcKeys } = installed(
      project(lock, { files, manifest }),
    );
    return {
      files: manager!.files.map(({ path, content }) => [
        path,
        path.endsWith(".patch") ? content : JSON.parse(content),
      ]),
      settings: manager!.settings,
      ignored: ignoredNpmrcKeys,
    };
  };

  it("go with the install, and what it does not use is named", () => {
    expect(
      settingsOf("pnpm", [
        {
          path: "pnpm-workspace.yaml",
          content:
            "packages: ['.']\nallowBuilds:\n  esbuild: true\nnodeLinker: hoisted\nminimumReleaseAge: 5\npatchedDependencies:\n  ms: patches/ms.patch\n",
        },
        { path: "patches/ms.patch", content: "--- a\n" },
        { path: ".npmrc", content: "auto-install-peers=false\nstore-dir=/x\n" },
      ]),
    ).toEqual({
      files: [
        ["patches/ms.patch", "--- a\n"],
        [
          "pnpm-workspace.yaml",
          {
            packages: ["."],
            allowBuilds: { esbuild: true },
            patchedDependencies: { ms: "patches/ms.patch" },
          },
        ],
      ],
      settings: ["auto-install-peers=false", "node-linker=hoisted"],
      ignored: ["store-dir", "minimumReleaseAge"],
    });
    expect(
      settingsOf("yarn", [
        {
          path: ".yarnrc.yml",
          content: "nodeLinker: pnp\nenableScripts: false\nyarnPath: .yarn/releases/yarn.cjs\n",
        },
      ]),
    ).toEqual({
      files: [[".yarnrc.yml", { enableScripts: false, nodeLinker: "node-modules" }]],
      settings: [],
      ignored: ["yarnPath"],
    });
  });

  it("may not name a registry, a credential or code to run, and no value is shown", () => {
    for (const [lock, path, content] of [
      ["pnpm", "pnpm-workspace.yaml", "registries:\n  '@s': https://s3cret.example\n"],
      ["pnpm", "pnpm-workspace.yaml", "configDependencies:\n  hooks: s3cret\n"],
      ["pnpm", ".npmrc", "//registry.example/:_authToken=s3cret\n"],
      ["yarn", ".yarnrc.yml", "npmAuthToken: s3cret\n"],
      ["yarn", ".yarnrc.yml", "npmScopes:\n  s:\n    npmAuthToken: s3cret\n"],
    ] as const) {
      const message = refusal(project(lock, { files: [{ path, content }] }));
      expect(message, content).toMatch(/registry/);
      expect(message, content).not.toMatch(/s3cret/);
    }
    // Naming the public one changes nothing.
    expect(
      refusal(
        project("yarn", {
          files: [
            { path: ".yarnrc.yml", content: "npmRegistryServer: https://registry.yarnpkg.com\n" },
          ],
        }),
      ),
    ).toBe("accepted");
  });
});

describe("pnpm lockfile layouts", () => {
  const header = `---
lockfileVersion: '9.0'
importers:
  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm: {specifier: 12.9.1, version: 12.9.1}
packages:
  pnpm@12.9.1:
    resolution: {integrity: sha512-abc}
snapshots:
  pnpm@12.9.1: {}
---
`;
  const two = (prefix = header, version = "12.9.1") =>
    project("pnpm", {
      manifest: { packageManager: "pnpm@" + version },
      lockfile: (source) => prefix + source,
    });

  it("checks pnpm 12's manager and project documents separately, installing the original bytes", () => {
    const install = installed(two());
    expect(installed(project("pnpm", { lockfile: (s) => header + s })).manager?.version).toBe("12.9.1");
    expect(install.lockfile).toBe(header + MANAGED_LOCKFILES.pnpm.content);
    expect(install.manager?.version).toBe("12.9.1");
    expect(install.packageNames).not.toContain("pnpm");
    expect(install.packageNames).toContain("astro");
    expect(refusal(two(header, "12.9.2"))).toMatch(/LOCKFILE_UNSUPPORTED/);
    for (const invalid of [
      header + header,
      header.replace("configDependencies: {}", "configDependencies: {hook: 1}"),
      header.replace("sha512-abc", ""),
      header.replace("integrity: sha512-abc", "tarball: 'file:./pnpm'"),
      header.replace("packages:", "packages:\n  'other@1': {}"),
    ])
      expect(refusal(two(invalid))).toMatch(/LOCKFILE_UNSUPPORTED/);
  });

  it("reads pnpm 8 package keys and peer variants without flattening the dependency graph", () => {
    const source = `lockfileVersion: '6.0'
dependencies:
  alias: {specifier: 'npm:lib@1.0.0', version: /lib@1.0.0}
packages:
  /lib@1.0.0:
    resolution: {integrity: sha512-abc}
  /@scope/pkg@2.0.0(react@18.0.0):
    resolution: {integrity: sha512-abc}
    dependencies: {lib: 1.0.0}
  /@scope/pkg@2.0.0(react@19.0.0):
    resolution: {integrity: sha512-abc}
    dependencies: {lib: 1.0.0}
`;
    const read = readThemeLockfile("pnpm", source);
    if (!read.ok) throw new Error(read.detail);
    expect(read.packages.find((p) => p.name === "@scope/pkg")).toMatchObject({
      version: "2.0.0",
      copies: 2,
    });
    expect(read.packages.find((p) => p.installedAs === "alias")?.name).toBe(
      "lib",
    );
    expect(
      read.packages.find((p) => p.name === "@scope/pkg")?.dependency("lib"),
    ).toContain("1.0.0");
    expect(
      readThemeLockfile("pnpm", source.replace("/lib@1.0.0}", "link:../lib}")),
    ).toMatchObject({ ok: false, reason: "local" });
  });
});

describe("pnpm adapter supply", () => {
  const files = (hoist: boolean, legacy: boolean) =>
    project("pnpm", {
      manifest: { dependencies: { astro: "7.5.2", ms: "2.1.3" } },
      files: hoist ? [{ path: ".npmrc", content: "node-linker=hoisted" }] : [],
      lockfile: () => `lockfileVersion: '${legacy ? "6.0" : "9.0"}'
packages:
  ${legacy ? "/" : ""}astro@7.5.2:
    resolution: {integrity: sha512-abc}
  ${legacy ? "/" : ""}vite@8.4.4:
    resolution: {integrity: sha512-abc}
  ${legacy ? "/" : ""}ms@2.1.3:
    resolution: {integrity: sha512-abc}
`,
    });
  it.each([false, true])(
    "only supplies a missing adapter to an explicitly hoisted tree (legacy %s)",
    (legacy) => {
      expect(refusal(files(false, legacy))).toContain("@astrojs/cloudflare");
      const install = installed(files(true, legacy));
      expect(install.suppliedPackages).toEqual(["@astrojs/cloudflare"]);
      expect(install.supplyFrom).toBeTruthy();
      if (legacy) expect(install.manager?.version).toBe("8.15.9");
    },
  );
});

describe("alternate Cloudflare dependency sets", () => {
  function astroFiles(newer: boolean, consumer = "prettier-plugin-astro") {
    const astro = newer ? "7.5.2" : "7.4.12";
    const compiler = newer ? "0.6.0" : "0.5.2";
    const vite = newer ? "8.4.4" : "8.3.7";
    const ids = [
      "ms@2.1.3",
      `astro@${astro}`,
      `vite@${vite}`,
      "@astrojs/compiler-rs@0.5.2",
    ];
    if (newer) ids.push("@astrojs/compiler-rs@0.6.0", consumer + "@1.1.2");
    return project("pnpm", {
      manifest: { dependencies: { astro, ms: "2.1.3" }, devDependencies: {} },
      lockfile: () => `lockfileVersion: '9.0'
packages:
${ids.map((id) => "  '" + id + "': {resolution: {integrity: sha512-test}}").join("\n")}
snapshots:
  astro@${astro}:
    dependencies: {vite: ${vite}, '@astrojs/compiler-rs': ${compiler}}
  ${consumer}@1.1.2:
    dependencies: {'@astrojs/compiler-rs': 0.5.2}
`,
    });
  }
  it.each([false, true])(
    "supplies an adapter without swapping pnpm's Vite (%s)",
    (newer) => {
      const files = astroFiles(newer);
      expect(installed(files).suppliedPackages).toEqual([
        "@astrojs/cloudflare",
      ]);
      expect(
        refusal(
          files.map((file) => ({
            ...file,
            content: file.content.replace("vite: 8.", "vite: 9."),
          })),
        ),
      ).not.toBe("accepted");
    },
  );
  it("requires the actual Astro dependency edges before supplying an adapter", () => {
    const files = (vite: string, compiler: string) =>
      astroFiles(false).map((file) => ({
        ...file,
        content: file.content.replaceAll("8.3.7", vite).replaceAll("0.5.2", compiler),
      }));
    expect(installed(files("8.3.8", "0.5.3")).suppliedPackages).toEqual([
      "@astrojs/cloudflare",
    ]);
    expect(installed(files("8.4.6", "0.5.3")).suppliedPackages).toEqual(["@astrojs/cloudflare"]);
    expect(refusal(files("8.3.6", "0.5.3"))).not.toBe("accepted");
    expect(refusal(files("8.4.6", "0.6.0"))).not.toBe("accepted");
  });

  it("does not treat an arbitrary compiler consumer as a formatter", () => {
    expect(refusal(astroFiles(true, "runtime"))).toContain("compiler-rs");
  });

  function lockedStartPlan(deps: Record<string, string>, config?: string) {
    const entries = Object.entries(deps);
    const files = [
      ...(config ? [{ path: "vite.config.ts", content: config }] : []),
      {
        path: "package.json",
        content: JSON.stringify({ dependencies: deps }),
      },
      {
        path: "pnpm-lock.yaml",
        content:
          [
            "lockfileVersion: '9.0'",
            "importers:",
            "  .:",
            "    dependencies:",
            ...entries.map(
              ([k, v]) =>
                "      '" +
                k +
                "': {specifier: " +
                v +
                ", version: " +
                v +
                "}",
            ),
            "packages:",
            ...entries.map(
              ([k, v]) =>
                "  '" +
                k +
                "@" +
                v +
                "': {resolution: {integrity: sha512-test}}",
            ),
            "snapshots:",
            ...entries.map(([k, v]) => "  '" + k + "@" + v + "': {}"),
          ].join("\n") + "\n",
      },
    ];
    return planThemeDependencyInstall(
      files,
      selectThemeToolchain("tanstack-start", files),
    );
  }
  it("binds the pnpm Nitro graph to one literal Cloudflare module target", () => {
    const deps = {
      "@tanstack/react-start": "1.167.13",
      "@tanstack/react-router": "1.168.8",
      "@tanstack/router-core": "1.168.7",
      "@tanstack/router-plugin": "1.167.9",
      "@tanstack/start-server-core": "1.167.7",
      "@tanstack/start-client-core": "1.167.7",
      "@tanstack/react-start-client": "1.166.23",
      "@tanstack/react-start-server": "1.166.23",
      "@tanstack/start-plugin-core": "1.167.14",
      "@vitejs/plugin-react": "6.0.1",
      react: "19.2.4",
      "react-dom": "19.2.4",
      vite: "8.0.3",
      nitro: "3.0.260311-beta",
      rolldown: "1.0.0-rc.12",
      rollup: "4.59.0",
      wrangler: "4.107.1",
    };
    const config = 'import {nitro} from "nitro/vite";export default {plugins:[nitro({preset:"cloudflare-module",cloudflare:{wrangler:{name:"app",compatibility_date:"2026-07-02"}}})]}';
    expect(lockedStartPlan(deps, config)).toMatchObject({
      ok: true, install: { alternateStartVite: "8.0.3" },
    });
    for (const plan of [
      lockedStartPlan(deps),
      lockedStartPlan(deps, config.replace("cloudflare-module", "node-server")),
      lockedStartPlan(deps, config.replace('name:"app"', 'name:"app",vars:{}')),
      lockedStartPlan({ ...deps, nitro: "3.0.0" }, config),
      lockedStartPlan({ ...deps, vite: "8.0.4" }, config),
    ]) expect(plan).toMatchObject({ ok: true, install: null });
  });

  it("certifies the pnpm Start 1.159 and Vite 7 set only as a unit", () => {
    const testGraph = (change: Record<string, string>) => {
      const deps = {
        "@tanstack/react-start": "1.159.5",
        "@tanstack/react-router": "1.159.5",
        "@tanstack/router-core": "1.159.4",
        "@tanstack/router-plugin": "1.159.5",
        "@tanstack/start-server-core": "1.159.4",
        "@tanstack/start-client-core": "1.159.4",
        "@tanstack/react-start-client": "1.159.5",
        "@tanstack/react-start-server": "1.159.5",
        "@tanstack/start-plugin-core": "1.159.5",
        "@cloudflare/vite-plugin": "1.45.0",
        rollup: "4.57.1",
        react: "19.2.4",
        "react-dom": "19.2.4",
        vite: "7.3.1",
        wrangler: "4.111.0",
        ...change,
      };
      return lockedStartPlan(deps);
    };
    expect(testGraph({})).toMatchObject({
      ok: true,
      install: { alternateStartVite: "7.3.1" },
    });
    const variants: Record<string, string>[] = [
      { rollup: "4.57.2" },
      { vite: "7.3.2" },
      { "@tanstack/start-client-core": "1.159.3" },
    ];
    for (const change of variants) {
      expect(testGraph(change)).toMatchObject({
        ok: true,
        install: null,
        notUsed: { code: "UNSUPPORTED_THEME_TOOLCHAIN" },
      });
    }
  });
  function bunPlan(server = "1.169.45", nested = "4.168.0") {
    const deps = {
      "@cloudflare/vite-plugin": "1.70.2",
      "@tanstack/react-start": "1.169.7",
      "@tanstack/router-plugin": "1.169.0",
      "@tanstack/router-core": "1.171.39",
      "@tanstack/react-router": "1.170.46",
      vite: "8.4.0",
      wrangler: "4.169.0",
      react: "19.3.1",
      "react-dom": "19.3.1",
      "@tanstack/start-server-core": server,
    };
    const packages = Object.fromEntries(
      Object.entries(deps).map(([name, v]) => [
        name,
        [name + "@" + v, "", {}, "sha512-test"],
      ]),
    );
    packages["@cloudflare/vite-plugin/wrangler"] = [
      "wrangler@" + nested,
      "",
      {},
      "sha512-test",
    ];
    const files = [
      { path: "package.json", content: JSON.stringify({ dependencies: deps }) },
      {
        path: "bun.lock",
        content: JSON.stringify({
          lockfileVersion: 1,
          workspaces: { "": {} },
          packages,
        }),
      },
    ];
    return planThemeDependencyInstall(
      files,
      selectThemeToolchain("tanstack-start", files),
    );
  }
  it("keeps the plugin CLI distinct from Bun's root CLI", () => {
    expect(bunPlan()).toMatchObject({ ok: true, install: { mode: "install" } });
    expect(bunPlan("1.169.44")).toMatchObject({ ok: true, install: null });
    expect(bunPlan(undefined, "4.166.0")).toMatchObject({
      ok: true,
      install: null,
    });
  });
});

describe("frozen pnpm Astro 5 static projects", () => {
  const source = (output = "static") => [
    { path: "astro.config.mjs", content: 'export default { output: "' + output + '" }' },
    { path: "package.json", content: '{"dependencies":{"astro":"5.0.5","ms":"2.1.3"}}' },
    {
      path: "pnpm-lock.yaml",
      content: `lockfileVersion: '6.0'
packages:
  /ms@2.1.3:
    resolution: {integrity: sha512-test}
  /astro@5.0.5:
    resolution: {integrity: sha512-test}
    dependencies: {vite: 6.0.3, '@astrojs/compiler': 2.10.3}
  /vite@6.0.3:
    resolution: {integrity: sha512-test}
  /rollup@4.28.1:
    resolution: {integrity: sha512-test}
  /@astrojs/compiler@2.10.3:
    resolution: {integrity: sha512-test}
  /@astrojs/compiler@2.7.0:
    resolution: {integrity: sha512-test}
  /astro-eslint-parser@0.16.3:
    resolution: {integrity: sha512-test}
    dependencies: {'@astrojs/compiler': 2.7.0}
  /astrojs-compiler-sync@0.3.5:
    resolution: {integrity: sha512-test}
    dependencies: {'@astrojs/compiler': 2.7.0}
`,
    },
  ];

  it("keeps the project's static renderer and rejects server routes and drift", () => {
    expect(installed(source()).manager?.version).toBe("8.15.9");
    expect(refusal(source("server"))).not.toBe("accepted");
    for (const [from, to] of [
      ["vite: 6.0.3", "vite: 6.0.4"],
      ["compiler': 2.10.3", "compiler': 2.7.0"],
      ["/rollup@4.28.1", "/rollup@4.28.2"],
    ] as const) {
      expect(refusal(source().map((file) => ({
        ...file, content: file.content.replace(from, to),
      })))).not.toBe("accepted");
    }
  });
});

it.each(ALL)("%s: uses a stable Vite update and keys the exact graph", lock => {
  const own = installed(project(lock, { lockfile: text => text.replaceAll("8.4.4", "8.4.6") }));
  expect(own.installKey).not.toBe(installed(project(lock)).installKey);
  expect(own.warnings.join(" ")).toContain("vite 8.4.6");
});
