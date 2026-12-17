import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  EditorSiteMigrationConfirm,
  siteMigrationConfirmRequest,
} from "./editor-site-migration-confirm";

const TOKEN = "a".repeat(64);
const refused = {
  success: false,
  error: "SITE_MIGRATION_CONFIRM_REQUIRED",
  message: "This publish runs migrations that drop or rename data.",
  details: {
    kind: "site-migration",
    code: "SITE_MIGRATION_CONFIRM_REQUIRED",
    confirmToken: TOKEN,
    destructive: [
      {
        bindingName: "AUTH_DB",
        file: "migrations/0003_drop.sql",
        statements: [{ keyword: "DROP", statement: "DROP TABLE legacy" }],
      },
    ],
  },
};

describe("siteMigrationConfirmRequest", () => {
  it("reads a confirmation request", () => {
    expect(siteMigrationConfirmRequest(refused)).toMatchObject({
      confirmToken: TOKEN,
      destructive: [{ file: "migrations/0003_drop.sql" }],
    });
  });

  it("is null for any other failure", () => {
    expect(
      siteMigrationConfirmRequest({ ...refused, error: "SITE_MIGRATION_APPLY_FAILED" }),
    ).toBeNull();
    expect(
      siteMigrationConfirmRequest({ ...refused, details: { kind: "other" } }),
    ).toBeNull();
  });
});

describe("EditorSiteMigrationConfirm", () => {
  it("lists each destructive statement and confirms with the token", () => {
    const onConfirm = vi.fn();
    render(
      <EditorSiteMigrationConfirm
        request={siteMigrationConfirmRequest(refused)}
        onOpenChange={() => {}}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByText("DROP TABLE legacy")).toBeTruthy();
    expect(screen.getByText(/migrations\/0003_drop\.sql/)).toBeTruthy();
    screen.getByRole("button", { name: "Apply and publish" }).click();
    expect(onConfirm).toHaveBeenCalledWith(TOKEN);
  });
});
