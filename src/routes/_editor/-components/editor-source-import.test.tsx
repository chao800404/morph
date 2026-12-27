import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EditorSourceImport } from "./editor-source-import";
const mocks = vi.hoisted(() => ({
  commit: vi.fn(async () => ({
    success: false,
    message: "The workspace changed",
  })),
}));
vi.mock("@/server/storefront/source-import.serverFn", () => ({
  importThemeSource: mocks.commit,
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
    data: {
      storefrontId: "s",
      themeId: "t",
      expectedSourceGeneration: 8,
      files: [{ path: "new.ts", content: "a" }],
    },
  });
});
it("after a failed commit, asks for a fresh dry-run and uploads only bytes the server lacks", async () => {
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", png)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const held = new Set<string>();
  const ops: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const op = new URL(url, "http://cms.test").searchParams.get("op")!;
      ops.push(op);
      if (op === "missing") {
        const { digests } = JSON.parse(init.body as string) as {
          digests: string[];
        };
        return Response.json({
          data: { missing: digests.filter((d) => !held.has(d)) },
        });
      }
      held.add(digest);
      return Response.json({ data: { digest } });
    }),
  );
  mocks.commit.mockClear();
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
  fireEvent.click(
    screen.getByRole("button", { name: "Replace the workspace" }),
  );
  await screen.findByText("The workspace changed");
  expect(ops).toEqual(["missing", "stage-import"]);
  // The plan is gone: the stale generation needs a new dry-run to confirm.
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Replace the workspace",
    }).disabled,
  ).toBe(true);
  choose();
  await screen.findByText("Replaced 1 file");
  fireEvent.click(
    screen.getByRole("button", { name: "Replace the workspace" }),
  );
  await vi.waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(2));
  expect(ops).toEqual(["missing", "stage-import", "missing"]);
  expect(mocks.commit).toHaveBeenLastCalledWith({
    data: expect.objectContaining({
      files: expect.arrayContaining([{ path: "public/a.png", digest }]),
    }),
  });
  vi.unstubAllGlobals();
});

it("reviews all issues and requires a separate replacement after safe repair", async () => {
  const zip = new JSZip();
  for (const name of ["a", "b"])
    zip.file(
      "root/public/" + name + ".svg",
      '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
    );
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  mocks.commit.mockClear();
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  const fix = await screen.findByRole("button", {
    name: "Fix all safe issues",
  });
  screen.getByText("public/a.svg");
  screen.getByText("public/b.svg");
  const replace = screen.getByRole("button", { name: "Replace the workspace" });
  expect(replace.hasAttribute("disabled")).toBe(true);
  fireEvent.click(fix);
  await screen.findByText("Replaced 0 files");
  expect(replace.hasAttribute("disabled")).toBe(false);
  expect(mocks.commit).not.toHaveBeenCalled();
});

it("spills large text sets into utf8-blob via stage-text and keeps directory exclusion strictly opt-in", async () => {
  const held = new Set<string>();
  const ops: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const parsed = new URL(url, "http://cms.test");
      const op = parsed.searchParams.get("op")!;
      ops.push(op);
      if (op === "missing") {
        const { digests } = JSON.parse(init.body as string) as {
          digests: string[];
        };
        return Response.json({
          data: { missing: digests.filter((d) => !held.has(d)) },
        });
      }
      const buf = new Uint8Array(init.body as ArrayBuffer | Uint8Array);
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", buf)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      held.add(digest);
      return Response.json({ data: { digest } });
    }),
  );
  mocks.commit.mockClear();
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
  await screen.findByText("Import 10 files, 8,422,400 bytes");
  // Nothing excluded by default.
  const checkbox = screen.getByLabelText("Exclude docs/reviews/") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  await screen.findByText(/Excluded by you 1 file/i);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(ops[0]).toBe("missing");
  expect(ops.slice(1).every((op) => op === "stage-text")).toBe(true);
  expect(mocks.commit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      files: expect.arrayContaining([
        expect.objectContaining({
          encoding: "utf8-blob",
          digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      ]),
    }),
  });
  vi.unstubAllGlobals();
});

it("keeps the import plan after an interrupted upload so retry resumes via op=missing", async () => {
  const held = new Set<string>();
  const ops: string[] = [];
  let failOnce = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const op = new URL(url, "http://cms.test").searchParams.get("op")!;
      ops.push(op);
      if (op === "missing") {
        const { digests } = JSON.parse(init.body as string) as {
          digests: string[];
        };
        return Response.json({
          data: { missing: digests.filter((d) => !held.has(d)) },
        });
      }
      if (failOnce) {
        failOnce = false;
        return Response.json({ error: "network" }, { status: 500 });
      }
      const buf = new Uint8Array(init.body as ArrayBuffer | Uint8Array);
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", buf)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      held.add(digest);
      return Response.json({ data: { digest } });
    }),
  );
  mocks.commit.mockClear();
  const zip = new JSZip();
  zip.file("root/src/data/big.json", "x".repeat(1024 * 1024 + 10));
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  await screen.findByText(/Large-site storage:/i);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText(/Upload failed/i);
  // Plan stays open so retry does not require re-selecting the ZIP.
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Replace the workspace",
    }).disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(ops).toEqual(["missing", "stage-text", "missing", "stage-text"]);
  vi.unstubAllGlobals();
});

it("sends checked=1 on staging after op=missing and supports safe JS/TS NUL-literal repair", async () => {
  const checkedParams: Array<string | null> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const parsed = new URL(url, "http://cms.test");
      const op = parsed.searchParams.get("op")!;
      if (op === "missing") {
        const { digests } = JSON.parse(init.body as string) as {
          digests: string[];
        };
        return Response.json({ data: { missing: digests } });
      }
      checkedParams.push(parsed.searchParams.get("checked"));
      const buf = new Uint8Array(init.body as ArrayBuffer | Uint8Array);
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", buf)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      return Response.json({ data: { digest } });
    }),
  );
  mocks.commit.mockClear();
  const zip = new JSZip();
  zip.file("root/src/lib/keys.ts", 'export const sep = "a\0b";\n');
  zip.file("root/src/data/big.json", "z".repeat(1024 * 1024 + 5));
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Import site source" }));
  fireEvent.change(screen.getByLabelText("Choose a ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  const fix = await screen.findByRole("button", { name: "Fix all safe issues" });
  screen.getByText(/Replace 1 literal NUL byte in string literals/i);
  fireEvent.click(fix);
  await screen.findByText(/Large-site storage:/i);
  fireEvent.click(screen.getByRole("button", { name: "Replace the workspace" }));
  await screen.findByText("The workspace changed");
  expect(checkedParams).toEqual(["1"]);
  expect(mocks.commit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      files: expect.arrayContaining([
        { path: "src/lib/keys.ts", content: 'export const sep = "a\\u0000b";\n' },
      ]),
    }),
  });
  vi.unstubAllGlobals();
});
