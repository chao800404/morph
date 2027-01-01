import { describe, expect, it } from "vitest";
import {
  startDependencyFixtureFiles,
  themeDependencyFixtureFiles,
} from "./compiler/theme-dependency-install.test-support";
import { importPackageRefusal } from "./import-package-check";
import { packageRefusalNotice } from "./package-refusal-notice";

const planned = (files: readonly { path: string; content: string }[]) =>
  files.map(({ path, content }) => ({ path, content, size: content.length }));
const npmAstro = (version: string) =>
  planned([
    { path: "astro.config.mjs", content: "export default {};" },
    {
      path: "package.json",
      content: JSON.stringify({ dependencies: { astro: version } }),
    },
    {
      path: "package-lock.json",
      content: JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { astro: version } },
          "node_modules/astro": {
            version,
            resolved: `https://registry.npmjs.org/astro/-/astro-${version}.tgz`,
            integrity: `sha512-${"a".repeat(86)}==`,
          },
        },
      }),
    },
  ]);

describe("the packages of chosen files, before they are uploaded", () => {
  it("calls an Astro Morph no longer runs old, and says what to do", async () => {
    const refusal = await importPackageRefusal(
      npmAstro("5.0.5"),
      "astro",
      true,
    );
    const notice = packageRefusalNotice(refusal!);
    expect(notice.title).toBe("Astro 5.0.5 is too old for Morph");
    expect(notice.detail).toMatch(
      /^Morph works with \d+\.\d+\.\d+\. Run `npm install astro@\d+\.\d+\.\d+` in your project/,
    );
  });

  it("says nothing of packages a build installs", async () => {
    expect(
      await importPackageRefusal(
        planned(themeDependencyFixtureFiles()),
        "astro",
        true,
      ),
    ).toBeNull();
    const start = planned(startDependencyFixtureFiles());
    expect(
      await importPackageRefusal(start, "tanstack-start", true),
    ).toBeNull();
  });

  it("keeps any other reason in its own words, without the code", () => {
    expect(packageRefusalNotice("THEME_DEPS_X: Add a lockfile.")).toEqual({
      title: "This site cannot be shown or published yet",
      detail: "Add a lockfile.",
    });
  });
});
