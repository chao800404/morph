import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import JSZip from "jszip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  target: vi.fn(),
  record: vi.fn(),
  commit: vi.fn(),
}));
vi.mock("@/server/storefront/source-import.serverFn", () => ({
  readImportTarget: calls.target,
  importThemeSource: calls.commit,
  importStagedThemeSource: vi.fn(),
  checkStagedImportCommitStatus: vi.fn(),
}));
vi.mock("@/server/storefront/storefront-theme-preview-server.serverFn", () => ({
  setThemeFramework: calls.record,
}));
vi.mock("@/server/storefront/storefront-theme-files.serverFn", () => ({
  listStorefrontThemeFiles: async () => ({
    success: true,
    data: {
      files: [{ path: "src/starter.tsx" }],
      binaryFiles: [],
      sourceGeneration: 3,
    },
  }),
}));
vi.mock("@queries/storefront.queries", () => ({
  storefrontQueries: {
    detail: () => ({
      queryKey: ["storefront"],
      queryFn: async () => ({
        success: true,
        data: { id: "s1", activeThemeId: "t1" },
      }),
    }),
  },
}));

import SetupSourceImport from "./setup-source-import";

const ASTRO = {
  "astro.config.mjs": "export default {};",
  "package.json": '{"dependencies":{"astro":"7.0.0"}}',
  "src/pages/index.astro": "<h1>Hi</h1>",
};
const onImported = vi.fn();
const onStatus = vi.fn();
const upload: { current: (() => Promise<boolean>) | null } = { current: null };
const send = async () => {
  let done: boolean | undefined;
  await act(async () => {
    done = await upload.current!();
  });
  return done;
};

const choose = async (files: Record<string, string | Uint8Array>) => {
  const zip = new JSZip();
  for (const [path, text] of Object.entries(files)) zip.file(path, text);
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  const file = new File([bytes], "site.zip");
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes });
  fireEvent.change(await screen.findByLabelText("Choose a ZIP"), {
    target: { files: [file] },
  });
};

beforeEach(() => {
  for (const call of Object.values(calls)) call.mockReset();
  onImported.mockReset();
  onStatus.mockReset();
  calls.target.mockResolvedValue({
    success: true,
    data: { framework: null, astroAvailable: true, ownStartPackages: true },
  });
  calls.record.mockResolvedValue({ success: true, data: {} });
  calls.commit.mockResolvedValue({ success: true, data: {} });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SetupSourceImport
        imported={null}
        onImported={onImported}
        onStatus={onStatus}
        upload={upload}
      />
    </QueryClientProvider>,
  );
});
afterEach(cleanup);

it("records an Astro site as Astro, then uploads it, only when asked", async () => {
  await choose(ASTRO);
  await screen.findByText(/^Astro · 3 files · /);
  expect(onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "ready", name: "site.zip" }),
  );
  expect(calls.record).not.toHaveBeenCalled();
  expect(calls.commit).not.toHaveBeenCalled();

  expect(await send()).toBe(true);
  await vi.waitFor(() =>
    expect(onImported).toHaveBeenCalledWith({
      fileCount: 3,
      framework: "astro",
      name: "site.zip",
    }),
  );
  expect(calls.record.mock.invocationCallOrder[0]).toBeLessThan(
    calls.commit.mock.invocationCallOrder[0]!,
  );
  expect(calls.commit.mock.calls[0]![0].data).toMatchObject({
    storefrontId: "s1",
    themeId: "t1",
    expectedSourceGeneration: 3,
  });
});

it("uploads a TanStack Start site without recording anything", async () => {
  await choose({
    "package.json":
      '{"dependencies":{"@tanstack/react-start":"1.0.0","@tanstack/react-router":"1.0.0"}}',
    "src/router.tsx": "export {};",
    "src/routes/__root.tsx": "export {};",
    "src/routes/index.tsx": "export {};",
  });
  await screen.findByText(/^TanStack Start · 4 files · /);
  expect(await send()).toBe(true);
  await vi.waitFor(() => expect(onImported).toHaveBeenCalled());
  expect(calls.record).not.toHaveBeenCalled();
});

it("refuses a site in another framework, and says which ones work", async () => {
  await choose({
    "package.json": '{"dependencies":{"next":"16.0.0"}}',
    // Would be reported on its own, were this a site Morph can run.
    "src/big.ts": "x".repeat(3_000_000),
  });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "another framework: Next.js. Morph supports Astro and TanStack Start sites",
  );
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "blocked" }),
    ),
  );
  expect(await send()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Remove site.zip" }));
  expect(onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "empty" }),
  );
});

it("removes an SVG's standard DOCTYPE without asking, and names the file", async () => {
  await choose({
    ...ASTRO,
    "public/lua.svg":
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.0//EN" "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
  });
  await screen.findByText(/^Astro · 4 files · /);
  expect(screen.queryByText("public/lua.svg")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "1 file fixed in Morph's copy" }),
  );
  expect(screen.getByText("public/lua.svg")).toBeTruthy();
});

it("says at once that a site's Astro is too old, and still lets it in", async () => {
  await choose({
    ...ASTRO,
    "package.json": '{"dependencies":{"astro":"5.0.5"}}',
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { astro: "5.0.5" } },
        "node_modules/astro": {
          version: "5.0.5",
          resolved: "https://registry.npmjs.org/astro/-/astro-5.0.5.tgz",
          integrity: `sha512-${"a".repeat(86)}==`,
        },
      },
    }),
  });
  expect(
    await screen.findByText("Astro 5.0.5 is too old for Morph"),
  ).toBeTruthy();
  expect(onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "ready" }),
  );
});

it("asks before it converts a JPEG saved as .png, and brings that into view", async () => {
  const shown = vi.fn();
  Element.prototype.scrollIntoView = shown;
  // The first bytes of a JPEG, 1 by 1.
  const jpeg = new Uint8Array([
    255, 216, 255, 192, 0, 17, 8, 0, 1, 0, 1, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0,
    255, 217,
  ]);
  await choose({ ...ASTRO, "public/photo.png": jpeg });
  await screen.findByRole("button", { name: "Fix it" });
  expect(screen.getByRole("alert").textContent).toBe(
    "1 file needs a small fix",
  );
  // What it does to the file is there for whoever asks.
  expect(screen.queryByText("public/photo.png")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "What changes" }));
  expect(screen.getByText("public/photo.png")).toBeTruthy();
  expect(shown).toHaveBeenCalled();
  expect(await send()).toBe(false);
});

it("says so before the upload when this deployment has no Astro", async () => {
  calls.target.mockResolvedValue({
    success: true,
    data: { framework: null, astroAvailable: false },
  });
  await choose(ASTRO);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "not available on this deployment",
  );
  expect(calls.record).not.toHaveBeenCalled();
});

it("does not upload when the site cannot be recorded as Astro", async () => {
  calls.record.mockResolvedValue({ success: false, message: "No theme" });
  await choose(ASTRO);
  await screen.findByText(/^Astro · 3 files · /);
  expect(await send()).toBe(false);
  expect((await screen.findByRole("alert")).textContent).toContain("No theme");
  expect(calls.commit).not.toHaveBeenCalled();
});

it("takes one folder or one ZIP, and says so for anything else", async () => {
  const input = await screen.findByLabelText("Choose a folder");
  const at = (path: string) => {
    const file = new File(["{}"], path.split("/").at(-1)!);
    return Object.defineProperty(file, "webkitRelativePath", { value: path });
  };
  for (const files of [
    [new File(["a"], "a.zip"), new File(["b"], "b.zip")],
    [new File(["a"], "a.zip"), at("shop/package.json")],
    [at("one/package.json"), at("two/package.json")],
    [new File(["a"], "photo.jpg")],
  ]) {
    fireEvent.change(input, { target: { files } });
    expect(screen.getByRole("alert").textContent).toBe(
      "Add one project folder or one ZIP.",
    );
  }
  fireEvent.change(input, { target: { files: [at("shop/package.json")] } });
  expect(screen.getByText("shop")).toBeTruthy();
  expect(screen.queryByText("Add one project folder or one ZIP.")).toBeNull();
});
