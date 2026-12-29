// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import { starterThemeWorkspaceFiles } from "../starter-theme-files";
import {
  ASTRO_PROJECT_PACKAGE_JSON,
  astroThemeFiles,
} from "../theme-framework/astro-native-prerender.fixtures";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import {
  astroCloudflareSetup,
  themeToolchainForFramework,
} from "../theme-framework/theme-toolchains";
import { materializeThemeBuildInput } from "./theme-build-materializer";
import { serializeCompilerInput, sha256 } from "./theme-compiler-hasher";
import {
  THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
  planThemeDependencyInstall,
  themeDependencyInstallIdentity,
  themeNpmrcUse,
  themeRootScriptRuns,
} from "./theme-dependency-install";
import {
  ASTRO_75_PROJECT_LOCKFILE,
  THEME_DEPS_LOCKFILE,
  astro75ProjectFiles,
  editedLockfile,
  editedManifest,
  editedStartPackages,
  startDependencyFixtureFiles,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";

/**
 * What Core decides about a Theme's own packages before any container
 * starts (theme-dependency-install.ts): the refusals, the identity of what
 * will be installed, and that identity's place in the build's input hash.
 */
const ASTRO = themeToolchainForFramework("astro");
const START = themeToolchainForFramework("tanstack-start");

const plan = (files: { path: string; content: string }[], toolchain = ASTRO) =>
  planThemeDependencyInstall(files, toolchain);

function install(files = themeDependencyFixtureFiles()) {
  const planned = plan(files);
  if (!planned.ok || !planned.install) {
    throw new Error(planned.ok ? "no install planned" : planned.message);
  }
  return planned.install;
}

function materialize(
  files: { path: string; content: string }[],
  framework: "astro" | "tanstack-start" = "astro",
) {
  return materializeThemeBuildInput({
    build: {
      id: "deps-build",
      storefrontId: "store",
      themeId: "theme",
      sourceRevisionId: "rev",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      contentPublicationId: null,
      framework,
      inputHashFormat: 2,
      toolchainId: themeToolchainForFramework(framework).id,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: files,
    } as unknown as StorefrontThemeRevisionDTO,
    astroThemes: true,
    nativeStartBuild: true,
  });
}

describe("a Theme without a lockfile", () => {
  it("keeps the toolchain link when it declares nothing the toolchain lacks", () => {
    expect(plan(astroThemeFiles().map((file) => ({ ...file })))).toEqual({
      ok: true,
      install: null,
    });
    expect(
      plan(
        themeDependencyFixtureFiles({
          lockfile: null,
          manifest: editedManifest((manifest) => {
            delete manifest.dependencies.ms;
          }),
        }),
      ),
    ).toEqual({ ok: true, install: null });
  });

  it("is refused, naming the packages, when it declares one the toolchain lacks", () => {
    const refused = plan(themeDependencyFixtureFiles({ lockfile: null }));
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_LOCKFILE_MISSING",
    });
    if (refused.ok) return;
    expect(refused.message).toMatch(/^THEME_DEPS_LOCKFILE_MISSING: /);
    expect(refused.message).toContain("ms");
    expect(refused.message).toContain("package-lock.json");
    // Refused before it is queued, by the same words.
    expect(() =>
      materialize(themeDependencyFixtureFiles({ lockfile: null })),
    ).toThrow(/^THEME_DEPS_LOCKFILE_MISSING: /);
  });

  it("is held to the platform's versions by another manager's lockfile too", () => {
    expect(
      plan([
        ...themeDependencyFixtureFiles({ lockfile: null }),
        { path: "pnpm-lock.yaml", content: "lockfileVersion: '9.0'\n" },
      ]),
    ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
  });
});

describe("the Astro project the container checks save", () => {
  it("is built on the toolchain's packages: its manifest declares none of its own", () => {
    expect(
      plan([{ path: "package.json", content: ASTRO_PROJECT_PACKAGE_JSON }]),
    ).toEqual({ ok: true, install: null });
    expect(plan([...astroThemeFiles()])).toEqual({ ok: true, install: null });
  });

  it("is refused where the Starter's Start package.json is left beside it", () => {
    const starter = starterThemeWorkspaceFiles().find(
      (file) => file.path === "package.json",
    )!;
    const refused = plan([
      ...astroThemeFiles().filter((file) => file.path !== "package.json"),
      { path: "package.json", content: starter.content },
    ]);
    expect(refused).toMatchObject({ ok: false, code: "THEME_DEPS_LOCKFILE_MISSING" });
    // A Start Theme keeps the toolchain link, whatever it declares.
    expect(plan([{ path: "package.json", content: starter.content }], START)).toEqual({
      ok: true,
      install: null,
    });
  });
});

describe("a lockfile that does not agree with package.json", () => {
  it("is refused when package.json declares what the lockfile does not", () => {
    const refused = plan(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          manifest.dependencies.three = "^0.187.0";
        }),
      }),
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
    });
    if (!refused.ok) expect(refused.message).toContain("three@^0.187.0");
  });

  it("is refused when the two name different versions of one package", () => {
    const refused = plan(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          manifest.dependencies.ms = "2.1.2";
        }),
      }),
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_LOCKFILE_OUT_OF_SYNC",
    });
    if (!refused.ok) {
      expect(refused.message).toContain("package.json 2.1.2, lockfile 2.1.3");
    }
  });

  it("is refused when the lockfile installs no copy of a declared package", () => {
    expect(
      plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            delete lock.packages["node_modules/ms"];
          }),
        }),
      ),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_LOCKFILE_OUT_OF_SYNC" });
  });

  it("is refused before the build is queued", () => {
    expect(() =>
      materialize(
        themeDependencyFixtureFiles({
          manifest: editedManifest((manifest) => {
            manifest.dependencies.ms = "2.1.2";
          }),
        }),
      ),
    ).toThrow(/^THEME_DEPS_LOCKFILE_OUT_OF_SYNC: /);
  });

  it("is refused when it is not an npm lockfile of version 2 or 3", () => {
    expect(
      plan(
        themeDependencyFixtureFiles({
          lockfile: JSON.stringify({ lockfileVersion: 1, dependencies: {} }),
        }),
      ),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_LOCKFILE_UNSUPPORTED" });
    expect(
      plan(themeDependencyFixtureFiles({ lockfile: "not json" })),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_LOCKFILE_UNSUPPORTED" });
  });
});

describe("the platform's pinned packages", () => {
  it("accepts a lockfile that holds them at the toolchain's versions", () => {
    const planned = install();
    expect(planned.packageNames).toContain("ms");
    expect(planned.packageNames).toContain("astro");
    expect(planned.rootScripts).toEqual(["postinstall"]);
    expect(planned.root).toBe(`/opt/morph-deps/${planned.installKey}`);
    // The install reads the Theme's manifest without its scripts.
    expect(JSON.parse(planned.installManifest).scripts).toBeUndefined();
    expect(JSON.parse(planned.installManifest).dependencies.ms).toBe("2.1.3");
  });

  it.each(["astro", "vite", "@astrojs/cloudflare", "@cloudflare/vite-plugin", "wrangler"])(
    "refuses another version of %s, naming both and the remedy",
    (name) => {
      const refused = plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            const entry = lock.packages[`node_modules/${name}`]!;
            entry.version = "99.0.0";
            entry.resolved = String(entry.resolved).replace(
              /-\d[^/]*\.tgz$/,
              "-99.0.0.tgz",
            );
          }),
        }),
      );
      expect(refused).toMatchObject({
        ok: false,
        code: "UNSUPPORTED_THEME_TOOLCHAIN",
      });
      if (refused.ok) return;
      expect(refused.message).toContain(`${name} 99.0.0`);
      expect(refused.message).toContain(
        `${name} ${ASTRO.directDependencies[name]}`,
      );
      expect(refused.message).toContain(
        `install ${name}@${ASTRO.directDependencies[name]}`,
      );
    },
  );

  it("says nothing of a lockfile with one copy of each", () => {
    expect(install().warnings).toEqual([]);
  });

  // A plugin that brings a Vite of its own is ordinary (lead decision,
  // 2026-12-17): the Theme still builds on the top-level copy, which stays
  // the toolchain's exactly.
  it("installs a package's own nested Vite at another version, and names the package in a warning", () => {
    const planned = install(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/ms/node_modules/vite"] = {
            version: "7.3.5",
            resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
            integrity: "sha512-AAAA",
          };
        }),
      }),
    );
    expect(planned.warnings).toHaveLength(1);
    const [warning] = planned.warnings;
    expect(warning).toContain('"ms"');
    expect(warning).toContain("vite 7.3.5");
    expect(warning).toContain("node_modules/ms/node_modules/vite");
    expect(warning).toContain(`vite ${ASTRO.directDependencies.vite}`);
    expect(planned.packageNames).toContain("vite");
  });

  it("names a scoped package that holds the nested Vite", () => {
    const planned = install(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/@astrojs/react/node_modules/vite"] = {
            version: "7.3.5",
            resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
            integrity: "sha512-AAAA",
          };
        }),
      }),
    );
    expect(planned.warnings).toHaveLength(1);
    expect(planned.warnings[0]).toContain('"@astrojs/react"');
  });

  // Two Astro runtimes, or two adapters, break rendering: still refused.
  it.each(["astro", "@astrojs/cloudflare", "@cloudflare/vite-plugin", "wrangler"])(
    "refuses a second, nested copy of %s at another version",
    (name) => {
      const refused = plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages[`node_modules/ms/node_modules/${name}`] = {
              version: "1.2.3",
              resolved: `https://registry.npmjs.org/${name}/-/${name.slice(name.lastIndexOf("/") + 1)}-1.2.3.tgz`,
              integrity: "sha512-AAAA",
            };
          }),
        }),
      );
      expect(refused).toMatchObject({
        ok: false,
        code: "UNSUPPORTED_THEME_TOOLCHAIN",
      });
      if (!refused.ok) {
        expect(refused.message).toContain(`node_modules/ms/node_modules/${name}`);
      }
    },
  );

  // A second copy of a pinned package is refused whatever its version: two
  // Astro runtimes or two adapters break rendering at the same version too.
  it.each(["astro", "@astrojs/cloudflare", "@cloudflare/vite-plugin", "wrangler"])(
    "refuses a second, nested copy of %s at the certified version",
    (name) => {
      const key = `node_modules/ms/node_modules/${name}`;
      const refused = plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages[key] = { ...lock.packages[`node_modules/${name}`] };
          }),
        }),
      );
      expect(refused).toMatchObject({
        ok: false,
        code: "UNSUPPORTED_THEME_TOOLCHAIN",
      });
      if (!refused.ok) {
        expect(refused.message).toContain(key);
        expect(refused.message).toContain("second copy");
      }
    },
  );

  it("installs a nested Vite at the certified version without a word", () => {
    const planned = install(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/ms/node_modules/vite"] = {
            ...lock.packages["node_modules/vite"],
          };
        }),
      }),
    );
    expect(planned.warnings).toEqual([]);
  });

  // A Vite nested under a pinned package is the Vite that package loads:
  // the framework would then run on a Vite it was not proven with.
  it.each(["astro", "@astrojs/cloudflare", "@cloudflare/vite-plugin"])(
    "refuses a Vite nested under %s, which would load it",
    (holder) => {
      const key = `node_modules/${holder}/node_modules/vite`;
      const refused = plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages[key] = {
              version: "7.3.5",
              resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
              integrity: "sha512-AAAA",
            };
          }),
        }),
      );
      expect(refused).toMatchObject({
        ok: false,
        code: "UNSUPPORTED_THEME_TOOLCHAIN",
      });
      if (!refused.ok) {
        expect(refused.message).toContain(key);
        expect(refused.message).toContain(`"${holder}"`);
      }
    },
  );

  // An alias installs a package under another name
  // (`"astro-legacy": "npm:astro@7.3.5"`): the lockfile's key is the alias,
  // and the package is named by the entry's `name` and by where it resolves.
  describe("a pinned package installed under an alias", () => {
    const aliased = (entry: Record<string, unknown>, key = "node_modules/astro-legacy") =>
      plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages[key] = { integrity: "sha512-AAAA", ...entry };
          }),
        }),
      );

    it("is held to the pin by the entry's name", () => {
      const refused = aliased({
        name: "astro",
        version: "7.3.5",
        resolved: "https://registry.npmjs.org/astro/-/astro-7.3.5.tgz",
      });
      expect(refused).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
      if (!refused.ok) {
        expect(refused.message).toContain("second copy of astro (7.3.5");
        expect(refused.message).toContain("node_modules/astro-legacy");
      }
    });

    it("is refused at the certified version too: an alias is a second copy", () => {
      const refused = plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages["node_modules/astro-again"] = {
              ...lock.packages["node_modules/astro"],
              name: "astro",
            };
          }),
        }),
      );
      expect(refused).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
      if (!refused.ok) {
        expect(refused.message).toContain("node_modules/astro-again");
        expect(refused.message).toContain("second copy");
      }
    });

    it("is held to the pin by where it resolves, with no name recorded", () => {
      expect(
        aliased({
          version: "7.3.5",
          resolved: "https://registry.npmjs.org/astro/-/astro-7.3.5.tgz",
        }),
      ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
      expect(
        aliased(
          {
            version: "14.0.0",
            resolved:
              "https://registry.npmjs.org/@astrojs/cloudflare/-/cloudflare-14.0.0.tgz",
          },
          "node_modules/old-adapter",
        ),
      ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
    });

    it("of Vite at another version is a copy of its own: installed, with a warning naming the alias", () => {
      const planned = aliased(
        {
          name: "vite",
          version: "7.3.5",
          resolved: "https://registry.npmjs.org/vite/-/vite-7.3.5.tgz",
        },
        "node_modules/vite7",
      );
      expect(planned, planned.ok ? "" : planned.message).toMatchObject({ ok: true });
      if (planned.ok && planned.install) {
        expect(planned.install.warnings).toHaveLength(1);
        expect(planned.install.warnings[0]).toContain("node_modules/vite7");
        expect(planned.install.warnings[0]).toContain("vite 7.3.5");
      }
    });

    it("of a package of Morph's own is refused like the package itself", () => {
      expect(
        aliased(
          {
            name: "@morph/sdk",
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/@morph/sdk/-/sdk-1.0.0.tgz",
          },
          "node_modules/sdk-alias",
        ),
      ).toMatchObject({ ok: false, code: "THEME_DEPS_PLATFORM_PACKAGE" });
      expect(
        aliased(
          {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/@morph/sdk/-/sdk-1.0.0.tgz",
          },
          "node_modules/sdk-alias",
        ),
      ).toMatchObject({ ok: false, code: "THEME_DEPS_PLATFORM_PACKAGE" });
    });
  });

  // The pins are the toolchain's own: a framework package it does not
  // declare is a registry that cannot be built on, never a pin skipped.
  it("refuses, rather than leaving a framework package unpinned, on a toolchain that declares no version of it", () => {
    const { vite: _vite, ...withoutVite } = ASTRO.directDependencies;
    const refused = plan(themeDependencyFixtureFiles(), {
      ...ASTRO,
      directDependencies: withoutVite,
    });
    expect(refused).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
    });
    if (!refused.ok) expect(refused.message).toContain('"vite"');
  });

  it("refuses the toolchain's version resolved from somewhere else", () => {
    expect(
      plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            lock.packages["node_modules/astro"]!.resolved =
              "https://registry.npmjs.org/not-astro/-/not-astro-7.4.4.tgz";
          }),
        }),
      ),
    ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
  });

  it("refuses a lockfile that installs no framework at all", () => {
    expect(
      plan(
        themeDependencyFixtureFiles({
          manifest: editedManifest((manifest) => {
            delete manifest.dependencies.astro;
          }),
          lockfile: editedLockfile((lock) => {
            delete lock.packages["node_modules/astro"];
            delete (lock.packages[""]!.dependencies as Record<string, string>).astro;
          }),
        }),
      ),
    ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
  });

  it("refuses a Theme that installs a package of Morph's own", () => {
    const refused = plan(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          manifest.dependencies["@morph/sdk"] = "1.0.0";
        }),
        lockfile: editedLockfile((lock) => {
          (lock.packages[""]!.dependencies as Record<string, string>)["@morph/sdk"] =
            "1.0.0";
          lock.packages["node_modules/@morph/sdk"] = {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/@morph/sdk/-/sdk-1.0.0.tgz",
            integrity: "sha512-AAAA",
          };
        }),
      }),
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_PLATFORM_PACKAGE",
    });
    expect(() =>
      materialize(
        themeDependencyFixtureFiles({
          manifest: editedManifest((manifest) => {
            manifest.dependencies["@morph/sdk"] = "1.0.0";
          }),
          lockfile: editedLockfile((lock) => {
            (lock.packages[""]!.dependencies as Record<string, string>)["@morph/sdk"] =
              "1.0.0";
            lock.packages["node_modules/@morph/sdk"] = {
              version: "1.0.0",
              resolved: "https://registry.npmjs.org/@morph/sdk/-/sdk-1.0.0.tgz",
              integrity: "sha512-AAAA",
            };
          }),
        }),
      ),
    ).toThrow(/^THEME_DEPS_PLATFORM_PACKAGE: /);
  });
});

describe("where a lockfile's packages come from", () => {
  const withSource = (resolved: string, integrity?: string) =>
    plan(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          const entry = lock.packages["node_modules/ms"]!;
          entry.resolved = resolved;
          if (integrity === undefined) delete entry.integrity;
        }),
      }),
    );

  it("accepts the public registry and a GitHub commit, pinned", () => {
    expect(
      withSource(
        "git+ssh://git@github.com/vercel/ms.git#1da7fb0d29691f3e2e488e24b436261266c692ce",
      ),
    ).toMatchObject({ ok: true });
  });

  it("refuses a git source that is not pinned to a commit", () => {
    expect(
      withSource("git+ssh://git@github.com/vercel/ms.git#main"),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_GIT_REF_UNPINNED" });
  });

  it("refuses another registry or git host, without echoing its address", () => {
    const refused = withSource(
      "https://user:npm_secrettoken@registry.example.com/ms/-/ms-2.1.3.tgz",
      "sha512-AAAA",
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_SOURCE_NOT_ALLOWED",
    });
    if (!refused.ok) {
      expect(refused.message).toContain("registry.example.com");
      expect(refused.message).not.toContain("npm_secrettoken");
    }
    expect(
      withSource(
        "git+ssh://git@gitlab.com/vercel/ms.git#1da7fb0d29691f3e2e488e24b436261266c692ce",
      ),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_SOURCE_NOT_ALLOWED" });
  });

  it("refuses a registry package without an integrity", () => {
    expect(
      withSource("https://registry.npmjs.org/ms/-/ms-2.1.3.tgz"),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_SOURCE_NOT_ALLOWED" });
  });
});

describe("the Theme's .npmrc", () => {
  const withNpmrc = (content: string) =>
    plan([...themeDependencyFixtureFiles(), { path: ".npmrc", content }]);

  it("is honoured for install-behaviour keys, which then are part of the key", () => {
    const planned = withNpmrc(
      "# how this project installs\nlegacy-peer-deps=true\nengine-strict = true\nstrict-peer-deps=false\n",
    );
    expect(planned).toMatchObject({
      ok: true,
      install: { npmFlags: ["--engine-strict", "--legacy-peer-deps"] },
    });
    expect(planned.ok && planned.install?.installKey).not.toBe(
      install().installKey,
    );
    expect(install().npmFlags).toEqual([]);
  });

  it("reads other harmless keys and uses none of them", () => {
    expect(withNpmrc("fund=false\nsave-exact=true\n")).toMatchObject({
      ok: true,
      install: { npmFlags: [], ignoredNpmrcKeys: ["fund", "save-exact"] },
    });
  });

  it.each([
    ["registry=https://npm.example.com/", "registry"],
    ["@acme:registry=https://npm.example.com/", "@acme:registry"],
    ["//npm.example.com/:_authToken=npm_SECRETVALUE", ":_authToken"],
    ["_auth=U0VDUkVUVkFMVUU=", "_auth"],
    ["_authToken=npm_SECRETVALUE", "_authToken"],
    ["cafile=/etc/SECRETVALUE.pem", "cafile"],
    ["https-proxy=http://user:SECRETVALUE@proxy:8080", "https-proxy"],
    ["strict-ssl=false", "strict-ssl"],
    ["ignore-scripts=true", "ignore-scripts"],
  ])("refuses %s, naming the key and never its value", (line, key) => {
    const refused = withNpmrc(`legacy-peer-deps=true\n${line}\n`);
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_NPMRC_REFUSED",
    });
    if (refused.ok) return;
    expect(refused.message).toContain(key);
    expect(refused.message).not.toContain("SECRETVALUE");
    expect(refused.message).not.toContain("npm.example.com");
    expect(() =>
      materialize([
        ...themeDependencyFixtureFiles(),
        { path: ".npmrc", content: `${line}\n` },
      ]),
    ).toThrow(/^THEME_DEPS_NPMRC_REFUSED: /);
  });

  it("refuses a honoured key with a value that is not a boolean", () => {
    expect(withNpmrc("legacy-peer-deps=${SOME_ENV}\n")).toMatchObject({
      ok: false,
      code: "THEME_DEPS_NPMRC_REFUSED",
    });
  });

  it("accepts any patch of the compiler's certified minor, and no other minor", () => {
    const withCompiler = (version: string) =>
      plan(
        themeDependencyFixtureFiles({
          lockfile: editedLockfile((lock) => {
            const entry = lock.packages["node_modules/@astrojs/compiler-rs"]!;
            entry.version = version;
            entry.resolved = `https://registry.npmjs.org/@astrojs/compiler-rs/-/compiler-rs-${version}.tgz`;
          }),
        }),
      );
    expect(withCompiler("0.5.2")).toMatchObject({ ok: true });
    expect(withCompiler("0.6.0")).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
    });
  });
});

describe("the identity of what is installed", () => {
  it("is the same for the same two files on the same toolchain", () => {
    const first = install();
    const second = install(themeDependencyFixtureFiles());
    expect(second.installKey).toBe(first.installKey);
    expect(first.installKey).toMatch(/^[0-9a-f]{64}$/);
    expect(first.policyVersion).toBe(THEME_DEPENDENCY_INSTALL_POLICY_VERSION);
    // No other file of the Theme is part of it.
    expect(
      install([
        ...themeDependencyFixtureFiles(),
        { path: "src/pages/other.astro", content: "<p>other</p>\n" },
      ]).installKey,
    ).toBe(first.installKey);
  });

  it("changes with the lockfile, the declared dependencies and the toolchain", () => {
    const base = install().installKey;
    const relocked = install(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/ms"]!.integrity = "sha512-BBBB";
        }),
      }),
    ).installKey;
    expect(relocked).not.toBe(base);
    const otherToolchain = planThemeDependencyInstall(
      themeDependencyFixtureFiles(),
      { ...ASTRO, id: "f".repeat(64) },
    );
    expect(otherToolchain.ok && otherToolchain.install?.installKey).not.toBe(base);
  });

  it("does not change with the Theme's scripts, which run after the install", () => {
    const rescripted = install(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          manifest.scripts.postinstall = "node tools/other.mjs";
          manifest.scripts.prepare = "node tools/prepare.mjs";
        }),
      }),
    );
    expect(rescripted.installKey).toBe(install().installKey);
    expect(rescripted.rootScripts).toEqual(["postinstall", "prepare"]);
  });

  it("adds the toolchain's Cloudflare adapter only where the lockfile installs none, under another key", () => {
    expect(install().supplyFrom).toBeNull();
    const adapterless = install(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          delete manifest.dependencies["@astrojs/cloudflare"];
        }),
        lockfile: editedLockfile((lock) => {
          delete lock.packages["node_modules/@astrojs/cloudflare"];
          const root = lock.packages[""] as { dependencies: Record<string, string> };
          delete root.dependencies["@astrojs/cloudflare"];
        }),
      }),
    );
    expect(adapterless.supplyFrom).toBe(ASTRO.root);
    expect(adapterless.packageNames).not.toContain("@astrojs/cloudflare");
    // What the plan adds is named by the plan, so whoever approves imports
    // reads it from here: the adapter, and nothing a Theme did not install.
    expect(adapterless.suppliedPackages).toEqual(["@astrojs/cloudflare"]);
    expect(install().suppliedPackages).toEqual([]);
    // Not the key of the same two files on a platform that added nothing.
    expect(adapterless.installKey).toMatch(/^[0-9a-f]{64}$/);
    expect(adapterless.installKey).not.toBe(install().installKey);
  });

  it("is not planned for a TanStack Start Theme whose lockfile is another framework's", () => {
    expect(plan(themeDependencyFixtureFiles(), START)).toMatchObject({
      ok: true,
      install: null,
      notUsed: { code: "UNSUPPORTED_THEME_TOOLCHAIN" },
    });
  });
});

describe("the build's input hash", () => {
  it("is the same for the same source, and names the installed set", () => {
    const first = materialize(themeDependencyFixtureFiles());
    const second = materialize(themeDependencyFixtureFiles());
    expect(second.inputHash).toBe(first.inputHash);
    const serialized = JSON.parse(
      serializeCompilerInput(
        {
          files: first.files,
          entry: first.entry,
          framework: "astro",
          inputHashFormat: 2,
          toolchainId: ASTRO.id,
          dependencyInstall: {
            policyVersion: 1,
            installKey: install().installKey,
            rootScripts: ["postinstall"],
          },
        },
        { id: first.compilerId, version: first.compilerVersion },
      ),
    );
    expect(serialized.dependencyInstall).toEqual({
      policyVersion: THEME_DEPENDENCY_INSTALL_POLICY_VERSION,
      installKey: install().installKey,
      rootScripts: ["postinstall"],
    });
  });

  it("changes when the lockfile changes", () => {
    const base = materialize(themeDependencyFixtureFiles()).inputHash;
    const relocked = materialize(
      themeDependencyFixtureFiles({
        lockfile: editedLockfile((lock) => {
          lock.packages["node_modules/ms"]!.integrity = "sha512-BBBB";
        }),
      }),
    ).inputHash;
    expect(relocked).not.toBe(base);
    expect(THEME_DEPS_LOCKFILE).toContain('"node_modules/ms"');
  });

  it("hashes a Theme linked to the toolchain exactly as before installs existed", () => {
    const files = astroThemeFiles().map((file) => ({ ...file }));
    const input = materialize(files);
    const serialized = serializeCompilerInput(
      {
        files: input.files,
        entry: input.entry,
        framework: "astro",
        inputHashFormat: 2,
        toolchainId: ASTRO.id,
      },
      { id: input.compilerId, version: input.compilerVersion },
    );
    expect(serialized).not.toContain("dependencyInstall");
    expect(Object.keys(JSON.parse(serialized))).toEqual([
      "inputHashFormat",
      "framework",
      "toolchainId",
      "compilerId",
      "compilerVersion",
      "entry",
      "files",
    ]);
  });
});

/**
 * `npm ci` runs each root lifecycle script by itself. Morph runs them with
 * `npm run`, which also runs `pre<name>` and `post<name>` around the name it
 * is given. For the names Morph asks for one by one, a Theme that declares
 * such a script would have it run where `npm ci` runs nothing.
 */
describe("a root script only `npm run` would run", () => {
  const withScripts = (scripts: Record<string, string>) =>
    plan(
      themeDependencyFixtureFiles({
        manifest: editedManifest((manifest) => {
          manifest.scripts = scripts;
        }),
      }),
    );

  it.each([
    [{ preinstall: "node a.mjs", prepreinstall: "node b.mjs" }, "prepreinstall", "preinstall"],
    [{ postinstall: "node a.mjs", postpostinstall: "node b.mjs" }, "postpostinstall", "postinstall"],
    [{ prepublish: "node a.mjs", postprepublish: "node b.mjs" }, "postprepublish", "prepublish"],
    [{ postprepare: "node a.mjs", prepostprepare: "node b.mjs" }, "prepostprepare", "postprepare"],
  ])("refuses %j, naming the script and the one that would run it", (scripts, extra, by) => {
    const refused = withScripts(scripts);
    expect(refused).toMatchObject({
      ok: false,
      code: "THEME_DEPS_ROOT_SCRIPT_UNSUPPORTED",
    });
    if (!refused.ok) {
      expect(refused.message).toContain(`"${extra}"`);
      expect(refused.message).toContain(`"${by}"`);
    }
  });

  it("accepts the same name where nothing Morph runs would run it", () => {
    // With `install` declared, one `npm run install` runs the three; nothing
    // is asked for as `preinstall`, so `prepreinstall` never runs.
    const planned = withScripts({
      preinstall: "node a.mjs",
      install: "node c.mjs",
      prepreinstall: "node b.mjs",
    });
    expect(planned, planned.ok ? "" : planned.message).toMatchObject({ ok: true });
    // Declared with nothing to run it at all.
    expect(withScripts({ prepreinstall: "node b.mjs", build: "astro build" })).toMatchObject({
      ok: true,
    });
  });

  it("says which scripts one command runs", () => {
    expect(themeRootScriptRuns(["preinstall", "install", "postinstall", "postprepare"])).toEqual([
      { script: "install", events: ["preinstall", "install", "postinstall"] },
      { script: "postprepare", events: ["postprepare"] },
    ]);
  });
});

describe("what a notice may say of a Theme's .npmrc", () => {
  const lock = { path: "package-lock.json", content: "{}" };
  const npmrc = (content: string) => ({ path: ".npmrc", content });

  it("names the settings the install honours and the ones it does not, when the Theme installs from a lockfile", () => {
    expect(
      themeNpmrcUse([
        lock,
        npmrc("legacy-peer-deps=true\nsave-exact=true\nengine-strict=false\n"),
      ]),
    ).toEqual({
      honoured: ["legacy-peer-deps"],
      ignored: ["save-exact"],
      supported: ["legacy-peer-deps", "strict-peer-deps", "engine-strict"],
    });
  });

  it("says nothing where the file has no effect or is refused", () => {
    // No lockfile: nothing is installed from the Theme, so nothing is read.
    expect(themeNpmrcUse([npmrc("legacy-peer-deps=true\n")])).toBeNull();
    // No root .npmrc.
    expect(
      themeNpmrcUse([lock, { path: "packages/app/.npmrc", content: "legacy-peer-deps=true\n" }]),
    ).toBeNull();
    // A refused key: the plan refuses the build with its own message.
    expect(
      themeNpmrcUse([lock, npmrc("//registry.example/:_authToken=secret-token\n")]),
    ).toBeNull();
  });
});

/**
 * The Astro 7.5 project the container acceptance saves
 * (e2e/astro-publish-acceptance.spec.ts): its own files choose the toolchain,
 * and its lockfile is one that toolchain installs.
 */
describe("the Astro 7.5 project fixture", () => {
  const files = astro75ProjectFiles("morph-astro-75-fixture");
  const toolchain = selectThemeToolchain("astro", files);

  it("is built on the Astro 7.5 toolchain, chosen by its lockfile", () => {
    expect(toolchain.directDependencies.astro).toMatch(/^7\.5\./);
    expect(astroCloudflareSetup(toolchain)).toBe("cloudflare-config");
    expect(toolchain.id).not.toBe(ASTRO.id);
    expect(files.map((file) => file.path)).not.toContain("wrangler.jsonc");
  });

  it("installs its lockfile, with the adapter the lockfile holds", () => {
    const planned = plan(files, toolchain);
    if (!planned.ok || !planned.install) {
      throw new Error(planned.ok ? "no install planned" : planned.message);
    }
    expect(planned.install.lockfile).toBe(ASTRO_75_PROJECT_LOCKFILE);
    expect(planned.install.supplyFrom).toBeNull();
    for (const name of ["astro", "@astrojs/cloudflare", "cf", "vite"]) {
      expect(planned.install.packageNames).toContain(name);
    }
  });

  it("is refused on the Astro 7.4 toolchain, naming the version it holds", () => {
    const refused = plan(files, ASTRO);
    expect(refused).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
    });
  });

  const edited = (
    edit: (lock: {
      packages: Record<string, Record<string, unknown>>;
    }) => void,
    manifest?: (manifest: Record<string, any>) => void,
  ) =>
    files.map((file) => {
      if (file.path === "package-lock.json") {
        const lock = JSON.parse(file.content);
        edit(lock);
        return { ...file, content: `${JSON.stringify(lock, null, 2)}\n` };
      }
      if (file.path === "package.json" && manifest) {
        const parsed = JSON.parse(file.content);
        manifest(parsed);
        return { ...file, content: `${JSON.stringify(parsed, null, 2)}\n` };
      }
      return file;
    });

  // This toolchain's Cloudflare tool is `cf`, which it declares; the pin is
  // read from the toolchain, not from a list written for Astro 7.4.
  it("holds cf, the tool this toolchain declares, to the toolchain's version", () => {
    expect(toolchain.directDependencies.cf).toBeDefined();
    const refused = plan(
      edited((lock) => {
        const entry = lock.packages["node_modules/cf"]!;
        entry.version = "99.0.0";
        entry.resolved = "https://registry.npmjs.org/cf/-/cf-99.0.0.tgz";
      }),
      toolchain,
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
    });
    if (refused.ok) return;
    expect(refused.message).toContain("cf 99.0.0");
    expect(refused.message).toContain(`cf ${toolchain.directDependencies.cf}`);
  });

  // It holds no Wrangler at all, so there is no version to hold one to: a
  // project's own Wrangler (for `wrangler types`, say) is the project's.
  it("installs a project's own wrangler, which this toolchain does not hold", () => {
    expect(toolchain.directDependencies.wrangler).toBeUndefined();
    const planned = plan(
      edited(
        (lock) => {
          const root = lock.packages[""]!;
          root.devDependencies = {
            ...(root.devDependencies as Record<string, string> | undefined),
            wrangler: "4.173.1",
          };
          lock.packages["node_modules/wrangler"] = {
            version: "4.173.1",
            resolved: "https://registry.npmjs.org/wrangler/-/wrangler-4.173.1.tgz",
            integrity: "sha512-AAAA",
            dev: true,
          };
        },
        (manifest) => {
          manifest.devDependencies = {
            ...manifest.devDependencies,
            wrangler: "4.173.1",
          };
        },
      ),
      toolchain,
    );
    expect(planned, planned.ok ? "" : planned.message).toMatchObject({ ok: true });
    if (planned.ok && planned.install) {
      expect(planned.install.packageNames).toContain("wrangler");
    }
  });
});

describe("a TanStack Start Theme's own packages", () => {
  const start = (files: { path: string; content: string }[]) =>
    plan(files, START);
  const linked = (files: { path: string; content: string }[]) => {
    const planned = start(files);
    if (!planned.ok || planned.install) throw new Error("not linked");
    return planned.notUsed;
  };

  it("are installed from its lockfile", () => {
    const planned = start(startDependencyFixtureFiles());
    if (!planned.ok || !planned.install) throw new Error("no install planned");
    expect(planned.install.packageNames).toEqual(
      expect.arrayContaining(["nanoid", "zustand", "react", "vite"]),
    );
    expect(planned.install.supplyFrom).toBeNull();
    expect(planned.install.suppliedPackages).toEqual([]);
  });

  it("are not installed when it declares nothing the toolchain lacks, lockfile or not", () => {
    const files = editedStartPackages((lock, manifest) => {
      for (const name of ["nanoid", "zustand"]) {
        delete manifest.dependencies[name];
        delete lock.packages[""]!.dependencies[name];
        delete lock.packages[`node_modules/${name}`];
      }
      // Its own React is no reason to install either: it was never read.
      lock.packages["node_modules/react"]!.version = "19.3.1";
    });
    expect(start(files)).toEqual({ ok: true, install: null });
  });

  it("may hold another React than the toolchain's", () => {
    const planned = start(
      editedStartPackages((lock, manifest) => {
        for (const name of ["react", "react-dom"]) {
          manifest.dependencies[name] = "19.3.1";
          lock.packages[""]!.dependencies[name] = "19.3.1";
          lock.packages[`node_modules/${name}`]!.version = "19.3.1";
        }
      }),
    );
    expect(planned).toMatchObject({ ok: true, install: { mode: "install" } });
  });

  it("keep the toolchain link, saying why, where the lockfile cannot be used", () => {
    expect(linked(startDependencyFixtureFiles({ lockfile: null }))).toMatchObject({
      code: "THEME_DEPS_LOCKFILE_MISSING",
      message: expect.stringContaining("nanoid, zustand"),
    });
    expect(
      linked(
        editedStartPackages((lock) => {
          lock.packages["node_modules/@tanstack/react-start"]!.version = "1.158.0";
        }),
      ),
    ).toMatchObject({
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
      message: expect.stringContaining(
        `@tanstack/react-start@${START.directDependencies["@tanstack/react-start"]}`,
      ),
    });
    expect(
      linked(
        editedStartPackages((lock) => {
          delete lock.packages["node_modules/@cloudflare/vite-plugin"];
        }),
      )?.message,
    ).toContain("@cloudflare/vite-plugin");
  });

  it("are not used with a second copy of React or Router, naming who brings it", () => {
    const second = (name: string) =>
      linked(
        editedStartPackages((lock) => {
          lock.packages[`node_modules/zustand/node_modules/${name}`] = {
            ...lock.packages[`node_modules/${name}`]!,
          };
        }),
      );
    for (const name of ["react", "react-dom", "@tanstack/react-router"]) {
      expect(second(name)?.code, name).toBe("UNSUPPORTED_THEME_TOOLCHAIN");
      expect(second(name)?.message, name).toContain(`a second copy of ${name}`);
      expect(second(name)?.message, name).toContain("zustand");
    }
  });

  it("are not used with a React and a react-dom of different versions", () => {
    expect(
      linked(
        editedStartPackages((lock) => {
          lock.packages["node_modules/react"]!.version = "19.3.1";
        }),
      )?.message,
    ).toContain("must be the same version");
  });

  it("enter the build's input hash, and only when they are installed", () => {
    const files = startDependencyFixtureFiles();
    const input = materialize(files, "tanstack-start");
    expect(input.buildMode).toBe("native");
    const planned = start(files);
    if (!planned.ok || !planned.install) throw new Error("no install planned");
    const hashed = (installed: boolean) =>
      sha256(
        serializeCompilerInput(
          {
            files: input.files,
            entry: input.entry,
            framework: "tanstack-start",
            inputHashFormat: 2,
            toolchainId: START.id,
            ...(installed
              ? {
                  dependencyInstall: themeDependencyInstallIdentity(
                    planned.install!,
                  ),
                }
              : {}),
          },
          { id: input.compilerId, version: input.compilerVersion },
        ),
      );
    expect(input.inputHash).toBe(hashed(true));
    expect(input.inputHash).not.toBe(hashed(false));
  });

  it("are held to the lockfile and not to the toolchain's own pins in package.json", () => {
    const ranges = editedStartPackages((lock, manifest) => {
      for (const field of ["dependencies", "devDependencies"]) {
        for (const [name, version] of Object.entries(manifest[field])) {
          manifest[field][name] = `^${version}`;
          lock.packages[""]![field][name] = `^${version}`;
        }
      }
    });
    expect(() => materialize(ranges, "tanstack-start")).not.toThrow();
    // Without the lockfile the pins still hold, and the refusal says what
    // would let the project use its own.
    expect(() =>
      materialize(
        ranges.filter((file) => file.path !== "package-lock.json"),
        "tanstack-start",
      ),
    ).toThrow(/^INVALID_START_PACKAGE: .*own packages instead: THEME_DEPS_LOCKFILE_MISSING/s);
  });
});

describe("a lockfile written before a security patch of Vite", () => {
  // What a site saved before Morph moved to the fixed Vite; it did not change.
  const saved = (files: { path: string; content: string }[], vite: string) =>
    files.map((file) =>
      /^package(-lock)?\.json$/.test(file.path)
        ? { ...file, content: file.content.replaceAll("8.3.8", vite) }
        : file,
    );
  const changed = (
    files: { path: string; content: string }[],
    change: (packages: Record<string, Record<string, unknown>>) => void,
  ) =>
    files.map((file) => {
      if (file.path !== "package-lock.json") return file;
      const lock = JSON.parse(file.content);
      change(lock.packages);
      return { ...file, content: JSON.stringify(lock) };
    });
  const astro = saved(themeDependencyFixtureFiles(), "8.3.5");

  it.each([
    ["astro", ASTRO, themeDependencyFixtureFiles(), "8.3.5"],
    ["Start", START, startDependencyFixtureFiles(), "8.3.3"],
  ] as const)(
    "%s: installs as it is saved, and asks for the fixed patch",
    (_name, toolchain, files, earlier) => {
      expect(toolchain.directDependencies.vite).toBe("8.3.8");
      const planned = plan(saved([...files], earlier), toolchain);
      if (!planned.ok || !planned.install)
        throw new Error(planned.ok ? "no install planned" : planned.message);
      expect(planned.install.warnings).toEqual([
        expect.stringMatching(
          new RegExp(`installs vite ${earlier}, and vite 8\\.3\\.8 fixes a security problem`),
        ),
      ]);
    },
  );

  it("is that one patch only: another, or the other framework's, is refused", () => {
    for (const vite of ["8.3.3", "8.3.4", "8.3.6", "8.2.9"])
      expect(
        plan(saved(themeDependencyFixtureFiles(), vite)),
        vite,
      ).toMatchObject({ ok: false, code: "UNSUPPORTED_THEME_TOOLCHAIN" });
    // A Start Theme refused keeps the toolchain it was built on, and says why.
    expect(
      plan(saved(startDependencyFixtureFiles(), "8.3.5"), START),
    ).toMatchObject({
      install: null,
      notUsed: { message: expect.stringContaining("installs vite 8.3.5") },
    });
  });

  it("comes from the registry, under its own name", () => {
    for (const resolved of [
      "https://registry.npmjs.org/vite/-/vite-8.3.4.tgz",
      "https://registry.npmjs.org/other/-/vite-8.3.5.tgz",
      undefined,
    ])
      expect(
        plan(
          changed(astro, (packages) => {
            packages["node_modules/vite"]!.resolved = resolved;
          }),
        ).ok,
        String(resolved),
      ).toBe(false);
  });

  it("is the copy the Theme builds on, never one inside the framework", () => {
    const refused = plan(
      changed(themeDependencyFixtureFiles(), (packages) => {
        packages["node_modules/astro/node_modules/vite"] = {
          ...packages["node_modules/vite"],
          version: "8.3.5",
          resolved: "https://registry.npmjs.org/vite/-/vite-8.3.5.tgz",
        };
      }),
    );
    expect(refused).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_THEME_TOOLCHAIN",
    });
  });
});

it("checks a native Start project's own ranges against its lock even when all names are on the platform", () => {
  const files = editedStartPackages((lock, manifest) => {
    for (const name of ["nanoid", "zustand"]) {
      delete manifest.dependencies[name];
      delete lock.packages[""]!.dependencies[name];
      delete lock.packages[`node_modules/${name}`];
    }
    manifest.dependencies.react = "^19.2.1";
    lock.packages[""]!.dependencies.react = "^19.2.1";
  });
  expect(planThemeDependencyInstall(files, START)).toMatchObject({
    ok: true,
    install: { mode: "install" },
  });
  expect(() => materialize(files, "tanstack-start")).not.toThrow();
});

describe("a Start project on its own versions, from package-lock.json", () => {
  const own = (versions: Record<string, string>) =>
    plan(
      editedStartPackages(({ packages }) => {
        for (const [name, version] of Object.entries(versions)) {
          const pkg = name.split("/node_modules/").at(-1)!;
          packages["node_modules/" + name] = {
            ...packages["node_modules/" + name],
            version,
            integrity: "sha512-test",
            resolved: `https://registry.npmjs.org/${pkg}/-/${pkg.split("/").at(-1)}-${version}.tgz`,
          };
        }
      }),
      START,
    );

  it("installs them, says so, and binds the build to the Vite it locks", () => {
    expect(
      own({ "@tanstack/react-start": "1.167.58", vite: "8.4.2" }),
    ).toMatchObject({
      ok: true,
      install: {
        alternateStartVite: "8.4.2",
        warnings: expect.arrayContaining([
          expect.stringContaining("@tanstack/react-start 1.167.58"),
          expect.stringContaining("vite 8.4.2"),
        ]),
      },
    });
  });

  it.each([
    ["a Vite before the release that holds the security fix", { vite: "8.3.4" }],
    ["another major of Vite", { vite: "9.0.0" }],
    ["a prerelease", { "@tanstack/react-start": "1.171.0-beta.1" }],
    ["a Start older than any proven", { "@tanstack/react-start": "1.150.0" }],
    ["another major of the Cloudflare plugin", { "@cloudflare/vite-plugin": "2.0.3" }],
  ])("does not install %s", (_label, versions) => {
    expect(own(versions as Record<string, string>)).toMatchObject({
      ok: true,
      install: null,
      notUsed: { code: "UNSUPPORTED_THEME_TOOLCHAIN" },
    });
  });
});

it("installs Start 1.169 with the Wrangler its Cloudflare plugin asks for", () => {
  const files = (server: string) =>
    editedStartPackages(({ packages }) => {
      for (const [name, version] of Object.entries({
        "@cloudflare/vite-plugin": "1.70.1",
        "@cloudflare/vite-plugin/node_modules/wrangler": "4.164.0",
        "@tanstack/react-start": "1.169.7",
        "@tanstack/router-plugin": "1.169.0",
        "@tanstack/start-server-core": server,
        wrangler: "4.166.0",
      })) {
        const pkg = name.split("/node_modules/").at(-1)!;
        packages["node_modules/" + name] = {
          version,
          integrity: "sha512-test",
          resolved: `https://registry.npmjs.org/${pkg}/-/${pkg.split("/").at(-1)}-${version}.tgz`,
        };
      }
    });
  for (const server of ["1.167.7", "1.169.45"]) {
    expect(plan(files(server), START)).toMatchObject({
      ok: true,
      install: { mode: "install" },
    });
  }
});

it("installs the plugin's own Wrangler from Wrangler's address only", () => {
  const files = (address: string) =>
    editedStartPackages(({ packages }) => {
      packages["node_modules/@cloudflare/vite-plugin/node_modules/wrangler"] = {
        version: "4.164.0",
        integrity: "sha512-test",
        resolved: `https://registry.npmjs.org/${address}-4.164.0.tgz`,
      };
    });
  expect(plan(files("wrangler/-/wrangler"), START)).toMatchObject({ ok: true, install: { mode: "install" } });
  expect(plan(files("other/-/other"), START)).not.toMatchObject({ install: { mode: "install" } });
});

describe("adapterless npm Astro 7.4 static toolchain", () => {
  function locked(vite = "8.3.8", compiler = "0.5.3", adapter = false) {
    const dependencies = {
      astro: "7.4.12",
      ...(adapter ? { "@astrojs/cloudflare": "14.4.5" } : {}),
    };
    const lockfile = editedLockfile(({ packages }) => {
      packages[""] = { dependencies };
      if (!adapter) {
        delete packages["node_modules/@astrojs/cloudflare"];
        delete packages["node_modules/@cloudflare/vite-plugin"];
      }
      for (const [name, version] of Object.entries({
        astro: "7.4.12",
        vite,
        "@astrojs/compiler-rs": compiler,
      })) {
        const entry = packages["node_modules/" + name]!;
        entry.version = version;
        entry.resolved =
          "https://registry.npmjs.org/" +
          name +
          "/-/" +
          name.split("/").at(-1) +
          "-" +
          version +
          ".tgz";
      }
    });
    return plan(
      themeDependencyFixtureFiles({
        lockfile,
        manifest: JSON.stringify({ dependencies }),
      }),
    );
  }
  it("checks the adapter major and compiler interface independently of Vite", () => {
    expect(locked()).toMatchObject({
      ok: true,
      install: { suppliedPackages: ["@astrojs/cloudflare"] },
    });
    expect(locked("8.3.7").ok).toBe(true);
    expect(locked("8.3.8", "0.6.0").ok).toBe(false);
    expect(locked("8.4.6", "0.5.3", true)).toMatchObject({ ok: true, install: { supplyFrom: null } });
  });
});

describe("Astro 6 static Cloudflare Pages Functions", () => {
  function pages(output = "./dist", vite = "7.3.1", handler = true, predev = "node scripts/generate.mjs") {
    const dependencies = { astro: "^6.1.1", wrangler: "^4.77.0" };
    const lockfile = editedLockfile(({ packages }) => {
      for (const key of Object.keys(packages)) delete packages[key];
      packages[""] = { dependencies };
      for (const [name, version] of Object.entries({
        astro: "6.1.1", vite, "@astrojs/compiler": "3.0.1", wrangler: "4.77.0",
      })) {
        packages["node_modules/" + name] = {
          version,
          resolved: "https://registry.npmjs.org/" + name + "/-/" +
            name.split("/").at(-1) + "-" + version + ".tgz",
          integrity: "sha512-" + "A".repeat(86) + "==",
        };
      }
    });
    return plan([
      { path: "scripts/generate.mjs", content: "export {}" },
      { path: "package.json", content: JSON.stringify({ dependencies, scripts: {
        dev: "astro dev", build: "astro build", predev, prebuild: "node scripts/not-present.js",
      } }) },
      { path: "package-lock.json", content: lockfile },
      { path: "astro.config.mjs", content: 'export default { output: "static" }' },
      { path: "wrangler.toml", content: 'pages_build_output_dir = "' + output + '"' },
      ...(handler ? [{ path: "functions/health.js", content: "export function onRequest() {}" }] : []),
    ]);
  }
  it("keeps the frozen Pages project independent of the Workers adapter", () => {
    expect(pages()).toMatchObject({ ok: true, install: { suppliedPackages: ["@astrojs/compiler-rs"], supplyFrom: ASTRO.root } });
  });
  it("plans only declared local asset generators and excludes compound shell commands", () => {
    expect(pages()).toMatchObject({ install: { assetScripts: ["predev"] } });
    const unsafe = pages("./dist", "7.3.1", true, "node scripts/generate.mjs; echo unexpected");
    expect(unsafe.ok).toBe(true);
    if (unsafe.ok) expect(unsafe.install?.assetScripts).toBeUndefined();
  });
  it("does not relax Workers or mixed toolchains", () => {
    expect(pages("other").ok).toBe(false);
    expect(pages("./dist", "7.3.2").ok).toBe(false);
    expect(pages("./dist", "7.3.1", false).ok).toBe(false);
  });
});

describe("Astro static npm compiler resolution", () => {
  function locked(nested = "0.4.0", extra = false) {
    const dependencies = { astro: "^7.3.1", "astro-eslint-parser": "^3.0.0" };
    const packages: Record<string, Record<string, unknown>> = { "": { dependencies } };
    for (const [path, version] of Object.entries({
      astro: "7.3.1", vite: "8.2.0", "astro-eslint-parser": "3.0.0",
      "@astrojs/compiler-rs": "0.3.2",
      "astro/node_modules/@astrojs/compiler-rs": nested,
      ...(extra ? { "other/node_modules/@astrojs/compiler-rs": nested } : {}),
    })) {
      const name = path.split("/node_modules/").at(-1)!;
      packages["node_modules/" + path] = {
        version,
        resolved: "https://registry.npmjs.org/" + name + "/-/" +
          name.split("/").at(-1) + "-" + version + ".tgz",
        integrity: "sha512-" + "A".repeat(86) + "==",
      };
    }
    packages["node_modules/astro"]!.dependencies = { "@astrojs/compiler-rs": "^0.4.0" };
    packages["node_modules/astro-eslint-parser"]!.dependencies = { "@astrojs/compiler-rs": "^0.3.1" };
    return plan([
      { path: "package.json", content: JSON.stringify({ dependencies }) },
      { path: "package-lock.json", content: JSON.stringify({ lockfileVersion: 3, packages }) },
      { path: "astro.config.mjs", content: 'export default { output: "static" }' },
      { path: "wrangler.jsonc", content: '{"assets":{"directory":"./dist"}}' },
    ]);
  }
  it("certifies the lint and runtime pair without accepting a third copy or unrelated versions", () => {
    expect(locked()).toMatchObject({ ok: true, install: { suppliedPackages: [] } });
    expect(locked("0.4.1").ok).toBe(false);
    expect(locked("0.4.0", true).ok).toBe(false);
  });
});

describe("Astro's own stable tool versions", () => {
  function filesWith(name: string, next: string) {
    const from = ASTRO.directDependencies[name]!;
    return themeDependencyFixtureFiles().map(file =>
      /^package(-lock)?\.json$/.test(file.path)
        ? { ...file, content: file.content.replaceAll(from, next) }
        : file);
  }

  it.each([
    ["astro", "7.4.13"], ["astro", "7.6.0"], ["vite", "8.4.6"],
    ["@astrojs/cloudflare", "14.5.0"], ["@cloudflare/vite-plugin", "1.67.0"],
    ["wrangler", "4.155.0"],
  ])("uses the locked %s %s without reusing the baseline archive", (name, version) => {
    const files = filesWith(name, version);
    const saved = JSON.stringify(files);
    const own = install(files);
    expect(own.installKey).not.toBe(install().installKey);
    expect(own.lockfile).toBe(files.find(file => file.path === "package-lock.json")!.content);
    if (name === "vite") {
      const next = materialize(files);
      expect(next.inputHash).not.toBe(materialize(themeDependencyFixtureFiles()).inputHash);
    }
    expect(own.warnings.join(" ")).toContain(name + " " + version);
    expect(JSON.stringify(files)).toBe(saved);
  });

  it.each(["8.4.6-beta.1", "8.4", "8.04.6", "9.0.0", "8.3.6"])("refuses Vite %s", v => {
    expect(plan(filesWith("vite", v))).toMatchObject({ ok: false });
  });

  it("explains the Vite security floor and the compiler ABI boundary", () => {
    expect(plan(filesWith("vite", "8.3.6"))).toMatchObject({
      ok: false, message: expect.stringContaining("8.3.7"),
    });
    expect(plan(filesWith("@astrojs/compiler-rs", "0.6.1"))).toMatchObject({
      ok: false, message: expect.stringContaining("0.5.x"),
    });
  });

  it("still checks the requested tarball, integrity and nested framework resolution", () => {
    for (const change of ["url", "integrity", "nested"]) {
      const files = filesWith("vite", "8.4.6");
      const file = files.find(f => f.path === "package-lock.json")!;
      const { packages } = JSON.parse(file.content);
      const entry = packages["node_modules/vite"];
      if (change === "url") entry.resolved = entry.resolved.replace("vite-8.4.6", "vite-8.3.8");
      if (change === "integrity") delete entry.integrity;
      if (change === "nested") packages["node_modules/astro/node_modules/vite"] = {
        ...entry, version: "8.3.8", resolved: entry.resolved.replace("vite-8.4.6", "vite-8.3.8"),
      };
      file.content = JSON.stringify({ ...JSON.parse(file.content), packages });
      expect(plan(files), change).toMatchObject({ ok: false });
    }
  });
});
