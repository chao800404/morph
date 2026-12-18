import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EditorSourceImport } from "./editor-source-import";
const mocks = vi.hoisted(() => ({
  commit: vi.fn(async () => ({ success: false, message: "工作區已變更" })),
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
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  render(<EditorSourceImport storefrontId="s" themeId="t" disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "匯入網站原始碼" }));
  fireEvent.change(screen.getByLabelText("選擇 ZIP"), {
    target: { files: [{ arrayBuffer: async () => bytes }] },
  });
  await screen.findByText("略過 2 個檔案");
  screen.getByText("取代 1 個檔案");
  screen.getByText("移除 1 個檔案");
  expect(mocks.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "確認取代工作區" }));
  await screen.findByText("工作區已變更");
  expect(mocks.commit).toHaveBeenCalledWith({
    data: {
      storefrontId: "s",
      themeId: "t",
      expectedSourceGeneration: 8,
      files: [{ path: "new.ts", content: "a" }],
    },
  });
});
