import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { execLocalD1, queryLocalD1 } from "./helpers/editor-writes-paused";

/**
 * An admin write sent from a page that is same-site with the CMS but not the
 * CMS, as a real browser sends it.
 *
 * The storefront (`stg.showtrue.com.tw`) and the CMS
 * (`admin-stg.showtrue.com.tw`) are one site, so the browser attaches the
 * CMS's SameSite=Lax session cookie to a request a storefront page makes to
 * the CMS. A `text/plain` POST needs no preflight. What refuses it is the
 * origin check on `/api/admin/*` (src/server/same-origin-write.ts).
 *
 * The other page is the same host on another port: `http://localhost:<port>`
 * is same-site with `http://localhost:3000` (a site ignores the port) and a
 * different origin, which is exactly the storefront/CMS relation. It is used
 * rather than two `*.localhost` names because the dev server routes any host
 * it is not told is a platform host to the storefront, so a second hostname
 * for the CMS would need `MORPH_PLATFORM_HOSTNAMES` set on the dev server.
 * The test asserts the browser itself called the request `same-site`, so it
 * cannot pass by the cookie simply not being sent.
 *
 * The signed-in CMS session is the suite's own (`e2e/.auth/user.json`).
 */

let server: Server;
let siblingOrigin = "";

/**
 * A third origin on the same host, which records what the browser sent it.
 *
 * Playwright can report only the provisional request headers for the
 * attack request (no `Origin`, `Cookie` or `Sec-Fetch-*`), so the browser's
 * behaviour is observed where it lands instead: the sibling page sends this
 * server the very request it sends the CMS. Cookies ignore the port, so the
 * CMS's host-only session cookie for `localhost` reaches this server exactly
 * as it reaches the CMS, and the request is labelled the same way.
 */
let probe: Server;
let probeOrigin = "";
const probed: Array<Record<string, string | string[] | undefined>> = [];

const listen = (s: Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, "127.0.0.1", () =>
      resolve(`http://localhost:${(s.address() as AddressInfo).port}`),
    ),
  );

test.beforeAll(async () => {
  server = createServer((request, response) => {
    const reqUrl = new URL(request.url ?? "/", "http://localhost");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (reqUrl.pathname === "/auto-nav") {
      const to = reqUrl.searchParams.get("to") ?? "";
      response.end(
        `<!doctype html><title>Auto nav</title><script>window.location.replace(${JSON.stringify(to)});</script>`,
      );
      return;
    }
    response.end("<!doctype html><title>Same-site page</title><p>storefront");
  });
  siblingOrigin = await listen(server);
  probe = createServer((request, response) => {
    if (request.method === "POST") probed.push({ ...request.headers });
    request.resume();
    response.writeHead(204);
    response.end();
  });
  probeOrigin = await listen(probe);
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

const adminOrigin = () => new URL(test.info().project.use.baseURL!).origin;

/** How many API keys the signed-in admin has, asked by the CMS itself. */
async function apiKeyCount(cms: Page): Promise<number> {
  return cms.evaluate(async () => {
    const response = await fetch("/api/admin/api-keys?limit=1", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`listing failed: ${response.status}`);
    return ((await response.json()) as { count: number }).count;
  });
}

test("a same-site page cannot create an admin API key; the CMS can", async ({
  page,
  context,
}) => {
  await page.goto("/dashboard/settings", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/dashboard\/settings\//);
  const before = await apiKeyCount(page);

  // The attack: from the sibling origin, a credentialed text/plain POST,
  // which a browser sends without a preflight.
  const sibling = await context.newPage();
  await sibling.goto(siblingOrigin);
  const target = `${adminOrigin()}/api/admin/api-keys`;
  const answered = sibling.waitForResponse(
    (response) =>
      response.url() === target && response.request().method() === "POST",
  );
  const send = (url: string) =>
    sibling.evaluate(async (to) => {
      await fetch(to, {
        method: "POST",
        mode: "no-cors",
        credentials: "include",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ title: "same-site attack", type: "secret" }),
      }).catch(() => undefined);
    }, url);
  await send(target);
  expect((await answered).status()).toBe(403);

  // The same request to the probe: what the browser attached is what the
  // threat model says — same-site, from the sibling, with the CMS session
  // cookie — so the 403 above is the origin check, not a missing cookie.
  await send(`${probeOrigin}/probe`);
  await expect.poll(() => probed.length).toBe(1);
  const headers = probed[0]!;
  expect(headers["sec-fetch-site"]).toBe("same-site");
  expect(headers["origin"]).toBe(siblingOrigin);
  expect(String(headers["cookie"] ?? "")).toMatch(
    /better-auth\.session_token=/,
  );
  expect(await apiKeyCount(page)).toBe(before);

  // The control: the CMS's own page, the same request but as JSON.
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/admin/api-keys", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "same-site control", type: "secret" }),
    });
    return {
      status: response.status,
      id: ((await response.json()) as { api_key?: { id: string } }).api_key?.id,
    };
  });
  expect(created.status).toBe(201);
  expect(await apiKeyCount(page)).toBe(before + 1);

  // And the CMS's own text/plain is refused too, as a body type.
  const plain = await page.evaluate(async () => {
    const response = await fetch("/api/admin/api-keys", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ title: "plain", type: "secret" }),
    });
    return response.status;
  });
  expect(plain).toBe(415);
  expect(await apiKeyCount(page)).toBe(before + 1);

  // Revoke and delete the control's key, so it is not left usable.
  const cleanup = await page.evaluate(async (id) => {
    const key = `/api/admin/api-keys/${encodeURIComponent(id)}`;
    const revoked = await fetch(`${key}/revoke`, {
      method: "POST",
      credentials: "same-origin",
    });
    const deleted = await fetch(key, {
      method: "DELETE",
      credentials: "same-origin",
    });
    return [revoked.status, deleted.status];
  }, created.id!);
  expect(cleanup).toEqual([200, 200]);
});

test("same-site navigations: script-initiated and /api/* links are 403; user-activated dashboard link is 200", async ({
  page,
}) => {
  // 1. Script-initiated same-site navigation (no Sec-Fetch-User: ?1) is refused 403.
  const scriptNavResponse = page.waitForResponse(
    (r) =>
      r.url().startsWith(`${adminOrigin()}/dashboard/inventory`) &&
      r.request().resourceType() === "document",
  );
  await page.goto(
    `${siblingOrigin}/auto-nav?to=${encodeURIComponent(`${adminOrigin()}/dashboard/inventory`)}`,
  );
  expect((await scriptNavResponse).status()).toBe(403);

  // 2. User-activated same-site link click to /api/admin/* is still refused 403.
  await page.goto(siblingOrigin);
  await page.evaluate((target) => {
    const a = document.createElement("a");
    a.id = "ss-nav-api";
    a.href = target;
    a.textContent = "Open Admin API";
    document.body.appendChild(a);
  }, `${adminOrigin()}/api/admin/inventory-items`);
  const apiNavResponse = page.waitForResponse(
    (r) =>
      r.url().startsWith(`${adminOrigin()}/api/admin/inventory-items`) &&
      r.request().resourceType() === "document",
  );
  await page.locator("#ss-nav-api").click();
  expect((await apiNavResponse).status()).toBe(403);

  // 3. User-activated same-site link click to a CMS document route (/dashboard/inventory)
  //    is admitted (200) for a signed-in staff user.
  await page.goto(siblingOrigin);
  await page.evaluate((target) => {
    const a = document.createElement("a");
    a.id = "ss-nav-inv";
    a.href = target;
    a.textContent = "Open Inventory";
    document.body.appendChild(a);
  }, `${adminOrigin()}/dashboard/inventory`);
  const userNavResponse = page.waitForResponse(
    (r) =>
      r.url().startsWith(`${adminOrigin()}/dashboard/inventory`) &&
      r.request().resourceType() === "document",
  );
  await page.locator("#ss-nav-inv").click();
  expect((await userNavResponse).status()).toBe(200);
});

test("authenticated SSR document GETs to inventory, shipping-options, and editor leave real D1 state unchanged under same-site/cross-site and write under direct control", async ({
  page,
}) => {
  const suffix = String(Date.now());
  const prodId = randomUUID();
  const varId = randomUUID();
  const scId = randomUUID();
  const sfId = randomUUID();
  const thId = randomUUID();
  const now = new Date().toISOString();

  const users = queryLocalD1<{ id: string }>("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  const adminUserId = users[0]?.id;
  expect(adminUserId).toBeTruthy();

  const locationId = randomUUID();

  // Seed fixtures that genuinely trigger SSR writes when visited with Sec-Fetch-Site: none:
  // 1. Unreconciled managed variant (for /dashboard/inventory)
  // 2. Stock location + missing unused currency 'afn' (for /dashboard/settings/locations/:id/shipping-options -> ensureCurrencyData)
  // 3. Provisionable Starter theme with preview_runtime='start' & starterTemplateVersion=1 (for /store/:sf/themes/:th/editor)
  execLocalD1(`
    INSERT INTO stock_locations (id, name, created_at, updated_at)
      VALUES ('${locationId}', 'SSR RO Location ${suffix}', '${now}', '${now}');
    INSERT INTO products (id, title, handle, status, created_by, updated_by, created_at, updated_at)
      VALUES ('${prodId}', 'SSR Readonly Product ${suffix}', 'ssr-ro-${suffix}', 'published', '${adminUserId}', '${adminUserId}', '${now}', '${now}');
    INSERT INTO product_variants (id, product_id, title, sku, manage_inventory, allow_backorder, created_by, updated_by, created_at, updated_at)
      VALUES ('${varId}', '${prodId}', 'Default', 'SKU-SSR-RO-${suffix}', 1, 0, '${adminUserId}', '${adminUserId}', '${now}', '${now}');
    DELETE FROM currencies WHERE code = 'afn';
    INSERT INTO sales_channels (id, name, created_at, updated_at)
      VALUES ('${scId}', 'SSR RO Channel ${suffix}', '${now}', '${now}');
    INSERT INTO storefronts (id, sales_channel_id, name, status, created_at, updated_at)
      VALUES ('${sfId}', '${scId}', 'SSR RO Storefront ${suffix}', 'draft', '${now}', '${now}');
    INSERT INTO storefront_themes (id, storefront_id, name, status, preview_runtime, metadata, created_at, updated_at)
      VALUES ('${thId}', '${sfId}', 'SSR RO Theme ${suffix}', 'draft', 'start', '{"starterTemplateVersion":1}', '${now}', '${now}');
  `);

  const invLinks = () =>
    queryLocalD1<{ inventory_item_id: string }>(
      `SELECT inventory_item_id FROM product_variant_inventory_items WHERE variant_id = '${varId}'`,
    );
  const hasAfn = () =>
    queryLocalD1<{ code: string }>("SELECT code FROM currencies WHERE code = 'afn'").length;
  const themeFileCount = () =>
    queryLocalD1<{ c: number }>(
      `SELECT COUNT(*) AS c FROM storefront_theme_files WHERE theme_id = '${thId}' AND deleted_at IS NULL`,
    )[0]?.c ?? 0;

  try {
    const routes: Array<{ url: string; settledMarkers: string[] }> = [
      {
        url: `${adminOrigin()}/dashboard/inventory`,
        settledMarkers: ["Inventory fetched successfully"],
      },
      {
        url: `${adminOrigin()}/dashboard/settings/locations/${encodeURIComponent(locationId)}/shipping-options`,
        settledMarkers: ["Shipping options fetched successfully", locationId],
      },
    ];
    const editorUrl = `${adminOrigin()}/store/${encodeURIComponent(sfId)}/themes/${encodeURIComponent(thId)}/editor`;

    const getAuthenticatedSsrRoute = async (
      site: "same-site" | "cross-site" | "none",
      route: { url: string; settledMarkers: string[] },
      includeFetchUser: boolean,
    ) => {
      const res = await page.request.get(route.url, {
        maxRedirects: 0,
        headers: {
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          ...(includeFetchUser ? { "sec-fetch-user": "?1" } : {}),
        },
      });
      expect(res.headers()["location"], `${site} ${route.url} redirect`).toBeUndefined();
      expect(res.status(), `${site} ${route.url}`).toBe(200);
      const body = await res.text();
      expect(body, `${site} ${route.url} should not render sign-in`).not.toContain(
        "Sign in to your account",
      );
      for (const marker of route.settledMarkers) {
        expect(body, `${site} ${route.url} missing SSR marker ${marker}`).toContain(marker);
      }
    };

    // The editor route sets ssr: false, so raw document GETs must return the
    // authenticated pending shell without executing the theme loader on SSR.
    const getEditorPendingDocument = async (
      site: "same-site" | "cross-site" | "none",
      includeFetchUser: boolean,
    ) => {
      const res = await page.request.get(editorUrl, {
        maxRedirects: 0,
        headers: {
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          ...(includeFetchUser ? { "sec-fetch-user": "?1" } : {}),
        },
      });
      expect(res.headers()["location"], `${site} ${editorUrl} redirect`).toBeUndefined();
      expect(res.status(), `${site} ${editorUrl}`).toBe(200);
      const body = await res.text();
      expect(body, `${site} ${editorUrl} should not render sign-in`).not.toContain(
        "Sign in to your account",
      );
      expect(body, `${site} ${editorUrl} missing pending shell`).toContain(
        'data-slot="skeleton"',
      );
      expect(
        body,
        `${site} ${editorUrl} should not run theme loader during SSR`,
      ).not.toContain("Storefront theme editor fetched");
    };

    // Under same-site and cross-site top-level document GETs, all 3 routes
    // respond 200 (never redirect to sign-in) and skip their lazy D1 setup writes.
    for (const site of ["same-site", "cross-site"] as const) {
      for (const route of routes) {
        await getAuthenticatedSsrRoute(site, route, true);
      }
      await getEditorPendingDocument(site, true);
      expect(invLinks().length, `${site} inventory`).toBe(0);
      expect(hasAfn(), `${site} currency`).toBe(0);
      expect(themeFileCount(), `${site} editor files`).toBe(0);
    }

    // Control: under Sec-Fetch-Site: none, inventory and shipping-options run
    // their SSR loaders and write to D1; the ssr: false editor route still
    // returns only the pending shell on raw document GET.
    for (const route of routes) {
      await getAuthenticatedSsrRoute("none", route, false);
    }
    await getEditorPendingDocument("none", false);

    expect(invLinks().length, "none inventory").toBeGreaterThanOrEqual(1);
    expect(hasAfn(), "none currency").toBe(1);
    expect(themeFileCount(), "none document GET editor files").toBe(0);

    // Control for editor: direct browser navigation runs the client loader and
    // provisions Starter files via the same-origin getStorefrontThemeEditor call.
    await page.goto(editorUrl, { waitUntil: "domcontentloaded" });
    await expect
      .poll(() => themeFileCount(), {
        message: "direct navigation editor files",
        timeout: 30_000,
      })
      .toBeGreaterThan(0);
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    const createdInvIds = invLinks().map((r) => `'${r.inventory_item_id}'`).join(",");
    execLocalD1(`
      DELETE FROM storefront_theme_files WHERE theme_id = '${thId}';
      DELETE FROM storefront_themes WHERE id = '${thId}';
      DELETE FROM storefronts WHERE id = '${sfId}';
      DELETE FROM sales_channels WHERE id = '${scId}';
      DELETE FROM stock_locations WHERE id = '${locationId}';
      DELETE FROM product_variant_inventory_items WHERE variant_id = '${varId}';
      ${createdInvIds ? `DELETE FROM inventory_items WHERE id IN (${createdInvIds});` : ""}
      DELETE FROM product_variants WHERE id = '${varId}';
      DELETE FROM products WHERE id = '${prodId}';
    `);
  }
});
