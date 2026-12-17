// @vitest-environment node
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  answerCollectionRead,
  storefrontCollectionRead,
} from "@/lib/storefront/collections/collection-read";
import {
  THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH,
  THEME_PREVIEW_CONTENT_PATH,
  THEME_PREVIEW_CONTENT_UNREADABLE_BODY,
  createThemePreviewContentSnapshot,
  themePreviewContentModuleSource,
  themePreviewContentPluginSource,
} from "./theme-preview-content";
import {
  THEME_PREVIEW_START_CONTENT_ORIGIN,
  themePreviewStartWorkerSource,
} from "./theme-preview-start-runtime";

/**
 * A Live Preview's collection reads (collections v1 design, B2 "Live Preview
 * 讀草稿", §5 step 4).
 *
 * Every reader of the draft snapshot answers `?collection=` from the
 * snapshot's `collections` with Core's own function (`answerCollectionRead`),
 * or refuses it. None answers it as a page read: before collection reads the
 * parameter was ignored and the read was answered with the content of `/`.
 */

const COLLECTIONS = {
  cases: [
    { slug: "a", data: { title: "A" } },
    { slug: "案例二", data: { title: "Draft only" } },
  ],
  empty: [],
};

const withCollections = () =>
  createThemePreviewContentSnapshot({
    templates: [],
    pages: [],
    collections: COLLECTIONS,
  });
const withoutCollections = () =>
  createThemePreviewContentSnapshot({ templates: [], pages: [] });

type Answer = { status: number; body: unknown };
type Reader = (query: string) => Promise<Answer>;

function devServerEndpoint(snapshot: unknown): Reader {
  const plugin = new Function(
    "fs",
    "path",
    `return (${themePreviewContentPluginSource()});`,
  )(
    { readFileSync: () => JSON.stringify(snapshot) },
    { join: (...parts: string[]) => parts.join("/") },
  ) as { configureServer: (server: unknown) => void };
  let middleware:
    | ((req: object, res: object, next: () => void) => void)
    | undefined;
  plugin.configureServer({
    config: { root: "/workspace" },
    middlewares: { use: (handler: typeof middleware) => (middleware = handler) },
  });
  return async (query) => {
    const res = {
      statusCode: 0,
      body: "",
      setHeader() {},
      end(body = "") {
        this.body = body;
      },
    };
    middleware!(
      { url: `${THEME_PREVIEW_CONTENT_PATH}?${query}`, method: "GET" },
      res,
      () => {
        throw new Error("next");
      },
    );
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
}

function previewFrame(snapshot: unknown): Reader {
  let source = themePreviewContentModuleSource();
  for (const pattern of [
    /import \{[^}]*\} from "\.\/preview\/preview-protocol";\n/,
    /import initialSnapshot from "\.\/preview-content-snapshot";\n/,
  ]) {
    if (!pattern.test(source)) {
      throw new Error(`the preview content module no longer has ${pattern}`);
    }
    source = source.replace(pattern, "");
  }
  source = source
    .replaceAll("import.meta.hot", "undefined")
    .replace(/^export /gm, "");
  const window = {
    location: new URL("http://127.0.0.1:5173/"),
    fetch: (async () => new Response("from the network")) as (
      input: unknown,
    ) => Promise<Response>,
    addEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  new Function(
    "window",
    "initialSnapshot",
    "parseEditorToPreviewWindowEvent",
    "postPreviewToEditorMessage",
    "documentPreviewRuntimeChannel",
    source,
  )(
    window,
    JSON.parse(JSON.stringify(snapshot)),
    () => null,
    () => {},
    () => null,
  );
  return async (query) => {
    const response = await window.fetch(
      `${THEME_PREVIEW_CONTENT_PATH}?${query}`,
    );
    return { status: response.status, body: await response.json() };
  };
}

function startWorker(snapshot: unknown): Reader {
  const importCall = `import("./${THEME_PREVIEW_CONTENT_DATA_RELATIVE_PATH}")`;
  const source = themePreviewStartWorkerSource("instance-123");
  expect(source).toContain(importCall);
  const sandbox = {
    Request,
    Response,
    URL,
    Headers,
    TextEncoder,
    fetch: globalThis.fetch as (input: string) => Promise<Response>,
    loadDataModule: () => Promise.resolve({ default: snapshot }),
    entry: undefined as unknown,
  };
  runInNewContext(
    source
      .replace('import startEntry from "@tanstack/react-start/server-entry";', "")
      .replace("export default {", "entry = {")
      .replace(importCall, "loadDataModule()"),
    sandbox,
  );
  return async (query) => {
    const response = await sandbox.fetch(
      `${THEME_PREVIEW_START_CONTENT_ORIGIN}${THEME_PREVIEW_CONTENT_PATH}?${query}`,
    );
    return { status: response.status, body: await response.json() };
  };
}

const READERS: readonly (readonly [string, (snapshot: unknown) => Reader])[] = [
  ["the dev server's content endpoint", devServerEndpoint],
  ["the client-only preview's fetch", previewFrame],
  ["the Start preview Worker's content origin", startWorker],
];

const REFUSED = { status: 503, body: THEME_PREVIEW_CONTENT_UNREADABLE_BODY };

/** What Core's function answers for the same collections and query. */
function coreBody(query: string): unknown {
  const read = storefrontCollectionRead(new URLSearchParams(query));
  if (read === null || read === "invalid") throw new Error("not a read");
  const answer = answerCollectionRead({ collections: COLLECTIONS }, read);
  if (!("body" in answer)) throw new Error("refused");
  return answer.body;
}

describe("the draft snapshot's collections", () => {
  it("carries the collections it is given, and none when given none", async () => {
    expect((await withCollections()).collections).toEqual(COLLECTIONS);
    expect(await withoutCollections()).not.toHaveProperty("collections");
    expect(
      await createThemePreviewContentSnapshot({
        templates: [],
        pages: [],
        collections: null,
      }),
    ).not.toHaveProperty("collections");
  });
});

describe.each(READERS)("%s", (_label, reader) => {
  it("answers a list and one entry as Core does, a draft-only entry included", async () => {
    const read = reader(await withCollections());
    for (const query of [
      "collection=cases",
      "collection=empty",
      "collection=cases&entry=a",
      `collection=cases&entry=${encodeURIComponent("案例二")}`,
      "collection=cases&entry=missing",
    ]) {
      expect(await read(query), query).toEqual({
        status: 200,
        body: coreBody(query),
      });
    }
    expect((await read("collection=cases")).body).toEqual({
      collection: "cases",
      entries: COLLECTIONS.cases,
    });
    expect((await read("collection=cases&entry=missing")).body).toEqual({
      collection: "cases",
      entry: null,
    });
  });

  it("refuses a collection the snapshot does not hold, never answering it empty", async () => {
    const read = reader(await withCollections());
    expect(await read("collection=products")).toEqual(REFUSED);
    // Not an inherited member either.
    expect(await read("collection=constructor")).toEqual(REFUSED);
  });

  it("refuses a collection read that is not one read", async () => {
    const read = reader(await withCollections());
    for (const query of [
      "collection=cases&collection=empty",
      "collection=cases&path=%2F",
      "collection=cases&scope=page",
      "collection=bad%20key",
      "entry=a",
      "collection=cases&entry=",
    ]) {
      expect(await read(query), query).toEqual(REFUSED);
    }
  });

  it("refuses every collection read of a snapshot with no collection data, never answering the page at /", async () => {
    const read = reader(await withoutCollections());
    expect(await read("collection=cases")).toEqual(REFUSED);
    expect(await read("collection=cases&entry=a")).toEqual(REFUSED);
    // The page read beside it is still answered.
    expect(await read("path=%2F")).toEqual({
      status: 200,
      body: { slots: {}, hiddenSlots: [] },
    });
  });

  it("refuses collections that are not of the shape Core writes", async () => {
    const base = await withoutCollections();
    for (const collections of [null, [], "cases", { cases: "a" }, { cases: null }]) {
      const read = reader({ ...base, collections });
      expect(await read("collection=cases"), JSON.stringify(collections)).toEqual(
        REFUSED,
      );
    }
  });
});
