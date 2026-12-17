// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createMorph, isMorphError } from "./index";

/**
 * `morph.collections`: the reads of a collection the Theme declares
 * (collections v1 design §3). The wire format is the server's
 * `collection-read.ts`.
 */
function reader(answer: (url: string) => Response) {
  const calls: string[] = [];
  const morph = createMorph({
    baseUrl: "https://shop.example.com",
    fetch: async (url) => {
      calls.push(url);
      return answer(url);
    },
  });
  return { morph, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (isMorphError(error)) return `${error.code}/${error.resource}`;
    throw error;
  }
  return "resolved";
}

describe("morph.collections", () => {
  it("lists a collection's entries in the order the source answers them", async () => {
    const { morph, calls } = reader(() =>
      json({
        collection: "cases",
        entries: [
          { slug: "b", data: { title: "B" } },
          { slug: "案例二", data: { title: "二" } },
        ],
      }),
    );
    expect(await morph.collections.list("cases")).toEqual([
      { slug: "b", data: { title: "B" } },
      { slug: "案例二", data: { title: "二" } },
    ]);
    expect(calls).toEqual([
      "https://shop.example.com/_morph/content?collection=cases",
    ]);
  });

  it("answers an empty list for a declared collection with no entry", async () => {
    const { morph } = reader(() => json({ collection: "cases", entries: [] }));
    expect(await morph.collections.list("cases")).toEqual([]);
  });

  it("reads one entry by its slug, in NFC, and null when there is none", async () => {
    const { morph, calls } = reader((url) =>
      json({
        collection: "cases",
        entry: url.endsWith("entry=a") ? { slug: "a", data: { title: "A" } } : null,
      }),
    );
    expect(await morph.collections.get("cases", "a")).toEqual({
      slug: "a",
      data: { title: "A" },
    });
    // "é" decomposed is sent composed.
    expect(await morph.collections.get("cases", "é")).toBeNull();
    expect(calls[1]).toBe(
      "https://shop.example.com/_morph/content?collection=cases&entry=" +
        encodeURIComponent("é"),
    );
  });

  it("makes an entry's Morph media paths absolute, as a page's are", async () => {
    const { morph } = reader(() =>
      json({
        collection: "cases",
        entries: [
          { slug: "a", data: { cover: { url: "/_storefront-media/m1?version=2" } } },
        ],
      }),
    );
    const [entry] = await morph.collections.list("cases");
    expect(entry!.data.cover.url).toBe(
      "https://shop.example.com/_storefront-media/m1?version=2",
    );
  });

  it("refuses a name or slug that cannot be one, before anything is sent", async () => {
    const { morph, calls } = reader(() => json({}));
    for (const name of ["", "1cases", "a b", "x".repeat(65), 5 as never]) {
      expect(await codeOf(() => morph.collections.list(name))).toBe(
        "invalid_request/collection",
      );
    }
    for (const slug of ["", "x".repeat(256), 5 as never]) {
      expect(await codeOf(() => morph.collections.get("cases", slug))).toBe(
        "invalid_request/collection",
      );
    }
    expect(calls).toEqual([]);
  });

  it("never reads a refused collection as an empty one", async () => {
    const refused = reader(() =>
      json({ refused: "COLLECTION_NOT_DECLARED" }, 404),
    );
    expect(await codeOf(() => refused.morph.collections.list("cases"))).toBe(
      "content_not_found/collection",
    );
    expect(
      await codeOf(() => refused.morph.collections.get("cases", "a")),
    ).toBe("content_not_found/collection");
    const failed = reader(() => json({ error: "x" }, 500));
    expect(await codeOf(() => failed.morph.collections.list("cases"))).toBe(
      "store_error/collection",
    );
  });

  it("refuses an answer from a source that does not know collection reads", async () => {
    // Such a source ignores `collection` and answers the content of "/".
    const page = reader(() => json({ slots: {}, hiddenSlots: [] }));
    expect(await codeOf(() => page.morph.collections.list("cases"))).toBe(
      "invalid_response/collection",
    );
    const other = reader(() => json({ collection: "posts", entries: [] }));
    expect(await codeOf(() => other.morph.collections.list("cases"))).toBe(
      "invalid_response/collection",
    );
    const noEntry = reader(() => json({ collection: "cases", entries: [] }));
    expect(await codeOf(() => noEntry.morph.collections.get("cases", "a"))).toBe(
      "invalid_response/collection",
    );
    const badEntry = reader(() =>
      json({ collection: "cases", entries: [{ slug: 1, data: {} }] }),
    );
    expect(await codeOf(() => badEntry.morph.collections.list("cases"))).toBe(
      "invalid_response/collection",
    );
  });
});
