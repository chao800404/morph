// @vitest-environment jsdom
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  planGoogleTag,
  planGoogleTagRemoval,
  readGoogleTagState,
  type GoogleTagPlan,
} from "./google-tag-install";
import {
  asEventName,
  DEFAULT_GOOGLE_TAG_TEXTS,
  GOOGLE_TAG_PATH,
  googleTagSettingsSchema,
} from "./google-tag-settings";
import { googleTagSource, readGoogleTagSettings } from "./google-tag-source";

const settings = {
  id: "G-ABCD1234",
  askFirst: true,
  ...DEFAULT_GOOGLE_TAG_TEXTS,
};
const ROOT = `import { createRootRoute } from "@tanstack/react-router";
import css from "../styles.css?url";

export const Route = createRootRoute({});
`;
const LAYOUT = `---
// </body> in a comment
const { title } = Astro.props;
---
<html lang="en">
  <head><title>{title}</title></head>
  <body>
    <slot />
    <!-- </body> -->
  </body>
</html>
`;

type File = { path: string; content: string };
const applied = (files: File[], plan: GoogleTagPlan): File[] => {
  if (!plan.ok) throw new Error(plan.reason);
  const kept = new Map(files.map((file) => [file.path, file.content]));
  for (const { path, after } of plan.changes) {
    if (after === null) kept.delete(path);
    else kept.set(path, after);
  }
  return [...kept].map(([path, content]) => ({ path, content }));
};

describe("installing the tag", () => {
  it.each([
    [
      "start",
      "src/routes/__root.tsx",
      ROOT,
      `import css from "../styles.css?url";
import { startGoogleTag } from "../google-tag";

startGoogleTag();
`,
    ],
    [
      "astro",
      "src/layouts/Base.astro",
      LAYOUT,
      `    <!-- </body> -->
    <script>
      import { startGoogleTag } from "../google-tag";
      startGoogleTag();
    </script>
  </body>`,
    ],
  ])(
    "adds a call to a %s site, and takes it out again",
    (framework, path, content, call) => {
      const files = [
        { path, content },
        { path: "README.md", content: "Uses googletagmanager.com" },
      ];
      const installed = applied(
        files,
        planGoogleTag({ framework, files, settings }),
      );
      expect(installed.find((file) => file.path === path)!.content).toContain(
        call,
      );
      expect(readGoogleTagState(installed)).toMatchObject({
        installed: settings,
        others: [],
      });

      // Deleting only the file does not make a second call.
      const without = installed.filter((file) => file.path !== GOOGLE_TAG_PATH);
      const again = planGoogleTag({ framework, files: without, settings });
      expect(again.ok && again.changes.map((change) => change.path)).toEqual([
        GOOGLE_TAG_PATH,
      ]);

      // Other settings change the one file only.
      const next = { ...settings, id: "GTM-ABC123" };
      const changed = planGoogleTag({
        framework,
        files: installed,
        settings: next,
      });
      expect(
        changed.ok && changed.changes.map((change) => change.path),
      ).toEqual([GOOGLE_TAG_PATH]);

      expect(
        applied(
          installed,
          planGoogleTagRemoval({ framework, files: installed }),
        ),
      ).toEqual(files);
    },
  );

  it("is refused beside another tag, and where no document is certain", () => {
    const files = [
      { path: "src/routes/__root.tsx", content: ROOT },
      {
        path: "src/analytics.ts",
        content: `\nexport const id = "G-OTHER12345";`,
      },
    ];
    expect(planGoogleTag({ framework: null, files, settings })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("src/analytics.ts, line 2"),
    });
    expect(
      planGoogleTag({
        framework: "astro",
        files: [{ path: "src/pages/index.astro", content: "<h1>Hi</h1>" }],
        settings,
      }).ok,
    ).toBe(false);
  });

  it("is not removed while the site calls it in its own way", () => {
    const files = applied(
      [{ path: "src/routes/__root.tsx", content: ROOT }],
      planGoogleTag({
        framework: null,
        files: [{ path: "src/routes/__root.tsx", content: ROOT }],
        settings,
      }),
    );
    files.push({
      path: "src/buy.tsx",
      content: `import { trackEvent } from "./google-tag";\ntrackEvent("purchase");`,
    });
    expect(planGoogleTagRemoval({ framework: null, files })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("src/buy.tsx"),
    });
    expect(readGoogleTagState(files).events).toEqual(["purchase"]);
  });

  it("keeps any text of the question as text", () => {
    const odd = { ...settings, message: 'A "quote"; </script>\nconst x = `1`' };
    expect(readGoogleTagSettings(googleTagSource(odd))).toEqual(odd);
    expect(
      googleTagSettingsSchema.safeParse({ ...settings, id: "UA-1" }).success,
    ).toBe(false);
  });
});

it("writes an event's name as Google takes it", () => {
  expect(asEventName(" Sign up! ")).toBe("Sign_up");
  expect(asEventName("2 trials")).toBe("trials");
  expect(asEventName("註冊")).toBe("");
});

describe("the tag on a page", () => {
  const load = async (
    over: Partial<typeof settings> = {},
    host = "shop.test",
  ) => {
    const code = ts.transpile(googleTagSource({ ...settings, ...over }), {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    });
    const module = {
      exports: {} as Record<string, (...args: unknown[]) => void>,
    };
    new Function("module", "exports", "location", code)(
      module,
      module.exports,
      {
        hostname: host,
        reload: vi.fn(),
      },
    );
    module.exports.startGoogleTag!();
    await vi.advanceTimersByTimeAsync(1);
    return module.exports;
  };
  const scripts = () =>
    [...document.querySelectorAll("script")].map(({ src }) => src);
  const sent = () =>
    (
      (window as unknown as { dataLayer?: ArrayLike<unknown>[] }).dataLayer ??
      []
    ).map((entry) => (entry.length === undefined ? entry : Array.from(entry)));

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    document.head.innerHTML = "";
    document.body.innerHTML = `<a data-ga-event="sign_up">Join</a>`;
    delete (window as unknown as Record<string, unknown>).__googleTagStarted;
    delete (window as unknown as Record<string, unknown>).dataLayer;
  });
  afterEach(() => vi.useRealTimers());

  it("asks Google for nothing until the visitor agrees", async () => {
    const { trackEvent } = await load();
    trackEvent!("early");
    expect(scripts()).toEqual([]);
    expect(sent()).toEqual([]);
    [...document.querySelectorAll("button")]
      .find(({ textContent }) => textContent === "Accept")!
      .click();
    expect(scripts()).toEqual([
      "https://www.googletagmanager.com/gtag/js?id=G-ABCD1234",
    ]);
    expect(document.querySelector("#google-tag-consent")).toBeNull();
    document.querySelector("a")!.click();
    expect(sent().at(-1)).toEqual(["event", "sign_up", { link_text: "Join" }]);
  });

  it("does not ask again after a no", async () => {
    await load();
    [...document.querySelectorAll("button")][0]!.click();
    delete (window as unknown as Record<string, unknown>).__googleTagStarted;
    await load();
    expect(document.querySelector("#google-tag-consent")).toBeNull();
    expect(scripts()).toEqual([]);
  });

  it("measures no preview", async () => {
    for (const host of [
      `pv-${"a".repeat(32)}.shop.test`,
      `bp-${"a".repeat(40)}.shop.test`,
      `5173-${"a".repeat(32)}-x_1.shop.test`,
      "localhost",
    ]) {
      await load({ askFirst: false }, host);
    }
    expect(scripts()).toEqual([]);
    await load({ askFirst: false, id: "GTM-ABC123" });
    expect(scripts()).toEqual([
      "https://www.googletagmanager.com/gtm.js?id=GTM-ABC123",
    ]);
  });
});
