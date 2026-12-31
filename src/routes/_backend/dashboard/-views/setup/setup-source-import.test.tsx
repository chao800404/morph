import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const choose = async (files: Record<string, string>) => {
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
    data: { framework: null, astroAvailable: true },
  });
  calls.record.mockResolvedValue({ success: true, data: {} });
  calls.commit.mockResolvedValue({ success: true, data: {} });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SetupSourceImport
        imported={null}
        onImported={onImported}
        onStatus={onStatus}
      />
    </QueryClientProvider>,
  );
});
afterEach(cleanup);

it("records an Astro site as Astro, then uploads it, only when asked", async () => {
  await choose(ASTRO);
  await screen.findByText("Astro site found");
  expect(onStatus).toHaveBeenLastCalledWith("ready");
  expect(calls.record).not.toHaveBeenCalled();
  expect(calls.commit).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Upload" }));
  await vi.waitFor(() =>
    expect(onImported).toHaveBeenCalledWith({
      fileCount: 3,
      framework: "astro",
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
  await screen.findByText("TanStack Start site found");
  fireEvent.click(screen.getByRole("button", { name: "Upload" }));
  await vi.waitFor(() => expect(onImported).toHaveBeenCalled());
  expect(calls.record).not.toHaveBeenCalled();
});

it("refuses a site in another framework, and says which ones work", async () => {
  await choose({ "package.json": '{"dependencies":{"next":"16.0.0"}}' });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Morph supports Astro and TanStack Start sites",
  );
  expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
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
  fireEvent.click(await screen.findByRole("button", { name: "Upload" }));
  expect((await screen.findByRole("alert")).textContent).toContain("No theme");
  expect(calls.commit).not.toHaveBeenCalled();
});
