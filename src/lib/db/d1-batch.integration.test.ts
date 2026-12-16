// @vitest-environment node
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";

import { getDb } from "@/db";
import { productDal } from "@/lib/product/dal/product.dal";
import { regionDal } from "@/lib/region/dal/region.dal";
import { storeCreditDal } from "@/lib/store-credit/dal/store-credit.dal";
import { giftCardDal } from "@/lib/gift-card/dal/gift-card.dal";
import { checkoutDal } from "@/lib/order/dal/checkout.dal";
import { carts, cartLineItems } from "@/db/cart.schema";
import { cartPaymentCollections } from "@/db/link.schema";
import { paymentCollections } from "@/db/payment.schema";

import { batchGuard } from "./batch-guard";

/**
 * Batched writes against the real D1 engine (Miniflare), with every
 * migration applied.
 *
 * Every other DAL test runs on a better-sqlite3 stand-in, and two whole
 * classes of fault passed there while failing in the running app:
 * - a raw `db.run(sql)` statement with bound values inside `db.batch` throws
 *   "Cannot read properties of undefined (reading 'bind')" in drizzle's D1
 *   driver — creating a product failed on every attempt;
 * - `EXISTS (${builder})` renders doubled parentheses, a syntax error in
 *   D1's SQLite — creating a region failed on every attempt;
 * - a unique violation on a column index names the columns, not the index,
 *   so a check for the index name never matched — replaying a store credit
 *   adjustment returned a 500 instead of a conflict.
 * So these run the real DAL code against real D1, and the fake is not in
 * the path.
 */

let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let dir = "";
let d1: D1Database;
const NOW = "2026-01-01T00:00:00.000Z";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "d1-batch-"));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "d1-batch-test",
      compatibility_date: "2025-09-02",
      d1_databases: [
        {
          binding: "DATABASE",
          database_name: "test",
          database_id: "00000000-0000-0000-0000-000000000000",
        },
      ],
    }),
  );
  proxy = await getPlatformProxy({
    configPath: join(dir, "wrangler.json"),
    persist: { path: join(dir, "state") },
  });
  d1 = (proxy.env as { DATABASE: D1Database }).DATABASE;
  const migrations = join(process.cwd(), "drizzle");
  for (const file of readdirSync(migrations)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(join(migrations, file), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) await d1.prepare(statement.trim()).run();
    }
  }
  // What the application's code reads through getDb().
  (env as unknown as { DATABASE: D1Database }).DATABASE = d1;
}, 120_000);

afterAll(async () => {
  await proxy?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const count = async (query: string, ...values: unknown[]) =>
  (await d1
    .prepare(query)
    .bind(...values)
    .first<{ n: number }>())!.n;

describe("gift card issuance in real D1", () => {
  const input = (id: string, code: string) => ({
    id,
    code,
    codeHash: `hash-${code}`,
    currencyCode: "usd",
    amount: 2500,
    expiresAt: null,
    note: null,
    createdBy: "admin",
    now: NOW,
  });

  it("creates the card, backing account and ledger together", async () => {
    expect(await giftCardDal.create(input("issued-card", "GIFT-ISSUED"))).toBe(
      "created",
    );
    expect(
      await count(
        "SELECT count(*) AS n FROM gift_cards WHERE id = ?",
        "issued-card",
      ),
    ).toBe(1);
    expect(
      await d1
        .prepare("SELECT balance FROM store_credit_accounts WHERE id = ?")
        .bind("issued-card")
        .first(),
    ).toEqual({ balance: 2500 });
    expect(
      await count(
        "SELECT count(*) AS n FROM store_credit_transactions WHERE account_id = ?",
        "issued-card",
      ),
    ).toBe(1);
    expect(
      await giftCardDal.setStatus({
        id: "issued-card",
        status: "disabled",
        updatedBy: "admin",
        now: "2026-01-02T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      await d1
        .prepare("SELECT status FROM gift_cards WHERE id = ?")
        .bind("issued-card")
        .first(),
    ).toEqual({ status: "disabled" });
    expect(
      await d1
        .prepare("SELECT status FROM store_credit_accounts WHERE id = ?")
        .bind("issued-card")
        .first(),
    ).toEqual({ status: "disabled" });
  });

  it("reports duplicate codes without leaving a partial account", async () => {
    await giftCardDal.create(input("first-code", "GIFT-DUPLICATE"));
    expect(
      await giftCardDal.create(input("second-code", "GIFT-DUPLICATE")),
    ).toBe("duplicate-code");
    expect(
      await count(
        "SELECT count(*) AS n FROM store_credit_accounts WHERE id = ?",
        "second-code",
      ),
    ).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM store_credit_transactions WHERE account_id = ?",
        "second-code",
      ),
    ).toBe(0);
  });
});

describe("gift card checkout in real D1", () => {
  async function cart(
    id: string,
    quantity: number,
    value = 2500,
    authorized = true,
  ) {
    const db = await getDb();
    await db
      .insert(carts)
      .values({
      id,
      salesChannelId: "gift-channel",
      regionId: "gift-region",
        email: "buyer@example.com",
        currencyCode: "usd",
        createdAt: NOW,
        updatedAt: NOW,
      });
    await db
      .insert(cartLineItems)
      .values({
        id: `${id}-line`,
        cartId: id,
        title: "Gift card",
        quantity,
        unitPrice: value,
        isGiftcard: true,
        isDiscountable: false,
        requiresShipping: false,
        createdAt: NOW,
        updatedAt: NOW,
      });
    await db
      .insert(paymentCollections)
      .values({
        id: `${id}-payment`,
        amount: quantity * value,
        authorizedAmount: authorized ? quantity * value : 0,
        currencyCode: "usd",
        createdAt: NOW,
        updatedAt: NOW,
      });
    await db
      .insert(cartPaymentCollections)
      .values({
        cartId: id,
        paymentCollectionId: `${id}-payment`,
        createdAt: NOW,
        updatedAt: NOW,
      });
  }

  it("issues one card per unit and replaying checkout does not issue more", async () => {
    await cart("gift-checkout", 2);
    const result = await checkoutDal.complete("gift-checkout", "gift-channel");
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.reason);
    const cards = await giftCardDal.listForOrder(result.orderId);
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((card) => card.code)).size).toBe(2);
    expect(
      cards.every((card) => card.value === 2500 && card.currencyCode === "usd"),
    ).toBe(true);
    expect(
      await count(
        "SELECT count(*) AS n FROM store_credit_transactions WHERE reference_id = ? AND reference = 'gift_card_issue'",
        result.orderId,
      ),
    ).toBe(2);
    expect(await checkoutDal.complete("gift-checkout", "gift-channel")).toEqual(
      result,
    );
    expect(await giftCardDal.listForOrder(result.orderId)).toHaveLength(2);
  });

  it("does not issue cards without authorized payment or above the unit limit", async () => {
    await cart("gift-unpaid", 1, 2500, false);
    expect(await checkoutDal.complete("gift-unpaid", "gift-channel")).toEqual({
      success: false,
      reason: "PAYMENT_REQUIRED",
    });
    await cart("gift-limit", 51);
    expect(await checkoutDal.complete("gift-limit", "gift-channel")).toEqual({
      success: false,
      reason: "GIFT_CARD_LIMIT",
    });
    expect(
      await count(
        "SELECT count(*) AS n FROM order_carts WHERE cart_id IN ('gift-unpaid', 'gift-limit')",
      ),
    ).toBe(0);
  });

  it("rolls the order back if issuing its gift card fails", async () => {
    await cart("gift-rollback", 1, 333);
    await d1
      .prepare(
        "CREATE TRIGGER refuse_fixture_card BEFORE INSERT ON gift_cards WHEN NEW.value = 333 BEGIN SELECT RAISE(ABORT, 'fixture issue failure'); END",
      )
      .run();
    try {
      await expect(
        checkoutDal.complete("gift-rollback", "gift-channel"),
      ).rejects.toThrow("fixture issue failure");
      expect(
        await count(
          "SELECT count(*) AS n FROM order_carts WHERE cart_id = 'gift-rollback'",
        ),
      ).toBe(0);
      expect(
        await count(
          "SELECT count(*) AS n FROM store_credit_accounts WHERE balance = 333",
        ),
      ).toBe(0);
      expect(
        await d1
          .prepare("SELECT completed_at FROM carts WHERE id = 'gift-rollback'")
          .first(),
      ).toEqual({ completed_at: null });
    } finally {
      await d1.prepare("DROP TRIGGER refuse_fixture_card").run();
    }
  });
});

describe("batchGuard in a real D1 batch", () => {
  const gate = sqliteTable("batch_guard_gate", { id: text("id").primaryKey() });
  const rows = sqliteTable("batch_guard_rows", { id: text("id").primaryKey() });

  beforeAll(async () => {
    await d1.exec("CREATE TABLE batch_guard_gate (id TEXT PRIMARY KEY)");
    await d1.exec("CREATE TABLE batch_guard_rows (id TEXT PRIMARY KEY)");
    await d1.exec("INSERT INTO batch_guard_gate (id) VALUES ('open')");
  });

  // Bound values, and a query builder inside EXISTS: both shapes that broke.
  // Synchronous on purpose: awaiting a drizzle builder executes it.
  const open = (db: Awaited<ReturnType<typeof getDb>>, id: string) => {
    const opened = db
      .select({ id: gate.id })
      .from(gate)
      .where(sql`${gate.id} = ${id}`);
    return batchGuard(db, sql`EXISTS ${opened}`);
  };

  it("lets the batch commit when the condition holds", async () => {
    const db = await getDb();
    await db.batch([open(db, "open"), db.insert(rows).values({ id: "a" })]);
    expect(
      await count("SELECT count(*) AS n FROM batch_guard_rows WHERE id = 'a'"),
    ).toBe(1);
  });

  it("rolls the whole batch back when it does not", async () => {
    const db = await getDb();
    await expect(
      db.batch([open(db, "closed"), db.insert(rows).values({ id: "b" })]),
    ).rejects.toThrow("malformed JSON");
    expect(
      await count("SELECT count(*) AS n FROM batch_guard_rows WHERE id = 'b'"),
    ).toBe(0);
  });
});

describe("the DAL writes that failed only on real D1", () => {
  beforeAll(async () => {
    await d1
      .prepare(
        "INSERT OR IGNORE INTO payment_providers (id, is_enabled, created_at, updated_at) VALUES ('pp_manual_manual', 1, ?, ?)",
      )
      .bind(NOW, NOW)
      .run();
    await d1
      .prepare(
        "INSERT INTO region_countries (iso_2, iso_3, num_code, name, display_name, created_at, updated_at) VALUES ('tw', 'twn', '158', 'TAIWAN', 'Taiwan', ?, ?)",
      )
      .bind(NOW, NOW)
      .run();
  });

  it("creates a product with its default shipping profile", async () => {
    await productDal.create({
      id: "product-1",
      title: "D1 Tee",
      handle: "d1-tee",
      createdBy: "user-1",
      updatedBy: "user-1",
    });
    expect(
      await count("SELECT count(*) AS n FROM products WHERE id = 'product-1'"),
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM product_shipping_profiles WHERE product_id = 'product-1'",
      ),
    ).toBe(1);
  });

  it("creates a region with its country and provider, and refuses an unavailable provider", async () => {
    await regionDal.createWithAssociations({
      id: "region-1",
      name: "Taiwan",
      currencyCode: "twd",
      countries: ["tw"],
      paymentProviderIds: ["pp_manual_manual"],
    });
    expect(
      await count("SELECT count(*) AS n FROM regions WHERE id = 'region-1'"),
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM region_countries WHERE region_id = 'region-1'",
      ),
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM region_payment_providers WHERE region_id = 'region-1'",
      ),
    ).toBe(1);

    // The guard holds the region to providers that exist and are enabled.
    await expect(
      regionDal.createWithAssociations({
        id: "region-2",
        name: "Nowhere",
        currencyCode: "twd",
        countries: [],
        paymentProviderIds: ["pp_missing"],
      }),
    ).rejects.toThrow();
    expect(
      await count("SELECT count(*) AS n FROM regions WHERE id = 'region-2'"),
    ).toBe(0);
  });

  it("answers a replayed store credit adjustment with a conflict", async () => {
    await d1
      .prepare(
        "INSERT INTO store_credit_accounts (id, code_hash, currency_code, metadata, created_at, updated_at) VALUES ('account-1', 'hash-1', 'twd', '{}', ?, ?)",
      )
      .bind(NOW, NOW)
      .run();
    const adjust = (transactionId: string) =>
      storeCreditDal.adjustBalance({
        id: "account-1",
        transactionId,
        idempotencyKey: "key-1",
        type: "credit",
        amount: 3000,
        note: null,
        reference: "admin_adjustment",
        referenceId: transactionId,
        createdBy: null,
        now: NOW,
      });
    expect(await adjust("transaction-1")).toBe("updated");
    expect(await adjust("transaction-2")).toBe("conflict");
    expect(
      await count(
        "SELECT balance AS n FROM store_credit_accounts WHERE id = 'account-1'",
      ),
    ).toBe(3000);
  });
});

import { storefrontPreviewAccessDal as dal } from "../storefront/dal/storefront-preview-access.dal";
import {
  createPreviewAccessSecret,
  hashPreviewAccessSecret,
  issuePreviewAccessExchange,
} from "../storefront/service/preview-access/preview-access";
import {
  handlePreviewAccessRequest,
  previewAccessHostname,
} from "../storefront/service/preview-access/preview-access-request";

it("consumes one preview code once through concurrent HTTP requests on D1", async () => {
  const now = new Date(NOW);
  const parent = "preview.example.test";
  const app = "https://app.example.test";
  const previewId = "fedcba9876543210fedcba9876543210";
  const host = previewAccessHostname(previewId, parent);
  const flow = createPreviewAccessSecret().slice(0, 32);
  const binder = createPreviewAccessSecret();
  await d1.batch([
    d1
      .prepare(
        "INSERT INTO users (id,name,email,role,updated_at) VALUES ('p-admin','a','p@example.test','admin',?)",
      )
      .bind(now.getTime()),
    d1
      .prepare(
        "INSERT INTO sessions (id,user_id,token,expires_at,updated_at) VALUES ('p-session','p-admin','p-token',?,?)",
      )
      .bind(now.getTime() + 86400000, now.getTime()),
    d1
      .prepare(
        "INSERT INTO storefronts (id,sales_channel_id,name,created_at,updated_at) VALUES ('p-store','p-channel','a',?,?)",
      )
      .bind(NOW, NOW),
    d1
      .prepare(
        "INSERT INTO storefront_themes (id,storefront_id,name,created_at,updated_at) VALUES ('p-theme','p-store','a',?,?)",
      )
      .bind(NOW, NOW),
  ]);
  const issued = await issuePreviewAccessExchange({
    dal,
    kind: "iframe",
    sessionId: "p-session",
    userId: "p-admin",
    storefrontId: "p-store",
    themeId: "p-theme",
    previewId,
    previewHost: host,
    flowId: flow,
    binderHash: await hashPreviewAccessSecret(binder),
    now,
  });
  if (!issued.ok) throw new Error(issued.reason);
  const send = async () => {
    const origin = "https://" + host;
    const req = new Request(origin + "/__morph/preview-auth/redeem", {
      method: "POST",
      headers: {
        origin,
        cookie: "__Host-morph-pvb-" + flow + "=" + binder,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        flow,
        code: issued.code,
        editorOrigin: app,
        return:
          "/?editorOrigin=https%3A%2F%2Fapp.example.test&previewSession=s1",
      }).toString(),
    });
    const response = await handlePreviewAccessRequest(req, {
      previewParentHostname: parent,
      dal,
      now: () => now,
      isAppOrigin: (o) => o === app,
      stripCredentials: (r) => r,
      forward: async () => {
        throw Error("unexpected proxy");
      },
    });
    if (!response) throw Error("no response");
    return response;
  };
  const responses = await Promise.all([send(), send()]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
  expect(await responses.find((r) => !r.ok)!.json()).toEqual({
    ok: false,
    reason: "EXCHANGE_INVALID",
  });
  expect(
    await count(
      "SELECT count(*) AS n FROM storefront_preview_access_grants WHERE session_id='p-session'",
    ),
  ).toBe(1);
  expect(
    await count(
      "SELECT count(*) AS n FROM storefront_preview_access_exchanges WHERE session_id='p-session' AND consumed_at IS NOT NULL",
    ),
  ).toBe(1);
});

import {
  authorizeStaff,
  staffRequest,
} from "../storefront/service/staff-access";

describe("staff exchange on D1", () => {
  const app = "https://admin.example.test",
    host = "member.example.test",
    origin = "https://" + host;
  const site = "staff-store",
    session = {
      id: "staff-session",
      userId: "staff-admin",
      token: "staff-session-token",
    };
  const staff = (request: Request) => staffRequest(request, site, app);
  beforeAll(async () => {
    const now = Date.now();
    await d1.batch([
      d1
        .prepare(
          "INSERT INTO users (id,name,email,role,updated_at) VALUES ('staff-admin','Admin','staff@example.test','admin',?)",
        )
        .bind(now),
      d1
        .prepare(
          "INSERT INTO sessions (id,user_id,token,expires_at,updated_at) VALUES (?,?,?,?,?)",
        )
        .bind(session.id, session.userId, session.token, now + 86400000, now),
      d1
        .prepare(
          "INSERT INTO storefronts (id,sales_channel_id,name,status,created_at,updated_at) VALUES (?,'staff-channel','Staff','published',?,?)",
        )
        .bind(site, NOW, NOW),
      d1
        .prepare(
          "INSERT INTO storefront_domains (id,storefront_id,hostname,status,created_at,updated_at) VALUES ('staff-domain',?,?,'active',?,?)",
        )
        .bind(site, host, NOW, NOW),
    ]);
  });
  async function start() {
    const begin = await staff(
      new Request(origin + "/__morph/staff-auth/begin?return=/member", {
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      }),
    );
    expect(begin.status).toBe(303);
    const cookie = begin.headers.getSetCookie()[0]!.split(";")[0]!;
    const confirm = begin.headers.get("location")!;
    expect(new URL(confirm).origin).toBe(app);
    const page = await authorizeStaff(new Request(confirm), app, session);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    const proof = (await page.text()).match(
      /name="proof" value="([a-f0-9]+)"/,
    )?.[1];
    if (!proof) throw Error("missing confirmation");
    const post = (from: string) =>
      authorizeStaff(
        new Request(confirm, {
          method: "POST",
          headers: { origin: from },
          body: new URLSearchParams({ proof }),
        }),
        app,
        session,
      );
    expect((await post(origin)).status).toBe(403);
    const redirect = await post(app);
    expect(redirect.status).toBe(303);
    const url = redirect.headers.get("location")!;
    const redeem = (token = cookie, target = url) =>
      staff(new Request(target, { headers: { cookie: token } }));
    return { redeem, cookie, url };
  }
  it("refuses scripted or framed login initiation without creating a binder", async () => {
    for (const dest of ["empty", "iframe"]) {
      const r = await staff(
        new Request(origin + "/__morph/staff-auth/begin", {
          headers: {
            "sec-fetch-mode": dest === "iframe" ? "navigate" : "cors",
            "sec-fetch-dest": dest,
          },
        }),
      );
      expect(r.status).toBe(403);
      expect(r.headers.has("set-cookie")).toBe(false);
    }
  });
  it("burns a valid code on the first presentation even with a wrong binder", async () => {
    const { redeem, cookie } = await start();
    const bad = await redeem(cookie.split("=")[0] + "=" + "f".repeat(64));
    expect(bad.status).toBe(403);
    // A refusal clears the flow's binder and nothing else.
    const cleared = [
      cookie.split("=")[0] +
        "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    ];
    expect(bad.headers.getSetCookie()).toEqual(cleared);
    const replay = await redeem();
    expect(replay.status).toBe(403);
    expect(replay.headers.getSetCookie()).toEqual(cleared);
    expect(await replay.json()).toEqual({
      code: "exchange_invalid",
      message: "Sign-in failed.",
    });
  });
  it("names no cookie when the refused redeem carries no well-formed flow", async () => {
    const { redeem, cookie, url } = await start();
    for (const flow of [null, "not-a-flow", "A".repeat(64)]) {
      const target = new URL(url);
      if (flow === null) target.searchParams.delete("flow");
      else target.searchParams.set("flow", flow);
      target.searchParams.set("code", "a".repeat(64));
      const refused = await redeem(cookie, target.href);
      expect(refused.status).toBe(403);
      expect(refused.headers.getSetCookie()).toEqual([]);
    }
  });
  it("revokes the current grant once and never reopens it with the previous cookie", async () => {
    const { redeem } = await start();
    const signedIn = await redeem();
    const line = signedIn.headers
      .getSetCookie()
      .find((l) => l.startsWith("__Host-morph-staff="))!;
    expect(line).toMatch(/Max-Age=14[34]\d{2}/);
    const cookie = line.split(";")[0]!;
    const logout = (from: string) =>
      staff(
        new Request(origin + "/__morph/api/v1/auth/sign-out", {
          method: "POST",
          headers: { cookie, origin: from, "X-Morph-Request": "1" },
        }),
      );
    expect((await logout(app)).status).toBe(403);
    const out = await logout(origin);
    expect(out.status).toBe(204);
    expect(out.headers.get("clear-site-data")).toBe('"cache", "storage"');
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await logout(origin)).status).toBe(401);
  });
  it("rejects revoked exchanges and an external return path", async () => {
    const { redeem } = await start();
    await d1
      .prepare(
        "UPDATE storefront_staff_access_exchanges SET revoked_at=1 WHERE consumed_at IS NULL",
      )
      .run();
    expect((await redeem()).status).toBe(403);
    for (const path of [
      "//bad.example",
      "/__morph/api/v1/x",
      "/a/../__morph",
      "/%2f%2fbad.example",
    ]) {
      const response = await staff(
        new Request(
          origin +
            "/__morph/staff-auth/begin?return=" +
            encodeURIComponent(path),
          {
            headers: {
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
        ),
      );
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toHaveLength(0);
    }
  });
  it("produces one grant, hides expiry and replay, and checks revocation on the next request", async () => {
    const { redeem, url, cookie } = await start();
    const results = await Promise.all([redeem(), redeem()]);
    expect(results.map((r) => r.status).sort()).toEqual([303, 403]);
    expect(
      await count(
        "SELECT count(*) AS n FROM storefront_staff_access_grants WHERE session_id=? AND revoked_at IS NULL",
        session.id,
      ),
    ).toBe(1);
    const good = results.find((r) => r.status === 303)!;
    expect(good.headers.get("location")).toBe(origin + "/member");
    const grant = good.headers
      .getSetCookie()
      .find((l) => l.startsWith("__Host-morph-staff="))!;
    expect(grant).toContain("HttpOnly");
    expect(grant).toContain("Secure");
    const unknown = new URL(url);
    unknown.searchParams.set("code", "a".repeat(64));
    const expired = await start();
    await d1
      .prepare(
        "UPDATE storefront_staff_access_exchanges SET expires_at=0 WHERE consumed_at IS NULL",
      )
      .run();
    for (const r of [
      results.find((r) => r.status === 403)!,
      await redeem(cookie, unknown.href),
      await expired.redeem(),
    ]) {
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({
        code: "exchange_invalid",
        message: "Sign-in failed.",
      });
    }
    const viewer = () =>
      staff(
        new Request(origin + "/__morph/api/v1/auth/viewer", {
          headers: {
            cookie: grant.split(";")[0]!,
            origin,
            "X-Morph-Request": "1",
          },
        }),
      );
    const ok = await viewer();
    expect(ok.headers.has("set-cookie")).toBe(false);
    expect(await ok.json()).toEqual({ id: session.userId });
    await d1
      .prepare("UPDATE users SET banned=1 WHERE id=?")
      .bind(session.userId)
      .run();
    expect((await viewer()).status).toBe(401);
  });
});
