// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD_PREVIEW_PULL_AT_ONCE,
  BUILD_PREVIEW_PULL_SCRIPT,
  type BuildPreviewPullList,
} from "./build-preview-pull";

/**
 * The script a Build Preview container fetches its own static files with, run
 * as it is there: a Node process, a list, and the address its outbound policy
 * answers.
 */
const files = new Map<string, Buffer>();
let directory: string;
let server: Server;
let answer: (path: string, response: ServerResponse) => void;

const serve = (path: string, response: ServerResponse) => {
  const bytes = files.get(path);
  if (!bytes) response.writeHead(403).end("refused");
  else response.writeHead(200).end(bytes);
};

beforeEach(async () => {
  files.clear();
  answer = serve;
  directory = await mkdtemp(join(tmpdir(), "bp-pull-"));
  server = createServer((request, response) => {
    const url = new URL(request.url!, "http://x");
    if (url.pathname !== "/_morph/file") response.writeHead(404).end();
    else answer(url.searchParams.get("path")!, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(directory, { recursive: true, force: true });
});

const recorded = (path: string, content: string | Buffer) => {
  const bytes = Buffer.from(content);
  files.set(path, bytes);
  return {
    path,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

async function pull(list: BuildPreviewPullList["files"]) {
  const root = join(directory, "client");
  for (const file of list) {
    await mkdir(dirname(join(root, file.path)), { recursive: true });
  }
  const script = join(directory, "pull.mjs");
  const listed = join(directory, "files.json");
  await writeFile(script, BUILD_PREVIEW_PULL_SCRIPT);
  const { port } = server.address() as AddressInfo;
  await writeFile(
    listed,
    JSON.stringify({ origin: `http://127.0.0.1:${port}`, root, files: list }),
  );
  return new Promise<{ code: number; stderr: string }>((done) =>
    execFile(process.execPath, [script, listed], (error, _out, stderr) =>
      done({ code: error ? Number(error.code) : 0, stderr }),
    ),
  );
}

describe("a Build Preview container fetching its static files", () => {
  it("writes each file where the build has it, many at once", async () => {
    let open = 0;
    let most = 0;
    answer = (path, response) => {
      open += 1;
      most = Math.max(most, open);
      setTimeout(() => {
        open -= 1;
        serve(path, response);
      }, 20);
    };
    const list = [
      recorded("/works/\u6848\u4f8b\u4e8c/index.html", "<p>\u4e8c</p>"),
      recorded("/empty.txt", ""),
      recorded("/big.bin", Buffer.alloc(3_000_000, 7)),
      ...Array.from({ length: 60 }, (_, i) => recorded(`/img/${i}`, `${i}`)),
    ];
    expect(await pull(list)).toEqual({ code: 0, stderr: "" });
    for (const file of list) {
      expect(
        (await readFile(join(directory, "client", file.path))).equals(
          files.get(file.path)!,
        ),
        file.path,
      ).toBe(true);
    }
    expect(most).toBeGreaterThan(4);
    expect(most).toBeLessThanOrEqual(BUILD_PREVIEW_PULL_AT_ONCE);
  });

  it("asks again when a file arrives broken or cut short", async () => {
    const list = [
      recorded("/a.css", "body{}"),
      recorded("/b.js", "let b = 1;"),
    ];
    const asked = new Map<string, number>();
    answer = (path, response) => {
      const times = (asked.get(path) ?? 0) + 1;
      asked.set(path, times);
      if (times > 1) return serve(path, response);
      if (path === "/a.css") response.writeHead(200).end("body{x}");
      else {
        response.writeHead(200, { "content-length": "10" });
        response.write("let");
        setTimeout(() => response.destroy(), 5);
      }
    };
    expect(await pull(list)).toEqual({ code: 0, stderr: "" });
    expect([...asked.values()]).toEqual([2, 2]);
    expect(await readFile(join(directory, "client/a.css"), "utf8")).toBe(
      "body{}",
    );
  });

  it("fails, naming the file, when its bytes are never the build's", async () => {
    const list = [recorded("/a.css", "body{}")];
    answer = (_path, response) => void response.writeHead(200).end("other!");
    const { code, stderr } = await pull(list);
    expect(code).toBe(1);
    expect(stderr).toContain("ARTIFACT_INTEGRITY: /a.css");
  });

  it("does not ask again for what was refused, and says why", async () => {
    let asked = 0;
    answer = (_path, response) => {
      asked += 1;
      response.writeHead(409).end("ARTIFACT_UNREADABLE");
    };
    const { code, stderr } = await pull([recorded("/gone.css", "x")]);
    expect(code).toBe(1);
    expect(asked).toBe(1);
    expect(stderr).toContain("ARTIFACT_UNREADABLE: /gone.css");
  });
});
