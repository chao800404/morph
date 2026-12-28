import { describe, expect, it } from "vitest";
import { isolateSvgResponse, svgIsolationHeadersFile } from "../theme-svg-isolation";
import {
  applyStaticAssetHeaders,
  composeStaticHeadersFile,
  matchStaticRedirect,
  pagesRoutesToRunWorkerFirst,
  parsePagesRoutesJson,
  parseStaticHeadersFile,
  parseStaticRedirectsFile,
  splitWorkerStaticRedirects,
} from "./pages-routing-config";
import { isPagesRunWorkerFirstList, workerFirst } from "./worker-first";

describe("pages-routing-config", () => {
  it("converts Cocktail.glass and Atlas _routes.json to run_worker_first with negative precedence", () => {
    const cocktail = parsePagesRoutesJson(
      JSON.stringify({
        version: 1,
        include: ["/*"],
        exclude: ["/_astro/*", "/images/*", "/favicon.svg"],
      }),
    );
    expect(cocktail.ok).toBe(true);
    if (!cocktail.ok) return;
    const rwf = pagesRoutesToRunWorkerFirst(cocktail.value);
    expect(isPagesRunWorkerFirstList(rwf)).toBe(true);
    expect(workerFirst(rwf, "/")).toBe(true);
    expect(workerFirst(rwf, "/negroni/")).toBe(true);
    expect(workerFirst(rwf, "/_astro/app.js")).toBe(false);
    expect(workerFirst(rwf, "/favicon.svg")).toBe(false);
    expect(workerFirst(rwf, "/%5fastro/app.js")).toBe(false);

    const atlas = parsePagesRoutesJson(
      JSON.stringify({
        version: 1,
        include: ["/api/plays", "/api/popular", "/api/contributions"],
        exclude: [],
      }),
    );
    expect(atlas.ok).toBe(true);
    if (!atlas.ok) return;
    const atlasRwf = pagesRoutesToRunWorkerFirst(atlas.value);
    expect(workerFirst(atlasRwf, "/api/popular")).toBe(true);
    expect(workerFirst(atlasRwf, "/api/plays")).toBe(true);
    expect(workerFirst(atlasRwf, "/")).toBe(false);
    expect(workerFirst(atlasRwf, "/api/popular/extra")).toBe(false);
  });

  it("refuses malformed _routes.json", () => {
    expect(parsePagesRoutesJson('{"version":2,"include":["/*"]}').ok).toBe(false);
    expect(parsePagesRoutesJson('{"version":1,"include":[]}').ok).toBe(false);
    expect(parsePagesRoutesJson('{"version":1,"include":["/a/../b"]}').ok).toBe(false);
    expect(parsePagesRoutesJson('{"version":1,"include":["/a/*/b"]}').ok).toBe(false);
  });

  it("composes _headers preserving platform SVG/MD/PDF isolation last", () => {
    expect(composeStaticHeadersFile(undefined)).toBe(svgIsolationHeadersFile());
    expect(composeStaticHeadersFile("")).toBe(svgIsolationHeadersFile());

    const authored = `/_astro/*
  Cache-Control: public, max-age=31536000, immutable

/*
  X-Frame-Options: DENY
  Content-Security-Policy: default-src 'self'
`;
    const composed = composeStaticHeadersFile(authored);
    expect(composed.indexOf("X-Frame-Options: DENY")).toBeLessThan(
      composed.indexOf("/*.svg"),
    );
    expect(composed.endsWith(svgIsolationHeadersFile())).toBe(true);

    const parsed = parseStaticHeadersFile(authored);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const svgRes = applyStaticAssetHeaders(
      parsed.value,
      "/favicon.svg",
      new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
      isolateSvgResponse,
    );
    expect(svgRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(svgRes.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svgRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const mdRes = applyStaticAssetHeaders(
      parsed.value,
      "/notes.md",
      new Response("# Hi", { headers: { "Content-Type": "text/markdown" } }),
      isolateSvgResponse,
    );
    expect(mdRes.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(mdRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("refuses forbidden headers and detaching isolation headers", () => {
    expect(parseStaticHeadersFile("/*\n  Set-Cookie: a=b").ok).toBe(false);
    expect(parseStaticHeadersFile("/*\n  Clear-Site-Data: \"cookies\"").ok).toBe(false);
    expect(parseStaticHeadersFile("/*\n  X-Morph-Test: 1").ok).toBe(false);
    expect(parseStaticHeadersFile("/*.svg\n  ! Content-Security-Policy").ok).toBe(false);
    expect(parseStaticHeadersFile("/*\n  ! X-Content-Type-Options").ok).toBe(false);
    expect(parseStaticHeadersFile("/*\n  X-Evil: a\0b").ok).toBe(false);
  });

  it("parses and matches _redirects including 301/302 and /* /404.html 404 fallback", () => {
    const raw = `
# comments
/greenpoint-cocktail/ /greenpoint/ 301
/removed-clip/ /removed-video/ 302
/blog/:slug /articles/:slug 301
/old/* /new/:splat 308
/* /404.html 404
`;
    const parsed = parseStaticRedirectsFile(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(matchStaticRedirect(parsed.value, "/greenpoint-cocktail/")).toEqual({
      status: 301,
      location: "/greenpoint/",
    });
    expect(matchStaticRedirect(parsed.value, "/removed-clip/")).toEqual({
      status: 302,
      location: "/removed-video/",
    });
    expect(matchStaticRedirect(parsed.value, "/blog/negroni")).toEqual({
      status: 301,
      location: "/articles/negroni",
    });
    expect(matchStaticRedirect(parsed.value, "/old/a/b")).toEqual({
      status: 308,
      location: "/new/a/b",
    });
    expect(matchStaticRedirect(parsed.value, "/missing")).toEqual({
      status: 404,
      location: "/404.html",
    });
  });

  it("splits /* /404.html 404 into native not_found_handling and refuses other 404 rules", () => {
    const split = splitWorkerStaticRedirects("/old/ /new/ 301\n/* /404.html 404\n");
    expect(split).toEqual({
      ok: true,
      value: {
        workerRedirects: "/old/ /new/ 301\n",
        notFoundHandling: "404-page",
      },
    });
    expect(splitWorkerStaticRedirects("/api/* /missing.html 404").ok).toBe(false);
    expect(splitWorkerStaticRedirects("/* /other.html 404").ok).toBe(false);
  });

  it("refuses unsafe redirect sources and targets", () => {
    expect(parseStaticRedirectsFile("/_morph/secret /evil 302").ok).toBe(false);
    expect(parseStaticRedirectsFile("/api/store/x /evil 302").ok).toBe(false);
    expect(parseStaticRedirectsFile("/old javascript:alert(1) 302").ok).toBe(false);
    expect(parseStaticRedirectsFile("/old //evil.example/ 302").ok).toBe(false);
    expect(parseStaticRedirectsFile("/old /new 500").ok).toBe(false);
  });
});
