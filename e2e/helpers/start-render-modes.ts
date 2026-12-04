import { randomUUID } from "node:crypto";

import { expect, test, type Browser, type Frame, type Page } from "@playwright/test";

import { queryLifecycleD1 } from "../../scripts/verify-published-artifact.mjs";
import {
  RENDER_MODES,
  RENDER_MODE_RELEASE_PATH,
  RENDER_MODES_FILES,
  renderModeDefault,
  renderModePath,
  renderModeRendered,
  renderModeSlot,
  type RenderMode,
  type RenderModeKind,
} from "../../src/lib/storefront/compat/render-modes-theme";
import { EDITOR_PATH } from "../helpers";
import {
  DOMAINS,
  THEMES,
  serverFn,
  signedInPage,
  storefrontHarness,
} from "../native-acceptance";
import {
  themeScopeFromEditorPath,
  themeSourceGeneration,
  writeThemeFiles,
  type ThemeScope,
} from "../native-compat";
import { execLocalD1 } from "./editor-writes-paused";
import {
  RECORDED_PREVIEW_RUNTIME,
  verifyRecordedThemePreviewRuntime,
} from "./recorded-preview-runtime";
import { insertThrowawayTheme } from "./throwaway-theme";

/**
 * What the two render-mode evidence specs share
 * (start-render-modes-hidden.spec.ts: the Live Preview and the editor;
 * start-render-modes-release.spec.ts: the Build Preview and the published
 * site): the Theme, its seeding, the sentinels and the readers. One spec was
 * split in two so each container step stays well inside its limit; both
 * import this module, so both seed and read the very same way.
 *
 * The Theme is each spec's own: Starter 32 as the editor provisions it (root
 * route, layout and content module untouched), plus the fixture in
 * src/lib/storefront/compat/render-modes-theme.ts: one route per mode
 * (`/rm-ssr` full SSR, `/rm-off` `ssr: false`, `/rm-data` `ssr:
 * "data-only"`, `/rm-fn` an `ssr()` function, on the server by default and
 * on the client for `?render=client`, and `/rm-defer` with a controlled
 * `<Await>`), each with a shown and a hidden section read through
 * `content()` and a shown and a hidden section read from the route's loader
 * (inside `<Await>` on `/rm-defer`). Every hidden section is first given an
 * author value, then hidden; the layout's Footer the same way, and the
 * Header is given a value as the layout's visible control. Sentinels: the
 * stored values (this run's), each component's own default, and the
 * attribute only a rendered section carries.
 *
 * A held deferred value is released by `GET /api/rm-release` on the origin
 * that holds it; until then `/rm-defer` streams its shell and a fallback.
 *
 * `RUN` is drawn once per worker process. The two specs run in runner
 * invocations of their own; if one worker ever ran both, they would share
 * `RUN` but not a Theme (each seeding draws its own Theme id), and every
 * marker is read on that Theme's own pv-, bp- or public host.
 */

const STATE_DIR = process.env.MORPH_E2E_STATE_DIR;

const PREVIEW_SERVER =
  "/src/server/storefront/storefront-theme-preview-server.serverFn.ts";

export const RUN = randomUUID().slice(0, 8);
export const HEADER = "starter-header";
export const FOOTER = "starter-footer";
export const HEADER_MARKER = `rm-header-${RUN}`;
export const FOOTER_MARKER = `rm-footer-${RUN}`;
/** Footer's component default (starter-theme-v3-files.ts). */
export const FOOTER_DEFAULT = "© Online Store";

export const SHOWN_KINDS = ["shown", "loadshown"] as const;
export const HIDDEN_KINDS = ["hidden", "loadhidden"] as const;
export const stored = (mode: RenderMode, kind: RenderModeKind) =>
  `rm-stored-${mode}-${kind}-${RUN}`;

/** One page a case loads: a route, and for `/rm-fn` which branch. */
export type Visit = { mode: RenderMode; path: string; label: string; server: boolean };
/**
 * Every route once, and `/rm-fn` on both branches of its `ssr()` function.
 * `server`: whether the route's component renders on the server.
 */
export const VISITS: readonly Visit[] = [
  { mode: "ssr", path: "/rm-ssr", label: "full SSR", server: true },
  { mode: "off", path: "/rm-off", label: "ssr: false", server: false },
  { mode: "data", path: "/rm-data", label: "ssr: data-only", server: false },
  { mode: "fn", path: "/rm-fn", label: "ssr() → true", server: true },
  {
    mode: "fn",
    path: "/rm-fn?render=client",
    label: "ssr() → false",
    server: false,
  },
  { mode: "defer", path: "/rm-defer", label: "deferred <Await>", server: true },
];

/** Every sentinel a hidden section of `mode`, or the hidden Footer, could leave. */
export function hiddenSentinels(mode: RenderMode): string[] {
  return [
    ...HIDDEN_KINDS.flatMap((kind) => [
      stored(mode, kind),
      renderModeDefault(mode, kind),
      renderModeRendered(mode, kind),
    ]),
    FOOTER_MARKER,
    FOOTER_DEFAULT,
    "<footer",
  ];
}

/** Text of an answer that must hold no hidden sentinel of any route. */
export function expectNoHiddenSentinel(text: string, where: string) {
  for (const mode of RENDER_MODES) {
    for (const sentinel of hiddenSentinels(mode)) {
      expect(text, `${where}: no ${sentinel}`).not.toContain(sentinel);
    }
  }
}

/**
 * A route's whole HTML document. Hidden: no sentinel anywhere, the
 * serialized router state included. Shown: the stored values are in the
 * serialized state (the root's content, and the loader's data when the
 * loader ran on the server); a server-rendered route also renders them.
 */
export function expectRouteHtml(html: string, visit: Visit, where: string) {
  expectNoHiddenSentinel(html, where);
  expect(html, `${where}: the serialized router state`).toContain("$_TSR");
  expect(html, `${where}: the layout's shown Header value`).toContain(
    HEADER_MARKER,
  );
  expect(html, `${where}: the shown content() value`).toContain(
    stored(visit.mode, "shown"),
  );
  for (const kind of SHOWN_KINDS) {
    expect(html, `${where}: not the shown ${kind} default`).not.toContain(
      renderModeDefault(visit.mode, kind),
    );
  }
  if (visit.server) {
    expect(html, `${where}: the shown section is server-rendered`).toContain(
      renderModeRendered(visit.mode, "shown"),
    );
  } else {
    // Rendered in the browser: no section markup in the server's HTML.
    expect(html, `${where}: rendered in the browser`).not.toContain(
      renderModeRendered(visit.mode, "shown"),
    );
  }
}

/** The same, in the hydrated DOM. */
export async function expectRouteDom(target: Page | Frame, visit: Visit) {
  const where = `${visit.label} DOM`;
  await expect(
    target.locator(`main[data-rm-page="${visit.mode}"]`),
    where,
  ).toBeVisible({ timeout: 90_000 });
  for (const kind of SHOWN_KINDS) {
    await expect(
      target.locator(`[${renderModeRendered(visit.mode, kind)}]`),
      `${where}: ${kind} rendered`,
    ).toHaveCount(1, { timeout: 60_000 });
    await expect(
      target.getByText(stored(visit.mode, kind)).first(),
      `${where}: ${kind} stored value`,
    ).toBeVisible();
    await expect(target.getByText(renderModeDefault(visit.mode, kind))).toHaveCount(0);
  }
  for (const kind of HIDDEN_KINDS) {
    await expect(
      target.locator(`[${renderModeRendered(visit.mode, kind)}]`),
      `${where}: ${kind} not rendered`,
    ).toHaveCount(0);
    await expect(target.getByText(stored(visit.mode, kind))).toHaveCount(0);
    await expect(target.getByText(renderModeDefault(visit.mode, kind))).toHaveCount(0);
  }
  await expect(target.getByText(HEADER_MARKER).first(), `${where}: Header`).toBeVisible();
  await expect(target.locator("footer"), `${where}: no Footer`).toHaveCount(0);
  await expect(target.getByText(FOOTER_DEFAULT)).toHaveCount(0);
  await expect(target.getByText(FOOTER_MARKER)).toHaveCount(0);
  const text = await target.locator("body").innerText();
  expectNoHiddenSentinel(text, `${where} text`);
}

export type Streamed = {
  status: number;
  chunks: string[];
  /** Index of the first chunk read after the release; -1 if none was needed. */
  releasedAt: number;
  /**
   * The release was sent because nothing arrived for 10 s (no fallback had
   * streamed), not because the fallback was seen: the body was not streaming.
   */
  releasedOnIdle: boolean;
};

/**
 * Reads `path` from inside `target` (its origin, its cookies) chunk by
 * chunk. When a chunk shows the deferred fallback, the held value is
 * released before the next read, so what streamed before is known.
 */
export async function streamedIn(target: Page | Frame, path: string): Promise<Streamed> {
  return target.evaluate(
    async ({ path, releasePath }) => {
      const response = await fetch(path, { cache: "no-store" });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      let releasedAt = -1;
      let releasedOnIdle = false;
      const release = async () => {
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const answer = (await (
            await fetch(releasePath, { cache: "no-store" })
          ).json()) as { released: number };
          if (answer.released > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        releasedAt = chunks.length;
      };
      for (;;) {
        if (releasedAt < 0 && chunks.join("").includes("rm-defer-pending")) {
          await release();
        }
        const reading = reader.read();
        if (releasedAt < 0) {
          // Nothing for 10 s with the value still held: a body that is not
          // streaming. Released so the read can finish, and said so.
          const idle = await Promise.race([
            reading.then(() => false),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 10_000)),
          ]);
          if (idle) {
            releasedOnIdle = true;
            await release();
          }
        }
        const { value, done } = await reading;
        if (done) break;
        chunks.push(decoder.decode(value, { stream: true }));
      }
      return { status: response.status, chunks, releasedAt, releasedOnIdle };
    },
    { path, releasePath: RENDER_MODE_RELEASE_PATH },
  );
}

/** The streamed document, held to the route's sentinels chunk by chunk. */
export function expectStreamed(
  streamed: Streamed,
  visit: Visit,
  where: string,
  delivery: "streams" | "recorded" = "streams",
) {
  expect(streamed.status, `${where}: status`).toBe(200);
  for (const [index, chunk] of streamed.chunks.entries()) {
    expectNoHiddenSentinel(chunk, `${where} chunk ${index}`);
  }
  const html = streamed.chunks.join("");
  expectRouteHtml(html, visit, where);
  if (visit.mode === "defer" && delivery === "recorded") {
    // Where streaming itself is not this case's claim (the public site),
    // how the body arrived is recorded; the hidden rule above still holds.
    test.info().annotations.push({
      type: "deferred-delivery",
      description: JSON.stringify({
        where,
        chunks: streamed.chunks.length,
        releasedAt: streamed.releasedAt,
        releasedOnIdle: streamed.releasedOnIdle,
        fallbackBeforeRelease: streamed.chunks
          .slice(0, Math.max(streamed.releasedAt, 0))
          .join("")
          .includes("rm-defer-pending"),
      }),
    });
  } else if (visit.mode === "defer") {
    // The shell and the fallback streamed before the release; the deferred
    // sections only after it.
    expect(streamed.releasedOnIdle, `${where}: the body streamed`).toBe(false);
    expect(streamed.releasedAt, `${where}: the value was held`).toBeGreaterThan(0);
    const before = streamed.chunks.slice(0, streamed.releasedAt).join("");
    expect(before, `${where}: shell before release`).toContain("rm-defer-shell");
    expect(before, `${where}: no deferred section before release`).not.toContain(
      renderModeRendered("defer", "loadshown"),
    );
    expect(html, `${where}: the deferred shown section after release`).toContain(
      renderModeRendered("defer", "loadshown"),
    );
  } else {
    expect(streamed.releasedAt, `${where}: nothing was held`).toBe(-1);
  }
}

/** One release attempt from a second tab on `origin`; how many it let go. */
export async function releaseOnce(target: Page, origin: string): Promise<number> {
  const helper = await target.context().newPage();
  try {
    const response = await helper.goto(`${origin}${RENDER_MODE_RELEASE_PATH}`);
    return ((await response!.json()) as { released: number }).released;
  } catch {
    return 0;
  } finally {
    await helper.close();
  }
}

/**
 * Lets a held `/rm-defer` document go from a second tab on the same origin
 * (the first is still loading it). Waits until a held value was released.
 */
export async function releaseFromSecondTab(target: Page, origin: string) {
  const helper = await target.context().newPage();
  try {
    await expect
      .poll(
        async () => {
          const response = await helper.goto(`${origin}${RENDER_MODE_RELEASE_PATH}`);
          return ((await response!.json()) as { released: number }).released;
        },
        { timeout: 60_000, message: "a held deferred value was released" },
      )
      .toBeGreaterThan(0);
  } finally {
    await helper.close();
  }
}

/** One `/_serverFn` exchange a page made, as the browser saw it. */
export type ServerFnCall = { url: string; method: string; status: number; body: string };

export function recordReads(target: Page, origin: () => string | null) {
  const calls: ServerFnCall[] = [];
  const errors: string[] = [];
  target.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.origin !== origin() || !url.pathname.startsWith("/_serverFn")) return;
    calls.push({
      url: response.url(),
      method: response.request().method(),
      status: response.status(),
      body: await response.text().catch(() => ""),
    });
  });
  target.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  target.on("pageerror", (error) => errors.push(error.message));
  return { calls, errors };
}

export function expectNoCrash(errors: readonly string[], where: string) {
  expect(
    errors.filter((text) =>
      /hydrat|did not match|mismatch|MorphContentError|invalid_content_origin|no_content_source|store_error|No StartEvent/i.test(
        text,
      ),
    ),
    `${where}: ${errors.join("\n")}`,
  ).toEqual([]);
}

/**
 * Waits until Start's client router exists, the document has loaded and
 * Start has hydrated. The router alone is not enough: Start names it
 * (__TSR_ROUTER__) before its hydrate() has run, and a navigation issued in
 * between aborts that hydrate and leaves two layout trees on the page. Start's
 * bootstrap object $_TSR says `hydrated` once hydrate() has settled, and is
 * deleted once the stream has ended too; a document Start did not
 * server-render has none.
 */
export async function waitForRouter(target: Page | Frame) {
  await expect
    .poll(
      () =>
        target.evaluate(() => {
          const page = window as unknown as {
            __TSR_ROUTER__?: unknown;
            $_TSR?: { hydrated?: boolean } | null;
          };
          return (
            Boolean(page.__TSR_ROUTER__) &&
            document.readyState === "complete" &&
            (page.$_TSR == null || page.$_TSR.hydrated === true)
          );
        }),
      { timeout: 90_000, message: "Start's client router is running and has hydrated" },
    )
    .toBe(true);
}

export async function markDocument(target: Page): Promise<string> {
  const token = randomUUID();
  await target.evaluate((token) => {
    (window as unknown as { __rmDocument?: string }).__rmDocument = token;
  }, token);
  return token;
}

export async function sameDocument(target: Page, token: string) {
  return (
    (await target.evaluate(
      () => (window as unknown as { __rmDocument?: string }).__rmDocument,
    )) === token
  );
}

/** Navigates in-site with Start's own router, as a `<Link>` does. */
export async function navigateInSite(target: Page, to: string) {
  const url = new URL(to, "http://placeholder");
  await target.evaluate(
    async ({ pathname, search }) => {
      const router = (
        window as unknown as {
          __TSR_ROUTER__: {
            navigate: (options: { to: string; search?: unknown }) => Promise<void>;
          };
        }
      ).__TSR_ROUTER__;
      // Not awaited: a deferred route's navigation settles only once its
      // held value is released, which the caller does.
      void router.navigate({ to: pathname, search });
    },
    { pathname: url.pathname, search: Object.fromEntries(url.searchParams) },
  );
}

/**
 * Loads `visit` as a document in `target` and returns its HTML; a held
 * deferred value is released from a second tab.
 */
export async function loadDocument(target: Page, origin: string, visit: Visit, reload = false) {
  const loading = reload
    ? target.reload({ waitUntil: "commit" })
    : target.goto(`${origin}${visit.path}`, { waitUntil: "commit" });
  // Released while the document loads (whether or not it streams; that is
  // streamedIn's question), so a buffered answer can commit too.
  const releasing =
    visit.mode === "defer" ? releaseFromSecondTab(target, origin) : Promise.resolve();
  const response = await loading;
  await releasing;
  expect(response, `a response for ${visit.path}`).not.toBeNull();
  expect(response!.status()).toBe(200);
  if (visit.mode === "defer") {
    await expect(target.locator("[data-rm-defer-shell]")).toBeAttached({
      timeout: 90_000,
    });
  }
  return response!.text();
}

/** The editor's preview frame once it has come back from the access flow. */
export async function previewDocument(page: Page): Promise<Frame> {
  let found: Frame | undefined;
  await expect
    .poll(
      () => {
        found = page.frames().find((frame) => {
          const url = new URL(frame.url() || "about:blank");
          return (
            url.hostname.startsWith("pv-") &&
            !url.pathname.startsWith("/__morph/preview-auth/")
          );
        });
        return Boolean(found);
      },
      { timeout: 90_000, message: "the preview frame lands on its pv- host" },
    )
    .toBe(true);
  return found!;
}

export const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;

export type Template = {
  id: string;
  type: string;
  routePath?: string | null;
  draftGeneration: number;
  document: {
    sections: Array<{
      id: string;
      enabled?: boolean;
      props?: Record<string, unknown> | null;
    }>;
  };
};

/**
 * One spec's Theme: the signed-in page that seeds it, its scope and
 * templates, and the Design writes. `seed` is the specs' `beforeAll`,
 * `dispose` their `afterAll`.
 */
export class RenderModesTheme {
  shared: Page | null = null;
  scope: ThemeScope | null = null;
  layoutTemplateId = "";
  readonly routeTemplateIds = new Map<RenderMode, string>();
  harness: ReturnType<typeof storefrontHarness> | null = null;

  readonly queryD1 = (sql: string, ...params: unknown[]) =>
    queryLifecycleD1(STATE_DIR!, sql, ...params);
  private readonly recordedRuntime = () =>
    (
      this.queryD1(
        "SELECT preview_runtime FROM storefront_themes WHERE id = ?1 AND storefront_id = ?2",
        this.scope!.themeId,
        this.scope!.storefrontId,
      )[0] as { preview_runtime: string | null } | undefined
    )?.preview_runtime ?? null;
  readonly editorPathFor = (mode: RenderMode) =>
    `/store/${this.scope!.storefrontId}/themes/${this.scope!.themeId}/editor?templateId=${this.routeTemplateIds.get(mode)}&routePath=${renderModePath(mode)}`;

  readonly templates = async (page: Page): Promise<Template[]> => {
    const result = (await serverFn(page, THEMES, "getStorefrontThemeEditor", {
      ...this.scope!,
    })) as { success: boolean; message?: string; data?: { templates: Template[] } };
    expect(result.success, result.message).toBe(true);
    return result.data!.templates;
  };

  readonly storedSection = async (page: Page, templateId: string, sectionId: string) => {
    return (await this.templates(page))
      .find((item) => item.id === templateId)
      ?.document.sections.find((section) => section.id === sectionId);
  };

  /** One Design write, the way the editor's fields and section toggle send it. */
  readonly writeSection = async (
    page: Page,
    templateId: string,
    sectionId: string,
    props: Record<string, unknown>,
    routePath?: string,
  ) => {
    const current = (await this.templates(page)).find((item) => item.id === templateId)!;
    const written = (await serverFn(page, THEMES, "updateStorefrontThemeSectionProps", {
      ...this.scope!,
      templateId,
      sectionId,
      props,
      expectedDraftGeneration: current.draftGeneration,
      expectedSourceGeneration: await themeSourceGeneration(page, this.scope!),
      ...(routePath ? { routePath } : {}),
    })) as { success: boolean; message?: string; error?: string };
    expect(
      written.success,
      `${sectionId} ${JSON.stringify(props)}: ${written.error ?? ""} ${written.message ?? ""}`,
    ).toBe(true);
  };

  readonly valueThenHide = async (
    page: Page,
    templateId: string,
    sectionId: string,
    props: Record<string, unknown>,
    routePath?: string,
  ) => {
    await this.writeSection(page, templateId, sectionId, props, routePath);
    await this.writeSection(page, templateId, sectionId, { enabled: false }, routePath);
    const section = await this.storedSection(page, templateId, sectionId);
    expect(section?.enabled, `${sectionId} is hidden in its Document`).toBe(false);
  };

  readonly seed = async (browser: Browser) => {
    expect(RECORDED_PREVIEW_RUNTIME, "not a client record-mode run").not.toBe("client");
    const page = await signedInPage(browser);
    this.shared = page;
    const created: ThemeScope = {
      storefrontId: themeScopeFromEditorPath(EDITOR_PATH!).storefrontId,
      themeId: randomUUID(),
    };
    this.scope = created;
    // As starter-v32-full-start-acceptance.spec.ts: an empty row, then full
    // Start through the editor's compare-and-set, then the editor's first
    // read provisions Starter 32.
    insertThrowawayTheme({
      storefrontId: created.storefrontId,
      themeId: created.themeId,
      name: `render-modes-${created.themeId}`,
      previewRuntime: null,
      rowOnly: true,
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const saved = (await serverFn(page, PREVIEW_SERVER, "setThemePreviewRuntime", {
      ...created,
      previewRuntime: "start",
      expectedPreviewRuntime: this.recordedRuntime(),
    })) as { success: boolean; message?: string; error?: string };
    expect(saved.success, `record full Start: ${saved.error ?? saved.message}`).toBe(true);
    expect(this.recordedRuntime()).toBe("start");
    verifyRecordedThemePreviewRuntime(created);

    const provisioned = await this.templates(page);
    const layout = provisioned.find((item) => item.type === "layout");
    expect(layout, "the editor created the layout template").toBeDefined();
    this.layoutTemplateId = layout!.id;

    const written = await writeThemeFiles(page, created, RENDER_MODES_FILES);
    expect(written.success, JSON.stringify(written)).toBe(true);
    expect(this.recordedRuntime(), "still full Start after the fixture files").toBe("start");

    for (const mode of RENDER_MODES) {
      const routePath = renderModePath(mode);
      const ensured = (await serverFn(page, THEMES, "ensureStorefrontThemeRouteTemplate", {
        ...created,
        routePath,
      })) as { success: boolean; message?: string; data?: { id: string } };
      expect(ensured.success, `${routePath}: ${ensured.message}`).toBe(true);
      const templateId = ensured.data!.id;
      this.routeTemplateIds.set(mode, templateId);
      for (const kind of SHOWN_KINDS) {
        await this.writeSection(
          page,
          templateId,
          renderModeSlot(mode, kind),
          { heading: stored(mode, kind) },
          routePath,
        );
      }
      for (const kind of HIDDEN_KINDS) {
        await this.valueThenHide(
          page,
          templateId,
          renderModeSlot(mode, kind),
          { heading: stored(mode, kind) },
          routePath,
        );
      }
    }
    await this.writeSection(page, this.layoutTemplateId, HEADER, { storeName: HEADER_MARKER });
    await this.valueThenHide(page, this.layoutTemplateId, FOOTER, {
      copyrightText: FOOTER_MARKER,
    });
    this.harness = storefrontHarness({ scope: created, stateDir: STATE_DIR! });
  };

  /**
   * Removes the storefront domains a spec created, then closes its pages,
   * the seeding page's context and the harness.
   */
  readonly dispose = async ({
    domainIds = [],
    visitor = null,
    tab = null,
  }: {
    domainIds?: string[];
    visitor?: Page | null;
    tab?: Page | null;
  } = {}) => {
    const failures: string[] = [];
    try {
      if (this.shared) {
        for (const domainId of domainIds.splice(0)) {
          try {
            execLocalD1(
              `UPDATE storefront_domains SET is_primary = 0, cloudflare_domain_id = NULL WHERE id = ${sqlText(domainId)};`,
            );
            const deleted = (await serverFn(this.shared, DOMAINS, "deleteStorefrontDomains", {
              ids: [domainId],
            })) as { success: boolean; message?: string };
            if (!deleted.success) failures.push(`domain ${domainId}: ${deleted.message}`);
          } catch (error) {
            failures.push(`domain ${domainId}: ${String(error)}`);
          }
        }
      }
    } finally {
      // Every close is attempted and the harness is always disposed; a
      // failed context close still fails the spec, after the harness.
      await visitor
        ?.context()
        .close()
        .catch((error) => failures.push(`visitor context close: ${String(error)}`));
      await tab?.close().catch(() => {});
      await this.shared
        ?.context()
        .close()
        .catch((error) => failures.push(`signed-in context close: ${String(error)}`));
      await this.harness?.dispose();
    }
    expect(failures, failures.join("\n")).toEqual([]);
  };
}
