// @vitest-environment node
/**
 * The content ticket of a Live Preview on the real D1 engine (Miniflare),
 * and the editor's own last sync an admin save's warm is gated on
 * (preview-content-warm.ts): only a ticket the editor takes moves it, and a
 * stop clears it, while the ticket order itself never goes back.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { storefrontPreviewContentTicketDal as dal } from "./storefront-preview-content-ticket.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-preview-content-ticket");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();

let scope = { storefrontId: "", themeId: "", previewId: "" };

beforeEach(async () => {
  scope = {
    storefrontId: randomUUID(),
    themeId: randomUUID(),
    previewId: randomUUID(),
  };
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?4, ?4)`,
    scope.storefrontId,
    `channel-${scope.storefrontId}`,
    scope.themeId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, source_generation, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 1, ?3, ?3)`,
    scope.themeId,
    scope.storefrontId,
    NOW,
  );
});

/** Sets the recorded editor sync back in time, as if it were long ago. */
const age = (at: string) =>
  run(
    "UPDATE storefront_theme_preview_content_tickets SET editor_synced_at = ?1 WHERE preview_id = ?2",
    at,
    scope.previewId,
  );

describe("the editor's last sync of a Live Preview", () => {
  it("is null for a preview that never took a ticket", async () => {
    expect(await dal.lastEditorSyncAt(scope.previewId)).toBeNull();
  });

  it("is recorded by a ticket the editor takes, first and later", async () => {
    expect(await dal.next(scope)).toBe(1);
    const first = await dal.lastEditorSyncAt(scope.previewId);
    expect(first).toEqual(expect.any(String));
    await age(NOW);
    expect(await dal.next(scope, { by: "editor" })).toBe(2);
    expect(await dal.lastEditorSyncAt(scope.previewId)).not.toBe(NOW);
  });

  it("is not moved by a ticket a warm takes, though the ticket order is shared", async () => {
    expect(await dal.next(scope)).toBe(1);
    await age(NOW);
    expect(await dal.next(scope, { by: "warm" })).toBe(2);
    expect(await dal.next(scope, { by: "warm" })).toBe(3);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toBe(NOW);
  });

  it("is not recorded by a warm's ticket on a preview that had none", async () => {
    expect(await dal.next(scope, { by: "warm" })).toBe(1);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toBeNull();
  });

  it("is cleared by a stop, keeping the ticket, until the editor takes one again", async () => {
    await dal.next(scope);
    await dal.next(scope);
    await dal.forgetEditorSync(scope.previewId);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toBeNull();
    // A warm after the stop records nothing either.
    expect(await dal.next(scope, { by: "warm" })).toBe(3);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toBeNull();
    // The order of tickets never goes back.
    expect(await dal.next(scope)).toBe(4);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toEqual(
      expect.any(String),
    );
  });

  it("forgets only the preview named", async () => {
    const other = { ...scope, previewId: randomUUID() };
    await dal.next(scope);
    await dal.next(other);
    await dal.forgetEditorSync(other.previewId);
    expect(await dal.lastEditorSyncAt(scope.previewId)).toEqual(
      expect.any(String),
    );
    expect(await dal.lastEditorSyncAt(other.previewId)).toBeNull();
  });
});
