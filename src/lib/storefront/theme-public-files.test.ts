// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  checkThemeBinaryPath,
  checkThemePublicFiles,
  checkThemePublicPath,
  describeThemePublicProblem,
  THEME_PUBLIC_ACCEPT,
  themePublicBytesMatch,
  themePublicUrlPath,
  THEME_PUBLIC_LIMITS,
  type ThemePublicSetProblem,
} from "./theme-public-files";
import {
  saveThemeFileInputSchema,
  saveThemeFilesBatchInputSchema,
} from "@/lib/validations/storefront-theme-file";

/**
 * The contract with the SVG gate closed. Production has it open
 * (`theme-public-svg-gate.test.ts` says so); this file keeps the closed
 * behaviour tested, since closing it again is how SVG would be withdrawn.
 * `theme-public-files.svg-gate-open.test.ts` covers the open gate.
 */
vi.mock("./theme-public-svg-gate", () => ({
  themePublicSvgGate: () => "closed",
}));

const ROUTES = ["/", "/about", "/products", "/products/$slug", "/$lang"];
const reason = (path: string) => {
  const check = checkThemePublicPath(path, ROUTES);
  return check.ok ? null : check.reason;
};

describe("checkThemePublicPath", () => {
  it("serves an image under public/ at the path below it", () => {
    expect(checkThemePublicPath("public/images/hero.png", ROUTES)).toEqual({
      ok: true,
      urlPath: "/images/hero.png",
      mimeType: "image/png",
    });
    expect(themePublicUrlPath("public/favicon.ico")).toBe("/favicon.ico");
    expect(themePublicUrlPath("src/public/x.png")).toBeNull();
  });

  it("names each supported format's type, whatever the extension's case", () => {
    expect(checkThemePublicPath("public/a.JPG")).toMatchObject({
      mimeType: "image/jpeg",
    });
    expect(checkThemePublicPath("public/fonts/body.woff2")).toMatchObject({
      mimeType: "font/woff2",
    });
    expect(checkThemePublicPath("public/a.avif")).toMatchObject({
      mimeType: "image/avif",
    });
  });

  it("serves audio under public/ with its own type", () => {
    const types: Record<string, string> = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      ogg: "audio/ogg",
      m4a: "audio/mp4",
      aac: "audio/aac",
    };
    for (const [extension, mimeType] of Object.entries(types)) {
      expect(
        checkThemePublicPath(`public/audios/sfx/click.${extension}`, ROUTES),
      ).toEqual({
        ok: true,
        urlPath: `/audios/sfx/click.${extension}`,
        mimeType,
      });
    }
    expect(THEME_PUBLIC_ACCEPT).toContain(".mp3");
  });

  it("refuses gated SVG and unsupported executable formats", () => {
    expect(reason("public/logo.svg")).toBe("svg-not-allowed");
    // Answered by the platform before any client asset, so never servable.
    expect(reason("public/api/store/products/a.png")).toBe("reserved-prefix");
    expect(reason("public/API/store/a.png")).toBe("reserved-prefix");
    expect(reason("public/_storefront-media/a.png")).toBe("reserved-prefix");
    expect(reason("public/api/a.png")).toBeNull();
    expect(reason("public/logo.SVGZ")).toBe("svg-not-allowed");
    // The picker follows the same gate.
    expect(THEME_PUBLIC_ACCEPT.split(",")).not.toContain(".svg");
    // Data text is now admitted; its bytes are validated by the server.
    expect(reason("public/robots.txt")).toBeNull();
    expect(reason("public/page.html")).toBe("unsupported-format");
    expect(reason("public/noextension")).toBe("unsupported-format");
  });

  it("admits data text formats with server-owned MIME types and unchanged collisions", () => {
    for (const [path, mimeType] of [
      ["public/robots.txt", "text/plain; charset=utf-8"],
      ["public/sitemap.XML", "application/xml; charset=utf-8"],
      ["public/config.json", "application/json; charset=utf-8"],
      ["public/site.webmanifest", "application/manifest+json; charset=utf-8"],
    ]) {
      expect(checkThemePublicPath(path!)).toMatchObject({ ok: true, mimeType });
    }
    expect(checkThemePublicPath("public/robots.txt", ["/robots.txt"])).toEqual({
      ok: false,
      reason: "route-collision",
    });
    expect(THEME_PUBLIC_ACCEPT.split(",")).toEqual(
      expect.arrayContaining([".txt", ".xml", ".json", ".webmanifest"]),
    );
  });

  // Owner decision 2026-12-17: documents a site links to. Markdown is served
  // as plain text, never rendered; a PDF as itself. Both under the quota.
  it("admits Markdown as plain text and PDF as itself", () => {
    for (const [path, mimeType] of [
      ["public/README.md", "text/plain; charset=utf-8"],
      ["public/docs/guide.MD", "text/plain; charset=utf-8"],
      ["public/docs/catalog.pdf", "application/pdf"],
      ["public/Catalog.PDF", "application/pdf"],
    ]) {
      expect(checkThemePublicPath(path!), path).toMatchObject({
        ok: true,
        mimeType,
      });
    }
    expect(THEME_PUBLIC_ACCEPT.split(",")).toEqual(
      expect.arrayContaining([".md", ".pdf"]),
    );
    // Not under src/: there a Markdown file is the Theme's source text.
    expect(checkThemeBinaryPath("src/catalog.pdf")).toMatchObject({ ok: false });
    expect(
      checkThemePublicFiles([
        { path: "public/a.pdf", size: THEME_PUBLIC_LIMITS.maxTotalBytes / 2 },
        { path: "public/b.md", size: THEME_PUBLIC_LIMITS.maxTotalBytes / 2 + 1 },
      ]),
    ).toMatchObject({
      ok: false,
      problems: expect.arrayContaining([
        expect.objectContaining({ reason: "total-too-large" }),
      ]),
    });
    expect(describeThemePublicProblem("unsupported-format")).toMatch(/PDF/);
    expect(describeThemePublicProblem("unsupported-format")).toMatch(/\bMD\b/);
  });

  it("refuses files the host treats as instructions, not content", () => {
    for (const path of [
      "public/_headers",
      "public/_redirects",
      "public/_routes.json",
      "public/_worker.js",
      "public/index.html",
      "public/Index.HTML",
      "public/docs/404.html",
    ]) {
      expect(reason(path), path).toBe("platform-file");
    }
  });

  it("refuses URLs the platform answers itself, in any case", () => {
    expect(reason("public/_morph/content.png")).toBe("reserved-prefix");
    expect(reason("public/__morph/api/v1/x")).toBe("reserved-prefix");
    expect(reason("public/__morph/api/v1/x.png")).toBe("reserved-prefix");
    expect(reason("public/__Morph/api/v1/x.png")).toBe("reserved-prefix");
    expect(reason("public/assets/logo.png")).toBe("reserved-prefix");
    expect(reason("public/Assets/logo.png")).toBe("reserved-prefix");
    expect(reason("public/_serverFn/x.png")).toBe("reserved-prefix");
    expect(reason("public/cdn-cgi/x.png")).toBe("reserved-prefix");
    // A folder merely starting with the same letters is its own URL.
    expect(reason("public/assets-2/logo.png")).toBeNull();
  });

  it("refuses a file that would take a static route's URL", () => {
    expect(checkThemePublicPath("public/about", ["/about"])).toEqual({
      ok: false,
      reason: "route-collision",
    });
    expect(
      checkThemePublicPath("public/Sitemap.png", ["/sitemap.png"]),
    ).toEqual({ ok: false, reason: "route-collision" });
    // One URL a dynamic route could also answer is Vite's behaviour.
    expect(reason("public/favicon.ico")).toBeNull();
    expect(reason("public/products/shirt.png")).toBeNull();
  });

  it("admits only bounded public discovery documents under .well-known", () => {
    for (const path of [
      "security.txt",
      "gpc.json",
      "assetlinks.json",
      "ai-plugin.json",
      "glama.json",
      "mcp.json",
      "mcp/server-card.json",
      "agent-skills/index.json",
      "agent-skills/sample-1/SKILL.md",
    ]) {
      expect(checkThemePublicPath("public/.well-known/" + path).ok).toBe(true);
    }
    for (const path of [
      "agent-skills/.hidden/SKILL.md",
      "agent-skills/app/run.js",
      "agent-skills/app/SKILL.md/extra",
      "agent-skills/app/.env",
      "secrets.json",
      "config.json",
      "mcp/evil.js",
      "private.key",
    ]) {
      expect(reason("public/.well-known/" + path)).toBe("hidden-file");
    }
    expect(reason("public/sub/.well-known/security.txt")).toBe("hidden-file");
    expect(reason("public/sub/.well-known/glama.json")).toBe("hidden-file");
    expect(
      checkThemePublicPath("public/.well-known/security.txt", [
        "/.well-known/security.txt",
      ]),
    ).toEqual({ ok: false, reason: "route-collision" });
  });

  it("refuses hidden files and unsafe paths", () => {
    expect(reason("public/.well-known/x.png")).toBe("hidden-file");
    expect(reason("public/images/.x.png")).toBe("hidden-file");
    expect(reason("public/../src/x.png")).toBe("unsafe-path");
    expect(reason("public/a%2Fb.png")).toBe("unsafe-path");
    expect(reason("public/a b.png")).toBe("unsafe-path");
    expect(reason("public/")).toBe("not-public");
    expect(reason("images/x.png")).toBe("not-public");
  });
});

describe("themePublicBytesMatch", () => {
  const bytes = (...values: number[]) => new Uint8Array(values);
  const text = (value: string) => new TextEncoder().encode(value);
  const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);

  it("accepts bytes that are the format the path names", () => {
    expect(themePublicBytesMatch("public/a.png", PNG)).toBe(true);
    expect(
      themePublicBytesMatch("public/a.jpg", bytes(0xff, 0xd8, 0xff, 0xe0)),
    ).toBe(true);
    expect(themePublicBytesMatch("public/a.gif", text("GIF89a..."))).toBe(true);
    expect(
      themePublicBytesMatch("public/a.webp", text("RIFF\0\0\0\0WEBPVP8 ")),
    ).toBe(true);
    expect(
      themePublicBytesMatch("public/a.avif", text("\0\0\0\x1cftypavif")),
    ).toBe(true);
    expect(checkThemePublicPath("public/body.ttf")).toMatchObject({
      mimeType: "font/ttf",
    });
    expect(themePublicBytesMatch("public/body.ttf", text("not a font"))).toBe(
      false,
    );
    expect(themePublicBytesMatch("public/a.woff2", text("wOF2...."))).toBe(
      true,
    );
  });

  it("accepts a favicon.ico that is a PNG, which tools write and browsers show", () => {
    // Favicon generators and editors save a PNG under the .ico name; every
    // browser decodes an icon by its bytes. A PNG is a format public/
    // already holds, so the file is as inert under this name as under .png.
    expect(themePublicBytesMatch("public/favicon.ico", PNG)).toBe(true);
    expect(
      themePublicBytesMatch("public/favicon.ico", bytes(0, 0, 1, 0, 1, 0)),
    ).toBe(true);
    expect(
      themePublicBytesMatch("public/favicon.ico", text("<svg onload=x>")),
    ).toBe(false);
    expect(
      themePublicBytesMatch("public/favicon.ico", bytes(0xff, 0xd8, 0xff)),
    ).toBe(false);
  });

  it("accepts the web asset formats a 3D or WebAssembly page loads, by signature where the format has one", () => {
    expect(
      themePublicBytesMatch("public/m/a.glb", text("glTF\x02\0\0\0")),
    ).toBe(true);
    expect(themePublicBytesMatch("public/m/a.glb", PNG)).toBe(false);
    expect(
      themePublicBytesMatch(
        "public/d/a.wasm",
        bytes(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0),
      ),
    ).toBe(true);
    expect(themePublicBytesMatch("public/d/a.wasm", text("<html>"))).toBe(
      false,
    );
    expect(
      themePublicBytesMatch(
        "public/t/a.ktx2",
        bytes(
          0xab,
          0x4b,
          0x54,
          0x58,
          0x20,
          0x32,
          0x30,
          0xbb,
          0x0d,
          0x0a,
          0x1a,
          0x0a,
        ),
      ),
    ).toBe(true);
    expect(themePublicBytesMatch("public/t/a.ktx2", PNG)).toBe(false);
    expect(themePublicBytesMatch("public/t/a.hdr", text("#?RADIANCE\n"))).toBe(
      true,
    );
    expect(themePublicBytesMatch("public/t/a.hdr", PNG)).toBe(false);
    expect(
      themePublicBytesMatch("public/t/a.basis", bytes(0x73, 0x42, 0x13, 0x00)),
    ).toBe(true);
    expect(themePublicBytesMatch("public/t/a.basis", PNG)).toBe(false);
    expect(
      themePublicBytesMatch(
        "public/m/a.gltf",
        text(' {"asset":{"version":"2.0"}}'),
      ),
    ).toBe(true);
    expect(
      themePublicBytesMatch("public/m/a.gltf", text("<svg onload=x>")),
    ).toBe(false);
    // Script text: no signature, so text it must be.
    expect(themePublicBytesMatch("public/d/a.js", text("var a = 1;"))).toBe(
      true,
    );
    expect(themePublicBytesMatch("public/d/a.mjs", text("export {};"))).toBe(
      true,
    );
    expect(
      themePublicBytesMatch("public/d/a.js", bytes(0x4d, 0x5a, 0x00, 0x00)),
    ).toBe(false);
    // An opaque buffer a .gltf names has no signature at all.
    expect(themePublicBytesMatch("public/m/a.bin", bytes(1, 2, 3))).toBe(true);
    for (const [path, mimeType] of [
      ["public/m/a.glb", "model/gltf-binary"],
      ["public/m/a.gltf", "model/gltf+json"],
      ["public/d/a.wasm", "application/wasm"],
      ["public/d/a.js", "text/javascript; charset=utf-8"],
      ["public/d/a.mjs", "text/javascript; charset=utf-8"],
      ["public/m/a.bin", "application/octet-stream"],
    ]) {
      expect(checkThemePublicPath(path!)).toMatchObject({ ok: true, mimeType });
    }
    // Still not a place for pages or for the host's own instruction files.
    expect(checkThemePublicPath("public/page.html")).toMatchObject({
      ok: false,
    });
    expect(checkThemePublicPath("public/_worker.js")).toMatchObject({
      ok: false,
      reason: "platform-file",
    });
    // A script at the root could be registered as the whole store's service worker.
    expect(checkThemePublicPath("public/sw.js")).toEqual({
      ok: false,
      reason: "root-script",
    });
    expect(checkThemePublicPath("public/sw.MJS")).toEqual({
      ok: false,
      reason: "root-script",
    });
    // src/ keeps its own, narrower list.
    expect(checkThemeBinaryPath("src/a.glb")).toMatchObject({ ok: false });
  });

  it("accepts audio bytes that are the format the path names", () => {
    // ID3v2 tag, or a bare MPEG frame sync (0xFF then top three bits set).
    expect(themePublicBytesMatch("public/a.mp3", text("ID3\x04\0\0\0"))).toBe(
      true,
    );
    expect(themePublicBytesMatch("public/a.mp3", bytes(0xff, 0xfb, 0x90))).toBe(
      true,
    );
    expect(themePublicBytesMatch("public/a.mp3", bytes(0xff, 0xe3, 0x18))).toBe(
      true,
    );
    expect(
      themePublicBytesMatch("public/a.wav", text("RIFF\0\0\0\0WAVEfmt ")),
    ).toBe(true);
    expect(themePublicBytesMatch("public/a.ogg", text("OggS\0\x02"))).toBe(
      true,
    );
    expect(
      themePublicBytesMatch("public/a.m4a", text("\0\0\0\x20ftypM4A \0")),
    ).toBe(true);
    expect(themePublicBytesMatch("public/a.aac", bytes(0xff, 0xf1, 0x50))).toBe(
      true,
    );
  });

  it("refuses non-audio bytes under an audio name", () => {
    expect(themePublicBytesMatch("public/a.mp3", PNG)).toBe(false);
    expect(themePublicBytesMatch("public/a.mp3", text("<html></html>"))).toBe(
      false,
    );
    expect(themePublicBytesMatch("public/a.mp3", bytes(0xff, 0x1f, 0))).toBe(
      false,
    );
    expect(themePublicBytesMatch("public/a.mp3", new Uint8Array())).toBe(false);
    // A WAV needs the WAVE form type, not just any RIFF (a WebP is RIFF too).
    expect(
      themePublicBytesMatch("public/a.wav", text("RIFF\0\0\0\0WEBPVP8 ")),
    ).toBe(false);
    expect(themePublicBytesMatch("public/a.ogg", text("ID3\x04"))).toBe(false);
    expect(
      themePublicBytesMatch("public/a.m4a", text("\0\0\0\x1cftypavif")),
    ).toBe(false);
    expect(themePublicBytesMatch("public/a.aac", bytes(0xff, 0xfb, 0x90))).toBe(
      false,
    );
  });

  it("refuses bytes that are something else under an image's name", () => {
    expect(themePublicBytesMatch("public/a.jpg", PNG)).toBe(false);
    expect(themePublicBytesMatch("public/a.png", text("<svg onload=x>"))).toBe(
      false,
    );
    expect(themePublicBytesMatch("public/a.png", new Uint8Array())).toBe(false);
    expect(themePublicBytesMatch("public/a.svg", text("<svg/>"))).toBe(false);
  });
});

describe("checkThemePublicFiles", () => {
  const MB = 1024 * 1024;

  it("accepts a set within every limit", () => {
    expect(
      checkThemePublicFiles([
        { path: "public/a.png", size: MB },
        { path: "public/b.png", size: 2 * MB },
      ]),
    ).toEqual({ ok: true, totalBytes: 3 * MB });
  });

  it("names every file and every limit it breaks", () => {
    const result = checkThemePublicFiles(
      [
        { path: "public/big.png", size: THEME_PUBLIC_LIMITS.maxFileBytes + 1 },
        { path: "public/Logo.png", size: 10 },
        { path: "public/logo.png", size: 10 },
        { path: "public/logo.svg", size: 10 },
      ],
      [],
    );
    expect(result).toEqual({
      ok: false,
      problems: [
        { path: "public/big.png", reason: "file-too-large" },
        { path: "public/logo.png", reason: "case-collision" },
        { path: "public/logo.svg", reason: "svg-not-allowed" },
      ],
    });
  });

  // The total is the owner's decision of 2026-12-17: 1 GiB of binary files
  // (a site of 3D models held 320 MB). The file count and one file's size
  // still follow the build output's.
  it("holds 5000 files, 1 GiB in all, 25 MiB a file", () => {
    expect(THEME_PUBLIC_LIMITS).toMatchObject({
      maxFiles: 5000,
      maxTotalBytes: 1024 * MB,
      maxFileBytes: 25 * MB,
    });
  });

  it("counts the files and the total of the whole directory", () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        path: `public/i${i}.png`,
        size: 1,
      }));
    // The owner's Astro site (364 public files) and a full directory fit.
    expect(checkThemePublicFiles(files(364)).ok).toBe(true);
    expect(checkThemePublicFiles(files(THEME_PUBLIC_LIMITS.maxFiles)).ok).toBe(
      true,
    );
    expect(
      checkThemePublicFiles(files(THEME_PUBLIC_LIMITS.maxFiles + 1)),
    ).toMatchObject({
      ok: false,
      problems: [{ path: "public/", reason: "too-many-files" }],
    });
    const heavy = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        path: `public/h${i}.png`,
        size: 25 * MB,
      }));
    // 1 GiB in all: 40 files of 25 MiB fit, 41 do not.
    expect(checkThemePublicFiles(heavy(40)).ok).toBe(true);
    expect(checkThemePublicFiles(heavy(41))).toMatchObject({
      ok: false,
      problems: [{ path: "public/", reason: "total-too-large" }],
    });
  });

  it("refuses a file one byte over 25 MiB and takes one at the limit", () => {
    expect(
      checkThemePublicFiles([{ path: "public/at.png", size: 25 * MB }]).ok,
    ).toBe(true);
    expect(
      checkThemePublicFiles([{ path: "public/over.png", size: 25 * MB + 1 }]),
    ).toMatchObject({
      ok: false,
      problems: [{ path: "public/over.png", reason: "file-too-large" }],
    });
  });

  it("has a sentence for every problem", () => {
    const reasons: ThemePublicSetProblem["reason"][] = [
      "not-public",
      "unsafe-path",
      "hidden-file",
      "platform-file",
      "reserved-prefix",
      "route-collision",
      "svg-not-allowed",
      "unsupported-format",
      "file-too-large",
      "svg-too-large",
      "case-collision",
      "too-many-files",
      "total-too-large",
    ];
    for (const item of reasons) {
      expect(describeThemePublicProblem(item).length).toBeGreaterThan(10);
    }
  });
});

describe("writing source as text", () => {
  const base = {
    storefrontId: "s",
    themeId: "t",
    content: "x",
    expectMissing: true,
    expectedSourceGeneration: 1,
  };

  it("refuses public/, which holds uploaded files", () => {
    expect(
      saveThemeFileInputSchema.safeParse({ ...base, path: "public/robots.txt" })
        .success,
    ).toBe(false);
    expect(
      saveThemeFilesBatchInputSchema.safeParse({
        storefrontId: "s",
        themeId: "t",
        expectedSourceGeneration: 1,
        files: [{ path: "public/a.png", content: "x", expectMissing: true }],
      }).success,
    ).toBe(false);
  });

  it("still writes source anywhere else, and still removes from public/", () => {
    expect(
      saveThemeFileInputSchema.safeParse({ ...base, path: "src/public/x.ts" })
        .success,
    ).toBe(true);
    expect(
      saveThemeFilesBatchInputSchema.safeParse({
        storefrontId: "s",
        themeId: "t",
        expectedSourceGeneration: 1,
        files: [],
        deletions: [
          {
            path: "public/robots.txt",
            expectedFileId: "00000000-0000-4000-8000-000000000001",
            expectedVersion: 1,
          },
        ],
      }).success,
    ).toBe(true);
  });
});
