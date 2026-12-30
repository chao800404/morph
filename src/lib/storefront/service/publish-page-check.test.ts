import { describe, expect, it, vi } from "vitest";

import { failingPagesMessage } from "../publish-failing-pages";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import {
  arrivalProofPath,
  checkPublishPages,
  pagesToCheck,
  PUBLISH_CHECKED_PAGES_MAX,
  type PageAnswer,
} from "./publish-page-check";

const manifest = (
  files: string[],
  runtime: Record<string, unknown> = {},
): CanonicalThemeBuildManifest =>
  ({
    runtime: {
      kind: "cloudflare-worker",
      clientAssetsDirectory: "runtime/client",
      ...runtime,
    },
    files: files.map((path) => ({ path, sha256: "a".repeat(64) })),
  }) as unknown as CanonicalThemeBuildManifest;

const routes = (...pages: { path: string; dynamic?: boolean }[]) =>
  JSON.stringify({ status: "ok", pages });

const page = (status: number): PageAnswer => ({ status, html: true });
const wait = vi.fn(async () => {});

/** A version whose pages answer as listed; anything else is a 200. */
const version =
  (answers: Record<string, PageAnswer | PageAnswer[]>) =>
  async (path: string): Promise<PageAnswer> => {
    const answer = answers[path];
    if (Array.isArray(answer)) {
      return (answer.length > 1 ? answer.shift() : answer[0]) ?? null;
    }
    return answer === undefined ? page(200) : answer;
  };

describe("pagesToCheck", () => {
  it("asks for the home page when the build lists no pages", () => {
    expect(pagesToCheck({ manifest: manifest([]) })).toEqual(["/"]);
    expect(
      pagesToCheck({ manifest: manifest([]), routeManifestJson: "{" }),
    ).toEqual(["/"]);
  });

  it("leaves out what a plain visit cannot judge", () => {
    expect(
      pagesToCheck({
        manifest: manifest([], { protectedRoutes: [{ path: "/admin" }] }),
        routeManifestJson: routes(
          { path: "/about" },
          { path: "/" },
          { path: "/posts/[slug]", dynamic: true },
          { path: "/404" },
          { path: "/500" },
          { path: "/admin/users" },
          { path: "/staff" },
        ),
        staffPaths: ["/staff"],
      }),
    ).toEqual(["/", "/about"]);
  });

  it("asks for prerendered pages too when the site's code runs before them", () => {
    const files = [
      "runtime/client/index.html",
      "runtime/client/about.html",
      "runtime/client/blog/index.html",
      "runtime/client/404.html",
      "runtime/client/app.js",
    ];
    expect(
      pagesToCheck({
        manifest: manifest(files, { runWorkerFirst: ["/*"] }),
      }),
    ).toEqual(["/", "/about", "/blog"]);
    expect(pagesToCheck({ manifest: manifest(files) })).toEqual(["/"]);
  });

  it("samples a large site", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ path: `/p${i}` }));
    expect(
      pagesToCheck({
        manifest: manifest([]),
        routeManifestJson: routes(...many),
      }),
    ).toHaveLength(PUBLISH_CHECKED_PAGES_MAX);
  });
});

describe("arrivalProofPath", () => {
  it("names a script or stylesheet the live build does not have", () => {
    const live = manifest(["runtime/client/_astro/same.js"]);
    const next = manifest([
      "runtime/server/index.js",
      "runtime/client/index.html",
      "runtime/client/_astro/same.js",
      "runtime/client/_astro/new.css",
    ]);
    expect(arrivalProofPath(next, live)).toBe("/_astro/new.css");
    expect(arrivalProofPath(next, next)).toBeNull();
    expect(arrivalProofPath(live, null)).toBe("/_astro/same.js");
  });
});

describe("checkPublishPages", () => {
  it("names the pages only the new version breaks", async () => {
    const result = await checkPublishPages({
      paths: ["/", "/about", "/feed"],
      proofPath: null,
      ports: {
        candidate: version({ "/about": page(500), "/feed": page(502) }),
        // The feed needs a service that is down in both versions.
        live: version({ "/feed": page(500) }),
        wait,
      },
    });
    expect(result).toEqual({
      checked: true,
      failing: [{ path: "/about", status: 500 }],
    });
  });

  it("counts every failing page of a site that is not live yet", async () => {
    const result = await checkPublishPages({
      paths: ["/", "/about"],
      proofPath: null,
      ports: {
        candidate: version({ "/": page(500), "/about": page(500) }),
        wait,
      },
    });
    expect(result.failing.map(({ path }) => path)).toEqual(["/", "/about"]);
  });

  it("does not stop a publish for one passing error, a 404 or no answer", async () => {
    const result = await checkPublishPages({
      paths: ["/", "/gone", "/slow"],
      proofPath: null,
      ports: {
        candidate: version({
          "/": [page(503), page(200)],
          "/gone": page(404),
          "/slow": null,
        }),
        wait,
      },
    });
    expect(result).toEqual({ checked: true, failing: [] });
  });

  it("waits until the new version is the one answering", async () => {
    const asked: string[] = [];
    const proof = { status: 200, html: false };
    const answers = [page(404), page(200), proof, proof, proof];
    const result = await checkPublishPages({
      paths: ["/"],
      proofPath: "/new.js",
      ports: {
        candidate: async (path) => {
          asked.push(path);
          return path === "/new.js" ? answers.shift()! : page(500);
        },
        wait,
      },
    });
    expect(asked).toEqual([...Array(5).fill("/new.js"), "/", "/"]);
    expect(result.failing).toHaveLength(1);
  });

  it("is not taken in by one answer while both versions still answer", async () => {
    const proof: PageAnswer = { status: 200, html: false };
    const missing = page(404);
    const candidate = vi.fn(
      version({
        "/new": [proof, missing, proof, proof, missing, proof, proof, proof],
        "/": page(500),
      }),
    );
    const result = await checkPublishPages({
      paths: ["/"],
      proofPath: "/new",
      ports: { candidate, live: version({}), wait },
    });
    expect(result.failing).toEqual([{ path: "/", status: 500 }]);
    expect(candidate.mock.calls.filter(([path]) => path === "/new")).toHaveLength(8);
  });

  it("concludes nothing when the new version never arrives", async () => {
    // What answers then is the live version, whatever it says.
    const result = await checkPublishPages({
      paths: ["/"],
      proofPath: "/new.js",
      ports: { candidate: async () => page(500), wait },
    });
    expect(result).toEqual({ checked: false, failing: [] });
  });
});

it("names each page and its status", () => {
  expect(failingPagesMessage([{ path: "/", status: 500 }])).toContain("/ (500)");
});
