import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ThemePreviewDraftDesktop,
  ThemePreviewDraftMobile,
} from "./theme-preview-draft";
import {
  ThemePreviewPlaceholderDesktop,
  ThemePreviewPlaceholderMobile,
} from "./theme-preview-placeholder";

/** Where the page's boxes are; the glyph's own frame has its x elsewhere. */
const boxes = (svg: string) =>
  [
    ...svg.matchAll(
      /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="([\d.]+)"/g,
    ),
  ].map((match) => match.slice(1).join(" "));

describe.each([
  [
    "desktop",
    renderToStaticMarkup(<ThemePreviewDraftDesktop />),
    renderToStaticMarkup(<ThemePreviewPlaceholderDesktop />),
  ],
  [
    "mobile",
    renderToStaticMarkup(<ThemePreviewDraftMobile />),
    renderToStaticMarkup(<ThemePreviewPlaceholderMobile />),
  ],
])("theme preview draft, %s", (_name, html, placeholder) => {
  it("draws the page that stands there once the site is ready", () => {
    const [draft, done] = html.split(
      'class="site-draft-layer site-draft-done"',
    );
    expect(boxes(placeholder).length).toBeGreaterThan(8);
    expect(boxes(draft!)).toEqual(boxes(placeholder));
    expect(boxes(done!)).toEqual(boxes(placeholder));
  });

  it("says what is going on, once", () => {
    expect(html.match(/role="img"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Preparing your site"');
  });
});

it("holds the finished layout still for whoever asks for less movement", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const block = css.slice(css.indexOf(".site-draft {"));
  expect(block).toMatch(
    /prefers-reduced-motion: reduce[\s\S]*\.site-draft-window,\s*\.site-draft-done[\s\S]*animation: none/,
  );
});
