import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  installThemeDependencies,
  type SandboxDependencySession,
  type ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";

const installKey = "c".repeat(64);
const root = `/opt/morph-deps/${installKey}`;
const part = new TextEncoder().encode("part");
const sha256 = createHash("sha256").update(part).digest("hex");
const attempt = "11111111-1111-4111-8111-111111111111";

const setup = () => {
  const commands: string[] = [];
  const session = {
    exec: vi.fn(async (command: string) => {
      commands.push(command);
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    }),
    writeFile: vi.fn(async () => undefined),
    readFile: vi.fn(async () => ""),
  };
  const store = {
    readManifest: vi.fn(async () => ({
      etag: "e",
      manifest: {
        format: 1,
        installKey,
        attempt,
        sha256,
        sizeBytes: part.byteLength,
        parts: [{ sha256, sizeBytes: part.byteLength }],
      },
    })),
    readPart: vi.fn(async () => part),
    partKey: (key: string, index: number, of?: string) => `deps/${key}/${of}/${index}`,
  };
  const install = (pullArchive: (archive: unknown) => Promise<boolean>) =>
    installThemeDependencies(
      session as unknown as SandboxDependencySession,
      { installKey, root, installManifest: "{}", lockfile: "{}" },
      {
        install: false,
        link: false,
        store: store as unknown as ThemeDependencyArchiveStore,
        addLog: () => undefined,
        pullArchive,
      },
    );
  return { commands, session, store, install };
};

describe("a dependency archive the container reads itself", () => {
  it("is unpacked beside the set, then put in its place and recorded", async () => {
    const { commands, session, store, install } = setup();
    const pullArchive = vi.fn(async (_archive: unknown) => true);
    expect(await install(pullArchive)).toEqual({ ok: true, source: "archive" });
    const asked = pullArchive.mock.calls[0]![0] as { directory: string };
    expect(asked).toEqual({
      directory: expect.stringMatching(new RegExp(`^${root}/\\.pull-[0-9a-f-]{36}$`)),
      compression: "gzip",
      sha256,
      parts: [{ key: `deps/${installKey}/${attempt}/0`, sizeBytes: 4, sha256 }],
    });
    expect(store.readPart).not.toHaveBeenCalled();
    expect(session.writeFile).not.toHaveBeenCalled();
    const placed = commands.at(-1)!;
    expect(placed).toContain(`mv ${asked.directory}/node_modules node_modules`);
    expect(placed).toContain(sha256);
  });

  it("is written part by part, as before, when that did not work", async () => {
    const { commands, store, install } = setup();
    expect(await install(async () => false)).toEqual({ ok: true, source: "archive" });
    expect(store.readPart).toHaveBeenCalledTimes(1);
    // What the pull left is removed, and the parts go to a directory of
    // their own.
    const directories = commands.join("\n").match(/\.pull-[0-9a-f-]{36}/g)!;
    expect(new Set(directories).size).toBe(2);
    expect(commands.at(-1)).toContain("tar -xzf");
  });

  it("is not read again where another start has put the same set in place meanwhile", async () => {
    const { session, store, install } = setup();
    let installed = false;
    session.exec.mockImplementation(async (command: string) => ({
      success: true,
      exitCode: 0,
      stdout:
        installed && /\bcat \S+\.morph-installed/.test(command)
          ? `${installKey}\n${sha256}`
          : "",
      stderr: "",
    }));
    expect(
      await install(async () => {
        installed = true;
        return false;
      }),
    ).toEqual({ ok: true, source: "archive" });
    expect(store.readPart).not.toHaveBeenCalled();
  });

  it("makes no more calls to a container that failed to start: one would start another", async () => {
    const { session, commands, install } = setup();
    const error = new Error("Container failed to start: gone");
    await expect(
      install(async () => {
        session.exec.mockClear();
        throw error;
      }),
    ).rejects.toBe(error);
    expect(session.exec).not.toHaveBeenCalled();
    expect(commands).toHaveLength(1);
  });

  it("leaves no directory behind when the pull throws anything else", async () => {
    const { commands, install } = setup();
    let directory = "";
    await expect(
      install(async (archive) => {
        ({ directory } = archive as { directory: string });
        throw new Error("the connection closed");
      }),
    ).rejects.toThrow("the connection closed");
    expect(commands.at(-1)).toContain(`rm -rf ${directory}.gone`);
  });
});

describe("what runs before a package's own code", () => {
  const install = (beforeInstall: () => Promise<void>) => {
    const { commands, session, store } = setup();
    store.readManifest.mockResolvedValue(null as never);
    return {
      commands,
      done: installThemeDependencies(
        session as unknown as SandboxDependencySession,
        { installKey, root, installManifest: "{}", lockfile: "{}" },
        { install: true, link: false, addLog: () => undefined, beforeInstall },
      ),
    };
  };
  const npm = (commands: string[]) =>
    commands.filter((command) => command.includes("npm ci"));

  it("is awaited before npm ci", async () => {
    let before = -1;
    const run = install(async () => {
      before = npm(run.commands).length;
    });
    await run.done;
    expect(before).toBe(0);
    expect(npm(run.commands)).toHaveLength(1);
  });

  it("stops the install where it fails", async () => {
    const run = install(async () => {
      throw new Error("not sealed");
    });
    await expect(run.done).rejects.toThrow("not sealed");
    expect(npm(run.commands)).toHaveLength(0);
  });
});
