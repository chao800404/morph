// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error TS7016
import { parseJsonc } from "../../../../scripts/theme-runtime-wiring-scan.mjs";

const { bindings, pending, dal, framework, ahead } = vi.hoisted(() => ({
  bindings: {} as Record<string, unknown>,
  pending: [] as Promise<unknown>[],
  dal: {
    files: [] as { path: string; content: string }[],
    savedAt: null as string | null,
  },
  framework: { value: "astro" as string | null },
  ahead: vi.fn(async (_input: { superseded(): Promise<boolean> }) => "stored"),
}));
vi.mock("cloudflare:workers", () => ({
  env: bindings,
  waitUntil: (work: Promise<unknown>) => void pending.push(work),
}));
vi.mock("@/lib/storefront/dal/storefront-theme-file.dal", () => ({
  storefrontThemeFileDal: {
    listFiles: async () => dal.files,
    listSavedFiles: async (_s: string, _t: string, paths: readonly string[]) =>
      new Map(
        dal.files
          .filter(({ path }) => paths.includes(path))
          .map(({ path, content }) => [
            path,
            { version: 1, content, savedAt: dal.savedAt },
          ]),
      ),
  },
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: { readThemeFramework: async () => framework.value },
}));
vi.mock("./theme-build-service.factory", () => ({
  astroThemesEnabled: (flags: Record<string, unknown>) =>
    flags.MORPH_ASTRO_THEMES === "1",
  nativeStartBuildEnabled: (flags: Record<string, unknown>) =>
    flags.MORPH_NATIVE_START_BUILD === "1",
}));
vi.mock("@/lib/storefront/compiler/theme-packages-ahead", () => ({
  installThemePackagesAhead: ahead,
}));

import {
  startDependencyFixtureFiles,
  themeDependencyFixtureFiles,
} from "@/lib/storefront/compiler/theme-dependency-install.test-support";
import type { ThemePackagesQueueMessage } from "./theme-build-queue";
import {
  readThemePackagesState,
  requestThemePackagesAhead,
  runThemePackagesAhead,
} from "./theme-packages-ahead";

const STOREFRONT = "11111111-2222-4333-8444-555555555555";
const THEME = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const send = vi.fn(
  async (_message: ThemePackagesQueueMessage, _options: unknown) => undefined,
);

/** The message a save of the packages as they are now sends. */
async function requested(): Promise<ThemePackagesQueueMessage> {
  send.mockClear();
  requestThemePackagesAhead(STOREFRONT, THEME);
  await Promise.all(pending.splice(0));
  return send.mock.calls[0]![0];
}
const edit = (path: string, content: string) => {
  dal.files = dal.files.map((file) =>
    file.path === path ? { ...file, content } : file,
  );
};

describe("installing a Theme's packages when its author stops changing them", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    ahead.mockClear();
    Object.assign(bindings, {
      THEME_PACKAGES_QUEUE: { send },
      Sandbox: {},
      R2_BUCKET: {},
      MORPH_ASTRO_THEMES: "1",
      MORPH_NATIVE_START_BUILD: "1",
    });
    framework.value = "astro";
    dal.files = themeDependencyFixtureFiles().map(({ path, content }) => ({
      path,
      content,
    }));
  });

  it("waits a while, then installs what the draft holds", async () => {
    const message = await requested();
    expect(send.mock.calls[0]![1]).toEqual({ delaySeconds: 20 });
    expect(await runThemePackagesAhead(message)).toBe("stored");
    expect(ahead).toHaveBeenCalledOnce();
  });

  it("does nothing for packages changed again since: the later message does", async () => {
    const early = await requested();
    edit(
      "package.json",
      `${dal.files.find((f) => f.path === "package.json")!.content}\n`,
    );
    expect(await runThemePackagesAhead(early)).toBe("superseded");
    expect(ahead).not.toHaveBeenCalled();
    expect(await runThemePackagesAhead(await requested())).toBe("stored");
  });

  it("tells a running install when they change, and not for any other file", async () => {
    const message = await requested();
    const asked: boolean[] = [];
    ahead.mockImplementationOnce(async ({ superseded }) => {
      dal.files = [...dal.files, { path: "src/new.ts", content: "" }];
      asked.push(await superseded());
      edit("package-lock.json", "{}");
      asked.push(await superseded());
      return "superseded";
    });
    await runThemePackagesAhead(message);
    expect(asked).toEqual([false, true]);
  });

  it("installs nothing a build would not install", async () => {
    // A lockfile the build refuses: the build says so.
    edit("package-lock.json", "{}");
    expect(await runThemePackagesAhead(await requested())).toBe("not-needed");

    // A Start Theme built with Morph's own configuration, and packages.
    framework.value = "tanstack-start";
    dal.files = startDependencyFixtureFiles()
      .filter(({ path }) => !/^(?:vite\.config|wrangler)\./.test(path))
      .map(({ path, content }) => ({ path, content }));
    expect(await runThemePackagesAhead(await requested())).toBe("not-needed");
    expect(ahead).not.toHaveBeenCalled();
  });

  // An imported Start site is stored with no framework, as every early one.
  it.each(["tanstack-start", null])(
    "installs a Start site's own, recorded as %s",
    async (recorded) => {
      framework.value = recorded;
      dal.files = startDependencyFixtureFiles().map(({ path, content }) => ({
        path,
        content,
      }));
      expect(await runThemePackagesAhead(await requested())).toBe("stored");
    },
  );

  it("says whether the packages are stored, on their way, or neither", async () => {
    const objects = new Map<string, string>();
    bindings.R2_BUCKET = {
      get: async (key: string) =>
        objects.has(key)
          ? { etag: "1", text: async () => objects.get(key)! }
          : null,
    };
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const state = (key?: string) =>
      readThemePackagesState(STOREFRONT, THEME, key);

    // Just saved: queued, and no container has begun.
    dal.savedAt = ago(5_000);
    const first = await state();
    expect(first.state).toBe("installing");
    const key = first.installKey!;
    dal.savedAt = ago(10 * 60_000);
    expect(await state(key)).toEqual({ state: "missing", installKey: key });

    const claim = `theme-deps/v1/${key}/installing`;
    objects.set(claim, JSON.stringify({ owner: "a", at: Date.now() }));
    expect((await state(key)).state).toBe("installing");
    // An installer that died is not waited for.
    objects.set(claim, JSON.stringify({ owner: "a", at: Date.now() - 61_000 }));
    expect((await state(key)).state).toBe("missing");

    objects.set(
      `theme-deps/v1/${key}/manifest.json`,
      JSON.stringify({ parts: [] }),
    );
    expect(await state()).toEqual({ state: "ready", installKey: key });
    dal.savedAt = null;
  });

  it("says why packages are refused, before a preview has to", async () => {
    edit("package-lock.json", "{}");
    const state = await readThemePackagesState(STOREFRONT, THEME);
    expect(state).toMatchObject({ state: "missing", installKey: null });
    expect(state.refusal).toMatch(/package-lock\.json/);
    expect(state.refusal).not.toMatch(/^[A-Z_]+:/);
  });

  it("sends nothing where Themes do not build with packages of their own", () => {
    for (const absent of [
      { MORPH_ASTRO_THEMES: "0", MORPH_NATIVE_START_BUILD: "0" },
      { THEME_PACKAGES_QUEUE: undefined },
      { Sandbox: undefined },
    ]) {
      const before = { ...bindings };
      Object.assign(bindings, absent);
      requestThemePackagesAhead(STOREFRONT, THEME);
      Object.assign(bindings, before);
    }
    expect(pending).toHaveLength(0);
  });

  it("has a queue of its own, with a consumer: on the builds' a publish waits", () => {
    const { value } = parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as {
      value: {
        queues: {
          producers: { binding: string; queue: string }[];
          consumers: { queue: string }[];
        };
      };
    };
    const queueOf = (binding: string) =>
      value.queues.producers.find((p) => p.binding === binding)?.queue;
    const packages = queueOf("THEME_PACKAGES_QUEUE");
    expect(packages).toBeTruthy();
    expect(packages).not.toBe(queueOf("THEME_BUILD_QUEUE"));
    expect(value.queues.consumers.map(({ queue }) => queue)).toContain(
      packages,
    );
  });
});
