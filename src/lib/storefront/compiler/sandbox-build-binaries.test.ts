import { describe, expect, it, vi } from "vitest";
import { readBuildBinaries } from "./sandbox-build-binaries";

const files = [{ digest: "a".repeat(64), sizeBytes: 3 }];
const blobKey = (digest: string) => `blob/${digest}`;

describe("a build container's binaries", () => {
  it("is not done with the container, nor sealed, while a read runs", async () => {
    let finish!: () => void;
    const events: string[] = [];
    const binaries = readBuildBinaries(
      {
        openFileTransfer: async () => "t",
        writeFile: async () => undefined,
        exec: () =>
          new Promise((resolve) => {
            finish = () => (events.push("read"), resolve({ exitCode: 0 }));
          }),
        sealFileTransfers: async () => void events.push("seal"),
      } as never,
      files,
      blobKey,
    );
    const settled = binaries.settled().then(() => events.push("settled"));
    const sealed = binaries.seal();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(events).toEqual([]);
    finish();
    await Promise.all([settled, sealed, binaries.seal()]);
    expect(events[0]).toBe("read");
    expect(events.filter((event) => event === "seal")).toHaveLength(1);
  });

  it("reads and copies nothing where the container failed", async () => {
    const exec = vi.fn(async () => {
      throw new Error("gone");
    });
    const binaries = readBuildBinaries(
      {
        openFileTransfer: async () => "t",
        writeFile: async () => undefined,
        exec,
      } as never,
      files,
      blobKey,
    );
    await binaries.settled();
    expect(await binaries.place([{ path: "/w/a", binary: files[0]! }])).toBe(
      false,
    );
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
