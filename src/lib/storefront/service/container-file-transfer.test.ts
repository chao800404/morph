import { describe, expect, it, vi } from "vitest";
import {
  answerContainerFileTransfer,
  CONTAINER_TRANSFER_ORIGIN,
  CONTAINER_TRANSFER_TOKEN_HEADER,
  CONTAINER_TRANSFER_TTL_MS,
  ContainerFileTransfers,
} from "./container-file-transfer";

const files = [
  { key: "theme-source/aa", sizeBytes: 3 },
  { key: "theme-source/bb", sizeBytes: 5 },
];

describe("ContainerFileTransfers", () => {
  it("opens nothing until a container start was seen", () => {
    // A Durable Object that reattached to a running container cannot know
    // what has run in it.
    expect(new ContainerFileTransfers().open(files, 0)).toBeNull();
  });

  it("resolves only the listed files, by index", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    const token = transfers.open(files, 0)!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(transfers.resolve(token, 1, 1, 1)).toEqual([files[1]]);
    for (const index of [2, -1, 0.5, Number.NaN]) {
      expect(transfers.resolve(token, index, index, 1)).toBeNull();
    }
    expect(transfers.resolve("0".repeat(64), 0, 0, 1)).toBeNull();
  });

  it("resolves files that follow each other, and none unless all are listed", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    const token = transfers.open(files, 0)!;
    expect(transfers.resolve(token, 0, 1, 1)).toEqual(files);
    expect(transfers.resolve(token, 0, 2, 1)).toBeNull();
    expect(transfers.resolve(token, 1, 0, 1)).toBeNull();
  });

  it("keeps each transfer to its own files, and none past a new container", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    const first = transfers.open([files[0]!], 0)!;
    const second = transfers.open([files[1]!], 0)!;
    expect(transfers.resolve(first, 0, 0, 1)).toEqual([files[0]]);
    expect(transfers.resolve(first, 1, 1, 1)).toBeNull();
    expect(transfers.resolve(second, 0, 0, 1)).toEqual([files[1]]);
    transfers.containerStarted();
    expect(transfers.resolve(first, 0, 0, 1)).toBeNull();
    expect(transfers.resolve(second, 0, 0, 1)).toBeNull();
    expect(transfers.open(files, 0)).not.toBeNull();
  });

  it("stays sealed for the rest of the container's life", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    const token = transfers.open(files, 0)!;
    transfers.seal();
    expect(transfers.resolve(token, 0, 0, 1)).toBeNull();
    expect(transfers.open(files, 0)).toBeNull();
  });

  it("is sealed before it was ever opened, when Theme code ran first", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    transfers.seal();
    expect(transfers.open(files, 0)).toBeNull();
  });

  it("expires", () => {
    const transfers = new ContainerFileTransfers();
    transfers.containerStarted();
    const token = transfers.open(files, 0)!;
    expect(transfers.resolve(token, 0, 0, CONTAINER_TRANSFER_TTL_MS)).toBeNull();
  });
});

describe("answerContainerFileTransfer", () => {
  const token = "a".repeat(64);
  const request = (path: string, init: RequestInit = {}) =>
    new Request(`${CONTAINER_TRANSFER_ORIGIN}${path}`, {
      headers: { [CONTAINER_TRANSFER_TOKEN_HEADER]: token },
      ...init,
    });
  const deps = (sizeBytes = 3) => ({
    resolve: vi.fn(async () => [{ key: "theme-source/aa", sizeBytes }]),
    get: vi.fn(async () => ({
      size: 3,
      body: new Response("abc").body as ReadableStream<Uint8Array>,
    })),
  });

  it("leaves every other destination to the refusal", async () => {
    const d = deps();
    for (const url of [
      "https://example.com/0",
      "https://files.morph.internal/0",
      "http://files.morph.internal:8080/0",
      "http://files.morph.internal.example.com/0",
    ]) {
      expect(await answerContainerFileTransfer(new Request(url), d)).toBeNull();
    }
    expect(d.resolve).not.toHaveBeenCalled();
  });

  it("streams the file the token's transfer lists", async () => {
    const d = deps();
    const answer = await answerContainerFileTransfer(request("/12"), d);
    expect(answer!.status).toBe(200);
    expect(answer!.headers.get("content-length")).toBe("3");
    expect(await answer!.text()).toBe("abc");
    expect(d.resolve).toHaveBeenCalledWith(token, 12, 12);
    expect(d.get).toHaveBeenCalledWith("theme-source/aa");
  });

  it("asks for nothing on a request that is not exactly a file read", async () => {
    const d = deps();
    for (const bad of [
      request("/0", { method: "POST" }),
      request("/0?key=theme-source/bb"),
      request("/theme-source/bb"),
      request("/01"),
      request("/0-"),
      request("/0-01"),
      request("/3-2"),
      request("/0-32"),
      request("/0-1-2"),
      request("/"),
      request("/0", { headers: {} }),
      request("/0", { headers: { [CONTAINER_TRANSFER_TOKEN_HEADER]: "short" } }),
    ]) {
      expect((await answerContainerFileTransfer(bad, d))!.status).toBe(403);
    }
    expect(d.resolve).not.toHaveBeenCalled();
    expect(d.get).not.toHaveBeenCalled();
  });

  it("refuses what the container's own transfer does not list", async () => {
    const d = { ...deps(), resolve: vi.fn(async () => null) };
    expect((await answerContainerFileTransfer(request("/0"), d))!.status).toBe(403);
    expect(d.get).not.toHaveBeenCalled();
  });

  describe("for files that follow each other", () => {
    const grouped = (texts: readonly string[], sizes = texts.map((text) => text.length)) => {
      let waiting = 0;
      let peak = 0;
      return {
        peak: () => peak,
        resolve: vi.fn(async (_token: string, first: number, last: number) =>
          sizes.slice(first, last + 1).map((sizeBytes, index) => ({
            key: `${first + index}`,
            sizeBytes,
          })),
        ),
        get: vi.fn(async (key: string) => {
          peak = Math.max(peak, ++waiting);
          await new Promise((done) => setTimeout(done, Number(key) % 3 === 0 ? 5 : 1));
          waiting -= 1;
          const text = texts[Number(key)];
          return text === undefined
            ? null
            : { size: text.length, body: new Response(text).body as ReadableStream<Uint8Array> };
        }),
      };
    };

    it("answers them one after another, a bounded number read at once", async () => {
      const texts = Array.from({ length: 32 }, (_, index) => `<${index}>`);
      const d = grouped(texts);
      const answer = await answerContainerFileTransfer(request("/0-31"), d);
      expect(answer!.status).toBe(200);
      expect(answer!.headers.get("content-length")).toBe(String(texts.join("").length));
      expect(await answer!.text()).toBe(texts.join(""));
      expect(d.peak()).toBe(6);
    });

    it("answers none of them when one is gone or another size, and holds only so much", async () => {
      const gone = grouped(["a", "b"], [1, 1, 1]);
      expect((await answerContainerFileTransfer(request("/0-2"), gone))!.status).toBe(404);
      const other = grouped(["a", "bb"], [1, 1]);
      expect((await answerContainerFileTransfer(request("/0-1"), other))!.status).toBe(404);
      const large = grouped(["a", "b"], [1024 * 1024, 1]);
      expect((await answerContainerFileTransfer(request("/0-1"), large))!.status).toBe(403);
      expect(large.get).not.toHaveBeenCalled();
    });
  });

  it("answers no body for an object that is gone or another size", async () => {
    const gone = { ...deps(), get: vi.fn(async () => null) };
    expect((await answerContainerFileTransfer(request("/0"), gone))!.status).toBe(404);
    expect((await answerContainerFileTransfer(request("/0"), deps(4)))!.status).toBe(404);
  });
});
