// @vitest-environment node
import {
  addKeyEvent,
  createGoogleStream,
} from "@/lib/google-insights/google-streams.server";
import {
  DEFAULT_GOOGLE_TAG_TEXTS,
  GOOGLE_TAG_PATH,
} from "@/lib/google-insights/google-tag-settings";
import { describe, expect, it, vi } from "vitest";
import {
  applyGoogleTagCore,
  planGoogleTagCore,
  type GoogleTagDeps,
} from "./google-tag.service";

const settings = {
  id: "G-ABCD1234",
  askFirst: true,
  ads: false,
  ...DEFAULT_GOOGLE_TAG_TEXTS,
};
const root = {
  id: "file-root",
  path: "src/routes/__root.tsx",
  version: 7,
  content: `import { createRootRoute } from "@tanstack/react-router";\nexport const Route = createRootRoute({});\n`,
};

function site(files = [root]) {
  const source = {
    framework: "tanstack-start",
    sourceGeneration: 3,
    files,
    unread: [],
  };
  const save = vi.fn(async (..._args: unknown[]) => ({}));
  const deps: GoogleTagDeps = {
    target: async () => ({ storefrontId: "s", themeId: "t" }),
    readSource: async () => source,
    save,
  };
  return { deps, save, source };
}

describe("saving the tag", () => {
  it("writes what was shown as one revision, and takes it out the same way", async () => {
    const { deps, save, source } = site();
    const { changes, ...shown } = await planGoogleTagCore(deps, settings);
    const seen = {
      themeId: shown.themeId,
      expectedSourceGeneration: shown.sourceGeneration,
    };
    await applyGoogleTagCore(deps, { settings, ...seen });
    const after = (path: string) =>
      changes.find((change) => change.path === path)!.after!;
    expect(save.mock.calls[0]).toEqual([
      "s",
      "t",
      [
        {
          path: GOOGLE_TAG_PATH,
          content: after(GOOGLE_TAG_PATH),
          expectMissing: true,
        },
        {
          path: root.path,
          content: after(root.path),
          expectedFileId: "file-root",
          expectedVersion: 7,
        },
      ],
      expect.objectContaining({
        expectedSourceGeneration: 3,
        createRevision: true,
        deletions: [],
      }),
    ]);

    source.files = [
      { ...root, content: after(root.path) },
      {
        id: "file-tag",
        path: GOOGLE_TAG_PATH,
        version: 1,
        content: after(GOOGLE_TAG_PATH),
      },
    ];
    await applyGoogleTagCore(deps, { settings: null, ...seen });
    expect(save.mock.calls[1]!.slice(2)).toEqual([
      [
        {
          path: root.path,
          content: root.content,
          expectedFileId: "file-root",
          expectedVersion: 7,
        },
      ],
      expect.objectContaining({
        deletions: [
          {
            path: GOOGLE_TAG_PATH,
            expectedFileId: "file-tag",
            expectedVersion: 1,
          },
        ],
      }),
    ]);
  });

  it.each([
    { themeId: "t", expectedSourceGeneration: 2 },
    { themeId: "other", expectedSourceGeneration: 3 },
  ])("writes nothing when the code is not what was shown", async (seen) => {
    const { deps, save } = site();
    await expect(
      applyGoogleTagCore(deps, { settings, ...seen }),
    ).rejects.toMatchObject({ code: "SOURCE_GENERATION_CONFLICT" });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("Google Analytics properties", () => {
  const access = {
    client: { clientId: "id", clientSecret: "hush" },
    refreshToken: "r",
  };
  const google = (answers: Record<string, unknown>) => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const fetcher = (async (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: "a" });
      }
      const path = url.pathname.replace(/^\/v1\w+\//, "");
      const method = init.method ?? "GET";
      if (method !== "GET") {
        calls.push({ method, path, body: JSON.parse(String(init.body)) });
      }
      const answer = answers[`${method} ${path}`];
      return Response.json(answer ?? {}, { status: answer ? 200 : 404 });
    }) as unknown as typeof fetch;
    return { calls, deps: { fetch: fetcher } };
  };
  const summaries = (...properties: string[]) => ({
    accountSummaries: [
      {
        account: "accounts/1",
        displayName: "Shop",
        propertySummaries: properties.map((property) => ({
          property,
          displayName: "My site",
        })),
      },
    ],
  });
  const wanted = {
    ...access,
    account: "accounts/1",
    property: null,
    name: "My site",
    url: "https://shop.test",
    timeZone: "Asia/Taipei",
    currency: "TWD",
  };
  const stream = {
    name: "properties/9/dataStreams/5",
    webStreamData: { measurementId: "G-NEW12345" },
  };

  it("creates a property with a stream for the site", async () => {
    const { calls, deps } = google({
      "GET accountSummaries": summaries(),
      "POST properties": { name: "properties/9" },
      "POST properties/9/dataStreams": stream,
    });
    // Its settings are refused here, which is said.
    expect(await createGoogleStream(wanted, deps)).toEqual({
      id: "G-NEW12345",
      pages: false,
    });
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST properties",
      "POST properties/9/dataStreams",
      "PATCH properties/9/dataStreams/5/enhancedMeasurementSettings",
    ]);
    expect(calls[0]!.body).toEqual({
      parent: "accounts/1",
      displayName: "My site",
      timeZone: "Asia/Taipei",
      currencyCode: "TWD",
    });
  });

  it("finishes only the property it made itself, and makes no second", async () => {
    const answers = {
      "GET accountSummaries": summaries("properties/9"),
      "GET properties/9/dataStreams": {},
      "POST properties": { name: "properties/10" },
      "POST properties/9/dataStreams": stream,
    };
    // One of the same name is somebody's; its own stream fails here.
    const first = google(answers);
    expect(await createGoogleStream(wanted, first.deps)).toEqual({
      id: null,
      property: "properties/10",
    });
    const again = google(answers);
    expect(
      await createGoogleStream(
        { ...wanted, property: "properties/9" },
        again.deps,
      ),
    ).toMatchObject({ id: "G-NEW12345" });
    expect(again.calls[0]!.path).toBe("properties/9/dataStreams");

    const done = google({
      "GET accountSummaries": summaries("properties/9"),
      "GET properties/9/dataStreams": {
        dataStreams: [
          {
            name: "x",
            webStreamData: {
              measurementId: "G-OLD12345",
              defaultUri: "https://www.shop.test/",
            },
          },
        ],
      },
    });
    await expect(createGoogleStream(wanted, done.deps)).rejects.toThrow(
      "Use G-OLD12345.",
    );
    expect(done.calls).toEqual([]);
  });

  it("marks an event once", async () => {
    const { calls, deps } = google({
      "GET accountSummaries": summaries("properties/9"),
      "GET properties/9/dataStreams": { dataStreams: [stream] },
      "GET properties/9/keyEvents": { keyEvents: [{ eventName: "purchase" }] },
      "POST properties/9/keyEvents": { name: "k" },
    });
    const id = "G-NEW12345";
    expect(
      await addKeyEvent({ ...access, id, event: "purchase" }, deps),
    ).toEqual(["purchase"]);
    expect(calls).toEqual([]);
    expect(
      await addKeyEvent({ ...access, id, event: "sign_up" }, deps),
    ).toEqual(["purchase", "sign_up"]);
    expect(calls).toHaveLength(1);
  });
});
