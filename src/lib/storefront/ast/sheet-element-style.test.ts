import { describe, expect, it } from "vitest";

import type { AppliedStyleReport } from "../editor/style-cascade";
import {
  appliedStyleSources,
  removeAppliedDeclaration,
} from "./applied-style-source";
import { tailwindStylesReach } from "./astro-element-source";
import {
  editSheetElementStyle,
  siteStyleSheet,
  type SheetStyleTarget,
} from "./sheet-element-style";

const ROOT = {
  path: "src/routes/__root.tsx",
  content: `import appCss from '../styles/app.css?url'
import "~/styles/reset.css"
export const Route = createRootRoute({ head: () => ({ links: [{ rel: 'stylesheet', href: appCss }] }) })`,
};
const PAGE = {
  path: "src/routes/about.tsx",
  content: `export function About() {
  return <main><h1 className="hero">About</h1><p className="lead">One</p><p className="lead">Two</p></main>
}`,
};
const APP = {
  path: "src/styles/app.css",
  content: ".lead {\n  color: gray;\n}\n",
};
const RESET = { path: "src/styles/reset.css", content: "* { margin: 0 }\n" };
const files = [ROOT, PAGE, APP, RESET];

const report = (
  ...rules: [selector: string, css: Record<string, string>, media?: string][]
): AppliedStyleReport => ({
  width: 1440,
  rules: rules.map(([selector, css, media]) => ({
    source: "https://preview.test/src/styles/app.css?t=1",
    selectors: [selector],
    media: media ?? null,
    active: true,
    layer: null,
    declarations: Object.entries(css).map(([property, value]) => ({
      property,
      value,
      important: false,
    })),
  })),
});

const target = (over: Partial<SheetStyleTarget> = {}): SheetStyleTarget => ({
  sheet: APP.path,
  path: PAGE.path,
  files,
  classes: ["lead"],
  report: report([".lead", { color: "gray" }]),
  ...over,
});
const edit = (
  changes: Record<string, string>,
  over: Partial<SheetStyleTarget> = {},
  tier: "desktop" | "tablet" | "mobile" = "desktop",
) => editSheetElementStyle({ ...target(over), tag: "p", tier, changes });

describe("the stylesheet a TanStack Start site's rules go to", () => {
  it("is the one its root route brings in last", () => {
    expect(siteStyleSheet(files, PAGE.path)).toBe("src/styles/reset.css");
    expect(siteStyleSheet([ROOT, PAGE, APP], PAGE.path)).toBe(APP.path);
  });

  it("is not a CSS module, and there may be none", () => {
    const root = { ...ROOT, content: `import css from "./root.module.css"` };
    const module = { path: "src/routes/root.module.css", content: "" };
    expect(siteStyleSheet([root, module, PAGE], PAGE.path)).toBeNull();
  });

  it("is only for a site Tailwind does not reach", () => {
    expect(tailwindStylesReach(files, PAGE.path)).toBe(false);
    const tailwind = { ...APP, content: `@import "tailwindcss";` };
    expect(tailwindStylesReach([ROOT, PAGE, tailwind], PAGE.path)).toBe(true);
  });
});

describe("a style of an element in a stylesheet", () => {
  it("gets a class of its own, over the rule it shares", () => {
    expect(edit({ color: "red" })).toEqual({
      ok: true,
      sheet: APP.path,
      before: APP.content,
      after: `${APP.content}.lead.about-text {\n  color: red;\n}\n`,
      addClass: "about-text",
    });
  });

  it("changes the rule only it has, and adds no class", () => {
    const css = ".hero {\n  color: gray;\n}\n";
    const own = [ROOT, PAGE, { ...APP, content: css }];
    expect(
      edit(
        { color: "red", marginTop: "8px" },
        {
          files: own,
          classes: ["hero"],
          report: report([".hero", { color: "gray" }]),
        },
      ),
    ).toMatchObject({
      after: ".hero {\n  color: red;\n  margin-top: 8px;\n}\n",
      addClass: null,
    });
  });

  it("writes a phone's in its own media query", () => {
    expect(edit({ color: "red" }, {}, "mobile")).toMatchObject({
      after: `${APP.content}@media (max-width: 767px) {\n  .lead.about-text {\n    color: red;\n  }\n}\n`,
    });
  });

  it("is not written under a rule with !important", () => {
    const important = report([".lead", { color: "gray" }]);
    expect(
      edit(
        { color: "red" },
        {
          report: {
            ...important,
            rules: important.rules.map((rule) => ({
              ...rule,
              declarations: [
                { property: "color", value: "gray", important: true },
              ],
            })),
          },
        },
      ),
    ).toMatchObject({ ok: false, reason: "important", by: ".lead" });
  });

  it("has nothing to take away where nothing of its own says it", () => {
    expect(edit({ color: "" })).toMatchObject({
      after: APP.content,
      addClass: null,
    });
  });
});

describe("where its styles come from", () => {
  it("names the file and line, and takes out only its own", () => {
    const css = `${APP.content}.about-text {\n  color: red;\n}\n`;
    const page = {
      ...PAGE,
      content: PAGE.content.replace(
        `<p className="lead">One`,
        `<p className="lead about-text">One`,
      ),
    };
    const at = target({
      files: [ROOT, page, { ...APP, content: css }],
      classes: ["lead", "about-text"],
      report: report(
        [".lead", { color: "gray" }],
        [".about-text", { color: "red" }],
      ),
    });
    const sources = appliedStyleSources(at);
    expect(sources).toMatchObject([
      { selector: ".about-text", own: true, path: APP.path, line: 4 },
      { selector: ".lead", own: false, path: APP.path, line: 1 },
    ]);
    expect(sources[1]!.declarations[0]).toMatchObject({
      overriddenBy: ".about-text",
      removable: false,
    });
    expect(
      removeAppliedDeclaration(at, sources[0]!.rule, "color"),
    ).toMatchObject({
      path: APP.path,
      before: css,
      after: APP.content,
      view: null,
    });
  });
});
