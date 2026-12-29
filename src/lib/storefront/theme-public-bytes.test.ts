// @vitest-environment node
import { describe, expect, it } from "vitest";

import { checkThemePublicBytes } from "./theme-public-bytes";
import { THEME_PUBLIC_LIMITS } from "./theme-public-files";

/**
 * The byte check every write into public/ makes. It does not consult the SVG
 * gate — the path check does, first — so it is exercised here directly.
 */

const text = (value: string) => new TextEncoder().encode(value);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const CLEAN = text(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><path d="M0 0h4v4z"/></svg>',
);

describe("documents in public/ (owner decision 2026-12-17)", () => {
  it("admits a README.md as the text it is", () => {
    const bytes = text("# 守拙\n\n<script>alert(1)</script> stays text.\n");
    expect(checkThemePublicBytes("public/README.md", bytes)).toEqual({ ok: true });
    expect(
      checkThemePublicBytes("public/README.md", new Uint8Array([0xff])),
    ).toMatchObject({ ok: false });
  });

  it("admits a real PDF", () => {
    const pdf = text("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    expect(checkThemePublicBytes("public/docs/catalog.pdf", pdf)).toEqual({
      ok: true,
    });
  });

  it("refuses a .pdf whose bytes are not a PDF, saying so", () => {
    for (const fake of [
      "<!doctype html><script>alert(document.cookie)</script>",
      " %PDF-1.7",
      "%PDF",
      "",
    ]) {
      const verdict = checkThemePublicBytes("public/fake.pdf", text(fake));
      expect(verdict, fake).toMatchObject({ ok: false });
      expect((verdict as { message: string }).message).toContain("%PDF-");
    }
  });
});

describe("checkThemePublicBytes", () => {
  it.each([
    ["robots.txt", "User-agent: *\nDisallow:\n"],
    ["data.json", '{"hello":"世界"}'],
    ["site.webmanifest", '{"name":"My shop"}'],
    [
      "sitemap.xml",
      '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://shop.example/</loc></url></urlset>',
    ],
  ])("accepts %s without rewriting its bytes", (name, value) => {
    const bytes = text(value);
    const before = new Uint8Array(bytes);
    expect(checkThemePublicBytes(`public/${name}`, bytes)).toEqual({
      ok: true,
    });
    expect(bytes).toEqual(before);
  });

  it.each([
    ["data.json", "{"],
    ["site.webmanifest", "[]"],
    ["sitemap.xml", "<urlset>"],
    ["sitemap.xml", '<?xml version="1.0" encoding="UTF-16"?><a/>'],
    ["sitemap.xml", '<!DOCTYPE a [<!ENTITY x "evil">]><a>&x;</a>'],
    ["sitemap.xml", '<?xml-stylesheet href="https://evil.example/x.xsl"?><a/>'],
    [
      "sitemap.xml",
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    ],
    ["sitemap.xml", '<a><html xmlns="http://www.w3.org/1999/xhtml"/></a>'],
    ["sitemap.xml", "<a>".repeat(129) + "</a>".repeat(129)],
  ])("refuses malformed or executable %s", (name, value) => {
    expect(checkThemePublicBytes(`public/${name}`, text(value))).toMatchObject({
      ok: false,
    });
  });

  it("refuses invalid UTF-8, nulls and oversized text before parsing", () => {
    expect(
      checkThemePublicBytes("public/robots.txt", new Uint8Array([0xff])),
    ).toMatchObject({ ok: false });
    expect(
      checkThemePublicBytes("public/robots.txt", text("x\0")),
    ).toMatchObject({ ok: false });
    expect(
      checkThemePublicBytes(
        "public/data.json",
        new Uint8Array(THEME_PUBLIC_LIMITS.maxFileBytes + 1),
      ),
    ).toMatchObject({ ok: false, message: "Files are limited to 25 MB." });
  });
  it("accepts an SVG validateSvg accepts, as it is", () => {
    expect(checkThemePublicBytes("public/a.svg", CLEAN)).toEqual({ ok: true });
  });

  it("refuses an SVG with validateSvg's reason for the author", () => {
    const script = checkThemePublicBytes(
      "public/a.svg",
      text(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>',
      ),
    );
    expect(script).toEqual({
      ok: false,
      message: expect.stringContaining("This element is not allowed"),
    });
    expect(
      checkThemePublicBytes(
        "public/a.svg",
        text(
          '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://x.test/a.png"/></svg>',
        ),
      ),
    ).toEqual({
      ok: false,
      message: expect.stringContaining("Only references within the same file"),
    });
    expect(checkThemePublicBytes("public/a.svg", PNG)).toMatchObject({
      ok: false,
    });
  });

  it("refuses an oversized SVG before parsing it", () => {
    const bytes = new Uint8Array(THEME_PUBLIC_LIMITS.maxSvgBytes + 1).fill(
      0x20,
    );
    bytes.set(CLEAN);
    expect(checkThemePublicBytes("public/a.svg", bytes)).toEqual({
      ok: false,
      message: "SVG files are limited to 2 MB.",
    });
    const atLimit = new Uint8Array(THEME_PUBLIC_LIMITS.maxSvgBytes).fill(0x20);
    atLimit.set(CLEAN);
    expect(checkThemePublicBytes("public/a.svg", atLimit)).toEqual({
      ok: true,
    });
  });

  it("holds every other format to its signature", () => {
    expect(checkThemePublicBytes("public/a.png", PNG)).toEqual({ ok: true });
    expect(checkThemePublicBytes("public/a.png", CLEAN)).toEqual({
      ok: false,
      message: "The file's content is not the format its name says.",
    });
  });
});

it("checks the WebM document type inside the EBML header", () => {
  const header = [0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, ...text("webm")];
  const segment = [0x18, 0x53, 0x80, 0x67, 0xff, 0x16];
  const check = (bytes: number[]) =>
    checkThemePublicBytes("public/content/lesson.webm", new Uint8Array(bytes)).ok;
  expect(check([...header, ...segment])).toBe(true);
  expect(check(header)).toBe(false);
  expect(check([...header.slice(0, 4), 0x81, ...header.slice(5), ...segment])).toBe(false);
  expect(check([...header.slice(0, 8), ...text("html"), ...segment])).toBe(false);
});

describe("nonmatching raster extensions", () => {
  it.each([
    ["png", "jpeg", "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKWAaI//2Q=="],
    ["jpg", "png", "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWNYtfvMqt1nGCAUADziCMUJIqEUAAAAAElFTkSuQmCC"],
    ["jpg", "webp", "UklGRjAAAABXRUJQVlA4ICQAAABwAQCdASoCAAIAAUAmJYwCdAFAAAD+8sp8CStWbpYcm1zEAAA="],
    ["png", "gif", "R0lGODlhAgACAIAAAExpcaq7zCH5BAUAAAAALAAAAAACAAIAAAICjFMAOw=="],
  ])("validates the complete %s path as %s", (suffix, format, encoded) => {
    const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
    for (const prefix of ["src/assets", "public/images"]) {
      const path = prefix + "/banner." + suffix;
      expect(checkThemePublicBytes(path, bytes)).toEqual({ok:true,mimeType:"image/"+format});
      expect(checkThemePublicBytes(path, bytes.slice(0,-1)).ok).toBe(false);
      expect(checkThemePublicBytes(path, new Uint8Array([...bytes,0])).ok).toBe(false);
    }
    expect(checkThemePublicBytes("public/a.svg", bytes).ok).toBe(false);
    expect(Buffer.from(bytes).toString("base64")).toBe(encoded);
  });
});
