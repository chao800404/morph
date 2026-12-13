import { staticFrontmatter } from "./astro-static-source";
import { describe, expect, it } from "vitest";
import { astroConfig } from "./astro-native-prerender.fixtures";
import { staticAstroConfig } from "./astro-static-output";

describe("the sealed Astro build mode", () => {
  const config = astroConfig().replace('"server"', '"static"');
  const check = (content: string) =>
    staticAstroConfig([{ path: "astro.config.mjs", content }]);

  it("requires an explicit official adapter and fixed paths", () => {
    expect(check(config)).toBe(true);
    expect(check(config.replace('output: "static",', ""))).toBe(true);
    expect(check(astroConfig())).toBe(false);
  });

  it.each([
    "...other,",
    'outDir: "custom",',
    "integrations: [],",
    'base: "/shop",',
    'output: "static",',
    "[key]: true,",
    'get srcDir() { return "x" },',
  ])("excludes %s", (extra) => {
    expect(check(config.replace("session:", extra + " session:"))).toBe(false);
  });

  it.each([
    'configPath: "bad"',
    "remoteBindings: true",
    "auxiliaryWorkers: []",
    "...opts",
  ])("excludes adapter options %s", (extra) => {
    expect(check(config.replace("inspectorPort: false", extra))).toBe(false);
  });
});

describe("static page frontmatter", () => {
  it.each([
    "export const prerender=false",
    "export const prerender=flag",
    "export function getStaticPaths(){}",
    "export * from './other'",
    "export {mode as prerender} from './other'",
  ])("refuses %s", (source) => {
    expect(staticFrontmatter(source)).toBe(false);
  });
  it("allows an explicit constant and ordinary local code", () => {
    expect(
      staticFrontmatter(
        'export const prerender=true; const text="getStaticPaths";',
      ),
    ).toBe(true);
  });
});
