import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EditorSourceImport } from "./editor-source-import";
import { STAGED_BATCH_STREAM_FILE_THRESHOLD_BYTES } from "@/lib/storefront/source-import-client-plan";

const mocks = vi.hoisted(() => ({
  commit: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    success: false,
    message: "The workspace changed",
  })),
  commitStaged: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    success: false,
    message: "The workspace changed",
  })),
  checkStatus: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    success: true,
    data: { status: "not-committed", sourceGeneration: 8 },
  })),
}));

vi.mock("@/server/storefront/source-import.serverFn", () => ({
  importThemeSource: mocks.commit,
  importStagedThemeSource: mocks.commitStaged,
  checkStagedImportCommitStatus: mocks.checkStatus,
}));

vi.mock("@/server/storefront/storefront-theme-files.serverFn", () => ({
  listStorefrontThemeFiles: async () => ({
    success: true,
    data: {
      files: [{ path: "new.ts" }, { path: "old.ts" }],
      binaryFiles: [],
      sourceGeneration: 8,
    },
  }),
}));

beforeEach(() => {
  mocks.commit.mockClear();
  mocks.commit.mockResolvedValue({
    success: false,
    message: "The workspace changed",
  });
  mocks.commitStaged.mockClear();
  mocks.commitStaged.mockResolvedValue({
    success: false,
    message: "The workspace changed",
  });
  mocks.checkStatus.mockClear();
  mocks.checkStatus.mockResolvedValue({
    success: true,
    data: { status: "not-committed", sourceGeneration: 8 },
  });
  vi.unstubAllGlobals();
});

async function shaHex(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function makeFakeBatchFetch(opts?: {
  held?: Set<string>;
  failBatchOnce?: string;
  ops?: string[];
  checkedParams?: Array<string | null>;
  batchBodies?: Array<{ batchId: string; items: Array<Record<string, unknown>> }>;
}) {
  const held = opts?.held ?? new Set<string>();
  const ops = opts?.ops ?? [];
  const checkedParams = opts?.checkedParams ?? [];
  const batchBodies = opts?.batchBodies ?? [];
  let failedOnce = false;
  return vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url, "http://cms.test");
    const op = parsed.searchParams.get("op")!;
    ops.push(op);
    if (op === "missing") {
      const { digests } = JSON.parse(init.body as string) as { digests: string[] };
      return Response.json({
        data: { missing: digests.filter((d) => !held.has(d)) },
      });
    }
    if (op === "stage-batch") {
      const body = JSON.parse(init.body as string) as {
        batchId: string;
        items: Array<Record<string, unknown>>;
      };
      batchBodies.push(body);
      if (opts?.failBatchOnce === body.batchId && !failedOnce) {
        failedOnce = true;
        return Response.json({ error: "network", message: "boom" }, { status: 500 });
      }
      const receiptDigest = await shaHex(new TextEncoder().encode(JSON.stringify(body)));
      return Response.json({ data: { batchId: body.batchId, receiptDigest } });
    }
    checkedParams.push(parsed.searchParams.get("checked"));
    const buf = new Uint8Array(init.body as ArrayBuffer | Uint8Array);
    const digest = await shaHex(buf);
    held.add(digest);
    return Response.json({ data: { digest } });
  });
}

it("shows the changes before committing and sends only the confirmed generation and source", async () => {
  const zip = new JSZip();
  for (const path of ["new.ts", ".env.production", ".dev.vars"])
    zip.file("folder/" + path, "a");
  zip.file("folder/.github/assets/demo.webp", new Uint8Array([255]));
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  await screen.findByText("Skipped 3 files");
  expect(
    screen.getByText("folder/.github/assets/demo.webp").closest("details")
      ?.open,
  ).toBe(true);
  screen.getByText("Replaced 1 file");
  screen.getByText("Removed 1 file");
  expect(mocks.commit).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Replace the workspace" }),
  );
  await screen.findByText("The workspace changed");
  expect(mocks.commit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      storefrontId: "s",
      themeId: "t",
      expectedSourceGeneration: 8,
      files: [{ path: "new.ts", content: "a" }],
    }),
  });
});

it("after a failed commit, asks for a fresh dry-run and uploads only bytes the server lacks", async () => {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  const digest = await shaHex(png);
  const ops: string[] = [];
  vi.stubGlobal("fetch", makeFakeBatchFetch({ ops }));
  const zip = new JSZip();
  zip.file("site/new.ts", "a");
  zip.file("site/public/a.png", png);
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  const choose = () =>
    fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
      target: { files: [{ arrayBuffer: async () => bytes }] },
    });
  choose();
  await screen.findByText("Replaced 1 file");
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(ops).toEqual(["missing", "stage-import"]);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Replace the workspace",
    }).disabled,
  ).toBe(true);
  choose();
  await screen.findByText("Replaced 1 file");
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await vi.waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(2));
  expect(ops).toEqual(["missing", "stage-import", "missing"]);
  expect(mocks.commit).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      files: expect.arrayContaining([{ path: "public/a.png", digest }]),
    }),
  });
});

it("fixes standard SVG declarations unasked, names the files, and still waits for the replacement", async () => {
  const zip = new JSZip();
  for (const name of ["a", "b"])
    zip.file(
      "root/public/" + name + ".svg",
      '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
    );
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  await screen.findByText("Replaced 0 files");
  screen.getByText("Fixed 2 files in the import copy");
  screen.getByText("public/a.svg");
  screen.getByText("public/b.svg");
  expect(
    screen.queryByRole("button", { name: "Fix all safe issues" }),
  ).toBeNull();
  const replace = screen.getByRole("button", { name: "Replace the workspace" });
  expect(replace.hasAttribute("disabled")).toBe(false);
  expect(mocks.commit).not.toHaveBeenCalled();
});

it("routes large text sets through staged batches and keeps directory exclusion strictly opt-in", async () => {
  const ops: string[] = [];
  const batchBodies: Array<{ batchId: string; items: Array<Record<string, unknown>> }> = [];
  vi.stubGlobal("fetch", makeFakeBatchFetch({ ops, batchBodies }));
  const zip = new JSZip();
  const chunk = "a".repeat(905 * 1024);
  for (let i = 0; i < 9; i += 1) {
    zip.file(`root/docs/chunk-${String(i).padStart(2, "0")}.json`, chunk);
  }
  zip.file("root/docs/reviews/live.json", "b".repeat(80 * 1024));
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  await screen.findByText(/Large-site storage:/i);
  await screen.findByText(/Transfer mode: staged batch upload/i);
  await screen.findByText("Import 10 files, 8,422,400 bytes");
  const checkbox = screen.getByLabelText("Exclude docs/reviews/") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  await screen.findByText(/Excluded by you 1 file/i);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(ops[0]).toBe("missing");
  expect(ops.slice(1).every((op) => op === "stage-batch")).toBe(true);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.commitStaged).toHaveBeenCalledWith({
    data: expect.objectContaining({
      storefrontId: "s",
      themeId: "t",
      expectedSourceGeneration: 8,
      batchIds: batchBodies.map((b) => b.batchId),
    }),
  });
  expect(
    batchBodies.some((b) =>
      b.items.some((item) => item.kind === "utf8-blob"),
    ),
  ).toBe(true);
});

it("streams legal files > 2.8 MiB via stage-text with checked=1 and references digests in stage-batch", async () => {
  const ops: string[] = [];
  const checkedParams: Array<string | null> = [];
  const batchBodies: Array<{ batchId: string; items: Array<Record<string, unknown>> }> = [];
  vi.stubGlobal("fetch", makeFakeBatchFetch({ ops, checkedParams, batchBodies }));
  const zip = new JSZip();
  zip.file("root/src/data/big.json", "z".repeat(STAGED_BATCH_STREAM_FILE_THRESHOLD_BYTES + 2048));
  zip.file("root/src/lib/keys.ts", 'export const sep = "a\0b";\n');
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  // Since commit 496457e9, genuine sparse-NUL UTF-8 source files are preserved
  // losslessly via R2 utf8-blob (no byte rewriting or "Fix all safe issues" prompt);
  // small ones ride inline as bytesBase64 inside stage-batch without an extra upload.
  await screen.findByText(/Large-site storage:/i);
  expect(screen.queryByRole("button", { name: "Fix all safe issues" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(ops).toEqual(["missing", "stage-text", "stage-batch"]);
  expect(checkedParams).toEqual(["1"]);
  expect(batchBodies[0]!.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "utf8-blob", path: "src/data/big.json", digest: expect.stringMatching(/^[a-f0-9]{64}$/) }),
      expect.objectContaining({
        kind: "utf8-blob",
        path: "src/lib/keys.ts",
        bytesBase64: Buffer.from('export const sep = "a\0b";\n', "utf8").toString("base64"),
      }),
    ]),
  );
  expect(mocks.commitStaged).toHaveBeenCalledTimes(1);
});

it("switches folder imports > 500 files to staged-batch, resumes after mid-batch failure, and checks lost commit status", async () => {
  const ops: string[] = [];
  const batchBodies: Array<{ batchId: string; items: Array<Record<string, unknown>> }> = [];
  vi.stubGlobal(
    "fetch",
    makeFakeBatchFetch({ ops, batchBodies, failBatchOnce: "b-001" }),
  );
  const enc = new TextEncoder();
  const folderFiles = Array.from({ length: 501 }, (_, i) => {
    const body = enc.encode(`export const v${i} = ${i};\n`);
    return {
      name: `f-${i}.ts`,
      webkitRelativePath: `site/src/f-${String(i).padStart(4, "0")}.ts`,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
  });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a folder"), {
    target: { files: folderFiles },
  });
  await screen.findByText(/Transfer mode: staged batch upload/i);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText(/Failed on batch 2 \/ 3 \(b-001\)/i);
  expect(mocks.commitStaged).not.toHaveBeenCalled();

  // Simulate lost commit response where server actually succeeded!
  const reload = vi.fn();
  Object.defineProperty(window, "location", {
    value: { ...window.location, reload },
    configurable: true,
  });
  mocks.commitStaged.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  mocks.checkStatus.mockResolvedValueOnce({
    success: true,
    data: { status: "committed", sourceGeneration: 9, revisionNumber: 4 },
  });

  const beforeResumeCount = batchBodies.length;
  fireEvent.click(screen.getByRole("button", { name: "Resume import" }));
  await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  // Only b-001 and b-002 were re-sent; b-000 was skipped!
  const resent = batchBodies.slice(beforeResumeCount).map((b) => b.batchId);
  expect(resent).toEqual(["b-001", "b-002"]);
  expect(mocks.commitStaged).toHaveBeenCalledTimes(1);
  expect(mocks.checkStatus).toHaveBeenCalledTimes(1);
});

it("refuses >1.9 MB manifest pre-upload with zero stage-batch or commit requests", async () => {
  const ops: string[] = [];
  vi.stubGlobal("fetch", makeFakeBatchFetch({ ops }));
  const enc = new TextEncoder();
  const folderFiles = Array.from({ length: 10_000 }, (_, i) => {
    const body = enc.encode("{}");
    return {
      name: `item-${i}.json`,
      webkitRelativePath: `site/src/data/items/item-${String(i).padStart(4, "0")}.json`,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
  });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a folder"), {
    target: { files: folderFiles },
  });
  await screen.findByText(/exceeds the safe D1 limit/i);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Replace the workspace",
    }).disabled,
  ).toBe(true);
  expect(ops).toEqual([]);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.commitStaged).not.toHaveBeenCalled();
});
