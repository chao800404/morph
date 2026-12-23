import { describe, expect, it } from "vitest";
import { starterThemeWorkspaceFiles } from "../starter-theme-files";
import type {
  StorefrontThemeBuildInput,
  ThemeBuildContentSnapshot,
} from "../dto/storefront-theme-build.dto";
import type { CanonicalThemeBuildManifest } from "./theme-build-artifact-store.types";
import {
  readRegisteredStaticPages,
  registerThemeStaticPages,
} from "./theme-static-pages";

const SHA_HOME = "a".repeat(64);
const SHA_ACCOUNT = "b".repeat(64);

function starterFiles() {
  return starterThemeWorkspaceFiles().map((file) => ({
    path: file.path,
    content: file.content,
    mimeType: file.mimeType,
  }));
}

function snapshot(
  documents: Array<{
    templateType: string;
    renderPolicy?: unknown;
    routePath?: string;
  }>,
): ThemeBuildContentSnapshot {
  return {
    publicationId: "pub",
    storefrontId: "sf",
    themeId: "th",
    documents: documents.map((doc, index) => ({
      item: {
        id: `item-${index}`,
        publicationId: "pub",
        itemType: "template",
        contentId: `tpl-${index}`,
        revisionId: `rev-${index}`,
        metadata: {
          templateType: doc.templateType,
          ...(doc.routePath ? { routePath: doc.routePath } : {}),
        },
      },
      document: {
        version: 1,
        sections: [],
        ...(doc.renderPolicy ? { renderPolicy: doc.renderPolicy } : {}),
      },
    })) as ThemeBuildContentSnapshot["documents"],
  };
}

function buildInput(
  overrides: Partial<StorefrontThemeBuildInput> = {},
): StorefrontThemeBuildInput {
  return {
    buildId: "bld",
    storefrontId: "sf",
    themeId: "th",
    sourceRevisionId: "rev",
    revisionNumber: 1,
    files: starterFiles() as StorefrontThemeBuildInput["files"],
    entry: "src/routes/index.tsx",
    inputHash: "h".repeat(64),
    compilerId: "tailwind-v4-build",
    compilerVersion: "1",
    framework: "tanstack-start",
    ...overrides,
  };
}

const uploaded = [
  { path: "runtime/client/index.html", sha256: SHA_HOME },
  { path: "runtime/client/account/index.html", sha256: SHA_ACCOUNT },
  { path: "runtime/client/assets/app.js", sha256: "c".repeat(64) },
];

describe("registerThemeStaticPages", () => {
  it("registers the eligible page the sealed content asks to be static, with its HTML's hash", () => {
    expect(
      registerThemeStaticPages({
        buildInput: buildInput({
          contentSnapshot: snapshot([
            { templateType: "index", renderPolicy: { mode: "ssg" } },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded,
      }),
    ).toEqual([
      { path: "/", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
    ]);
  });

  it("registers nothing for a source-only build or an SSR page", () => {
    const files = uploaded;
    expect(
      registerThemeStaticPages({
        buildInput: buildInput(),
        clientAssetsDirectory: "runtime/client",
        files,
      }),
    ).toEqual([]);
    expect(
      registerThemeStaticPages({
        buildInput: buildInput({
          contentSnapshot: snapshot([
            { templateType: "index", renderPolicy: { mode: "ssr" } },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files,
      }),
    ).toEqual([]);
  });

  it("refuses a client's SSG claim on a route the server allow list does not hold", () => {
    expect(() =>
      registerThemeStaticPages({
        buildInput: buildInput({
          contentSnapshot: snapshot([
            {
              templateType: "account",
              routePath: "/account",
              renderPolicy: { mode: "ssg" },
            },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded,
      }),
    ).toThrow(/SSG_PAGE_NOT_ELIGIBLE: \/account/);
  });

  it("refuses an SSG claim on the home once its source is not the Starter's", () => {
    const files = starterFiles().map((file) =>
      file.path === "src/components/Header.tsx"
        ? { ...file, content: `${file.content}\n// edited\n` }
        : file,
    );
    expect(() =>
      registerThemeStaticPages({
        buildInput: buildInput({
          files: files as StorefrontThemeBuildInput["files"],
          contentSnapshot: snapshot([
            { templateType: "index", renderPolicy: { mode: "ssg" } },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded,
      }),
    ).toThrow(/SSG_PAGE_NOT_ELIGIBLE: \/:/);
  });

  it("refuses a registered page whose HTML the build did not upload", () => {
    expect(() =>
      registerThemeStaticPages({
        buildInput: buildInput({
          contentSnapshot: snapshot([
            { templateType: "index", renderPolicy: { mode: "ssg" } },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded.filter((file) => file.path !== "runtime/client/index.html"),
      }),
    ).toThrow("INCOMPLETE_SSG_ARTIFACT");
  });
});

function manifest(
  runtime: Record<string, unknown>,
  files = uploaded,
): CanonicalThemeBuildManifest {
  return {
    files: files.map((file) => ({
      ...file,
      contentType: "text/html",
      sizeBytes: 1,
    })),
    runtime,
  } as unknown as CanonicalThemeBuildManifest;
}

describe("readRegisteredStaticPages", () => {
  const runtime = {
    kind: "cloudflare-worker",
    workerEntry: "runtime/server/index.js",
    clientAssetsDirectory: "runtime/client",
  };

  it("reads no pages from a manifest that registers none", () => {
    expect(readRegisteredStaticPages(manifest(runtime))).toEqual({
      ok: true,
      pages: [],
    });
  });

  it("reads the frozen list", () => {
    const pages = [
      { path: "/", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
    ];
    expect(
      readRegisteredStaticPages(manifest({ ...runtime, staticPages: pages })),
    ).toEqual({ ok: true, pages });
  });

  it.each([
    ["not a list", { staticPages: "/" }],
    [
      "a file outside the manifest",
      {
        staticPages: [
          {
            path: "/about",
            artifactPath: "runtime/client/about/index.html",
            sha256: SHA_HOME,
          },
        ],
      },
    ],
    [
      "a hash that is not the file's",
      {
        staticPages: [
          {
            path: "/",
            artifactPath: "runtime/client/index.html",
            sha256: SHA_ACCOUNT,
          },
        ],
      },
    ],
    [
      "a path that escapes the client directory",
      {
        staticPages: [
          {
            path: "/",
            artifactPath: "runtime/server/index.html",
            sha256: SHA_HOME,
          },
        ],
      },
    ],
    [
      "the same page twice",
      {
        staticPages: [
          { path: "/", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
          { path: "/", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
        ],
      },
    ],
    // The files below exist with matching hashes: only the shape rule
    // that ties a page's path to its HTML refuses them.
    [
      "a page path that names another page's HTML",
      {
        staticPages: [
          { path: "/about", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
        ],
      },
    ],
    [
      "one HTML file registered for two pages",
      {
        staticPages: [
          { path: "/", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
          { path: "/home", artifactPath: "runtime/client/index.html", sha256: SHA_HOME },
        ],
      },
    ],
    [
      "an HTML file that only ends in index.html",
      {
        staticPages: [
          {
            path: "/foo",
            artifactPath: "runtime/client/fooindex.html",
            sha256: SHA_ACCOUNT,
          },
        ],
      },
    ],
  ])("refuses a registration with %s, never reading it as no pages", (_, extra) => {
    expect(
      readRegisteredStaticPages(
        manifest({ ...runtime, ...extra }, [
          ...uploaded,
          { path: "runtime/client/fooindex.html", sha256: SHA_ACCOUNT },
        ]),
      ).ok,
    ).toBe(false);
  });
});

describe("frameworks outside the allow list", () => {
  it("registers nothing and refuses nothing for an Astro build that claims SSG, as before", () => {
    expect(
      registerThemeStaticPages({
        buildInput: buildInput({
          framework: "astro",
          contentSnapshot: snapshot([
            { templateType: "index", renderPolicy: { mode: "ssg" } },
            {
              templateType: "page",
              routePath: "/about",
              renderPolicy: { mode: "ssg" },
            },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded,
      }),
    ).toEqual([]);
  });

  it("registers nothing and refuses nothing for a Start build with its own build config", () => {
    expect(
      registerThemeStaticPages({
        buildInput: buildInput({
          buildMode: "native",
          contentSnapshot: snapshot([
            {
              templateType: "account",
              routePath: "/account",
              renderPolicy: { mode: "ssg" },
            },
          ]),
        }),
        clientAssetsDirectory: "runtime/client",
        files: uploaded,
      }),
    ).toEqual([]);
  });
});

describe("native Astro static registration", () => {
  const routes = ["index.astro", "關於/index.astro"];
  const html = [
    uploaded[0]!,
    { path: "runtime/client/關於/index.html", sha256: SHA_ACCOUNT },
  ];
  function register(
    names = routes,
    files = html,
    overrides: Partial<StorefrontThemeBuildInput> = {},
  ) {
    return registerThemeStaticPages({
      buildInput: buildInput({
        framework: "astro",
        compilerId: "astro-native",
        files: names.map((name) => ({
          path: "src/pages/" + name,
          content: "<main/>",
        })),
        contentSnapshot: snapshot([]),
        ...overrides,
      }),
      nativeAstroStatic: true,
      clientAssetsDirectory: "runtime/client",
      files,
    });
  }

  it("maps encoded route keys to decoded public HTML and retains Core hashes", () => {
    expect(register()).toEqual([
      { path: "/", artifactPath: html[0]!.path, sha256: SHA_HOME },
      { path: "/關於", artifactPath: html[1]!.path, sha256: SHA_ACCOUNT },
    ]);
  });

  it.each([
    "關於.astro",
    "[...rest].astro",
    "[page]-x.astro",
    "pre-[page].astro",
    "[page].ts",
    "404.astro",
    "500.astro",
    "account.mjs",
    "test.markdown",
    "%2f.astro",
    "a#b.astro",
    "a?b.astro",
    "index/index.astro",
    "INDEX.astro",
    "../outside.astro",
  ])("rejects a conflicting or unsupported source %s", (name) => {
    expect(() => register([...routes, name])).toThrow(/ASTRO_STATIC/);
  });

  it.each([
    "extra.html",
    "about.HTM",
    "wrangler.json",
    ".env",
    "_headers",
    "../server/entry.mjs",
    "關於",
    "關於/index.html",
    "bad.map",
  ])("rejects unexpected or duplicate output %s", (path) => {
    expect(() =>
      register(routes, [
        ...html,
        { path: "runtime/client/" + path, sha256: SHA_ACCOUNT },
      ]),
    ).toThrow(/ASTRO_STATIC/);
  });

  describe("with a named-param page that is not a collection route", () => {
    const sources = [...routes, "posts/[id].astro"];
    const post = (name: string) => ({
      path: `runtime/client/posts/${name}/index.html`,
      sha256: SHA_ACCOUNT,
    });

    it("registers the pages the stored files hold under its template, each with its hash", () => {
      expect(register(sources, [...html, post("hello"), post("清水模")])).toEqual([
        { path: "/", artifactPath: html[0]!.path, sha256: SHA_HOME },
        {
          path: "/posts/hello",
          artifactPath: "runtime/client/posts/hello/index.html",
          sha256: SHA_ACCOUNT,
        },
        {
          path: "/posts/清水模",
          artifactPath: "runtime/client/posts/清水模/index.html",
          sha256: SHA_ACCOUNT,
        },
        { path: "/關於", artifactPath: html[1]!.path, sha256: SHA_ACCOUNT },
      ]);
      // A build that emitted no page for it registers the static pages alone.
      expect(register(sources)).toHaveLength(2);
    });

    it.each([
      "rogue/index.html",
      "rogue/page/index.html",
      "posts/index.html",
      "posts/a/b/index.html",
      "Posts/hello/index.html",
      "posts/a.b/index.html",
      "posts/hello.html",
      "posts/hello/other.html",
      "404/index.html",
    ])("refuses HTML outside every page template: %s", (path) => {
      expect(() =>
        register(sources, [
          ...html,
          post("hello"),
          { path: "runtime/client/" + path, sha256: SHA_ACCOUNT },
        ]),
      ).toThrow(/^ASTRO_STATIC_(?:UNREGISTERED_HTML|ARTIFACT_INVALID): /);
    });

    it("refuses two pages that fold to one, and a static page that is missing", () => {
      expect(() =>
        register(sources, [...html, post("STRASSE"), post("straße")]),
      ).toThrow(/^ASTRO_STATIC_UNREGISTERED_HTML: /);
      expect(() => register(sources, [html[0]!, post("hello")])).toThrow(
        /^ASTRO_STATIC_HTML_MISSING: /,
      );
    });

    it("refuses more than 500 pages of such templates", () => {
      const posts = (count: number) =>
        Array.from({ length: count }, (_, index) => post(`p-${index}`));
      expect(register(sources, [...html, ...posts(500)])).toHaveLength(502);
      expect(() => register(sources, [...html, ...posts(501)])).toThrow(
        /^ASTRO_STATIC_PAGE_LIMIT_EXCEEDED: .*this build made 501/,
      );
    });

    it("refuses a Theme of such pages alone whose build emitted none", () => {
      expect(() => register(["posts/[id].astro"], [])).toThrow(
        /^ASTRO_STATIC_ROUTE_UNSUPPORTED: no pages$/,
      );
      expect(
        register(
          ["posts/[id].astro"],
          [post("hello")],
        ),
      ).toHaveLength(1);
    });
  });

  it("requires a nonempty exact set and a snapshot for this store and theme", () => {
    expect(() => register([], [])).toThrow(/ASTRO_STATIC/);
    expect(() => register(routes, html.slice(1))).toThrow(/ASTRO_STATIC/);
    expect(() =>
      register(routes, html, { contentSnapshot: undefined }),
    ).toThrow(/ASTRO_STATIC/);
    expect(() => register(routes, html, { storefrontId: "other" })).toThrow(
      /ASTRO_STATIC/,
    );
    expect(() => register(routes, html, { themeId: "other" })).toThrow(
      /ASTRO_STATIC/,
    );
    expect(() => register(routes, html, { compilerId: "other" })).toThrow(
      /ASTRO_STATIC/,
    );
  });
});

describe("native Start sealed prerender registration", () => {
  const config = `import {defineConfig} from "vite";
import {cloudflare} from "@cloudflare/vite-plugin";
import {tanstackStart} from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({plugins:[
cloudflare({viteEnvironment:{name:"ssr"}}),
tanstackStart({prerender:{enabled:true,crawlLinks:false,autoStaticPathsDiscovery:false},pages:[{path:"/"}]}),
react()]});`;
  const register = (content = config, files = uploaded.slice(0, 1)) => {
    const sources = starterFiles().filter(
      (f) => !f.path.startsWith("vite.config."),
    );
    return registerThemeStaticPages({
      buildInput: buildInput({
        compilerId: "tanstack-start-native",
        buildMode: "native",
        files: [
          ...sources,
          { path: "vite.config.ts", content, mimeType: "text/typescript" },
        ] as StorefrontThemeBuildInput["files"],
        contentSnapshot: snapshot([{ templateType: "home", routePath: "/" }]),
      }),
      clientAssetsDirectory: "runtime/client",
      files,
    });
  };
  it("binds a fixed route to exactly the output the immutable config requests", () => {
    expect(register()).toEqual([
      {
        path: "/",
        artifactPath: "runtime/client/index.html",
        sha256: SHA_HOME,
      },
    ]);
  });
  it.each([
    "spa:{enabled:flag},",
    "srcDirectory:'other',",
    "...opts,",
    "pages:[],",
  ])("does not certify %s", (option) => {
    expect(
      register(config.replace("prerender:", option + "prerender:")),
    ).toEqual([]);
  });
  it("also requires a separate shell when fixed pages are present", () => {
    expect(() => register(config.replace("prerender:", "spa:{enabled:true},prerender:"))).toThrow(/INCOMPLETE_SPA_ARTIFACT/);
  });
  it("does not silently admit a missing or surplus output", () => {
    expect(() => register(config, [])).toThrow(/INCOMPLETE_SSG_ARTIFACT/);
    expect(() => register(config, uploaded)).toThrow(/account/);
  });

  it("uses framework HTML classifications and names both conflicting file and URL on ambiguous dispatch", () => {
    const aboutSha = "c".repeat(64);
    const aboutHtmlFile = {
      path: "runtime/client/about/index.html",
      sha256: aboutSha,
    };
    const aboutConfig = config
      .replace(`pages:[{path:"/"}]`, `pages:[{path:"/about"}]`);
    const run = (
      files: Array<{ path: string; sha256: string }>,
      nativeHtml?: Array<{ path: string; source: "public" | "spa-shell" | "prerender" }>,
    ) => {
      const sources = starterFiles().filter(
        (f) => !f.path.startsWith("vite.config."),
      );
      return registerThemeStaticPages({
        buildInput: buildInput({
          compilerId: "tanstack-start-native",
          buildMode: "native",
          files: [
            ...sources,
            { path: "vite.config.ts", content: aboutConfig, mimeType: "text/typescript" },
            {
              path: "src/routes/about.tsx",
              content:
                'import { createFileRoute } from "@tanstack/react-router"; export const Route = createFileRoute("/about")({ component: () => null });',
              mimeType: "text/typescript",
            },
          ] as StorefrontThemeBuildInput["files"],
          contentSnapshot: snapshot([{ templateType: "page", routePath: "/about" }]),
        }),
        clientAssetsDirectory: "runtime/client",
        files,
        ...(nativeHtml ? { nativeHtml } : {}),
      });
    };

    expect(
      run([aboutHtmlFile], [{ path: aboutHtmlFile.path, source: "prerender" }]),
    ).toEqual([
      { path: "/about", artifactPath: aboutHtmlFile.path, sha256: aboutSha },
    ]);

    const verification = { path: "runtime/client/google1234.html", sha256: SHA_HOME };
    const mixed = (file: typeof verification) => run([aboutHtmlFile, file], [
      {path: aboutHtmlFile.path, source: "prerender"},
      {path: file.path, source: "public"},
    ]);
    expect(mixed(verification)).toEqual([{path:"/about",artifactPath:aboutHtmlFile.path,sha256:aboutSha}]);
    expect(() => mixed({...verification,path:"runtime/client/ABOUT.html"})).toThrow(/ABOUT.html.*about/i);
    expect(() => mixed({...verification,path:"runtime/client/index.html"})).toThrow(/index.html.*URL/);
    expect(() => mixed({...verification,path:"runtime/client/_shell.html"})).toThrow(/_shell.html/);

    for (const source of ["public", "spa-shell"] as const) {
      expect(() =>
        run([aboutHtmlFile], [{ path: aboutHtmlFile.path, source }]),
      ).toThrow(
        new RegExp(
          `SSG_PAGE_NOT_ELIGIBLE:.*${source}.*runtime/client/about/index\\.html.*/about`,
        ),
      );
    }

    for (const [conflictFile, expectedUrl] of [
      [{ path: "runtime/client/about.html", sha256: "d".repeat(64) }, "/about"],
      [{ path: "runtime/client/_shell.html", sha256: "d".repeat(64) }, "/_shell.html"],
      [{ path: "runtime/client/promo.html", sha256: "d".repeat(64) }, "/promo.html"],
      [{ path: "runtime/client/account/index.html", sha256: "d".repeat(64) }, "/account"],
      [{ path: "runtime/client/about", sha256: "d".repeat(64) }, "/about"],
    ] as const) {
      expect(() =>
        run([aboutHtmlFile, conflictFile]),
      ).toThrow(
        new RegExp(
          `SSG_PAGE_NOT_ELIGIBLE:.*${conflictFile.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*${expectedUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        ),
      );
    }
  });
});

describe("sealed native SPA registration", () => {
  const config = `import {defineConfig} from "vite";
import {cloudflare} from "@cloudflare/vite-plugin";
import {tanstackStart} from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({plugins:[cloudflare(),tanstackStart({spa:{}}), react()]});`;
  const path = "runtime/client/_shell.html";
  const register = (
    source: "spa-shell" | "public" | "prerender",
    output = path,
  ) =>
    registerThemeStaticPages({
      buildInput: buildInput({
        compilerId: "tanstack-start-native",
        buildMode: "native",
        files: [
          ...starterFiles().filter((f) => !f.path.startsWith("vite.config.")),
          {
            path: "vite.config.ts",
            content: config,
            mimeType: "text/typescript",
          },
        ] as StorefrontThemeBuildInput["files"],
        contentSnapshot: snapshot([{ templateType: "home", routePath: "/" }]),
      }),
      clientAssetsDirectory: "runtime/client",
      files: [{ path: output, sha256: SHA_HOME }],
      nativeHtml: [{ path: output, source }],
    });
  it("registers one hashed shell with verified page destinations", () => {
    expect(register("spa-shell")).toEqual([
      {
        path: "/_shell.html",
        artifactPath: path,
        sha256: SHA_HOME,
        spaRoutes: expect.arrayContaining(["/"]),
      },
    ]);
  });
  it("refuses a forged or absent shell output", () => {
    expect(() => register("public")).toThrow(/_shell/);
    expect(() => register("prerender")).toThrow(/_shell/);
    expect(() => register("spa-shell", "runtime/client/other.html")).toThrow(
      /other/,
    );
  });
});

it("rejects reserved client artifacts before upload", () => {
  expect(() =>
    registerThemeStaticPages({
      buildInput: buildInput({ contentSnapshot: snapshot([]) }),
      clientAssetsDirectory: "runtime/client",
      files: [{ path: "runtime/client/__morph/x.html", sha256: SHA_HOME }],
    }),
  ).toThrow(/RESERVED_PLATFORM_PATH/);
});
