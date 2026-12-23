import { astroThemeFiles } from "../theme-framework/astro-native-prerender.fixtures";

/**
 * One Astro Theme written with Astro's own server and routing features, none
 * of Morph's, and what Astro's documentation says each one answers.
 *
 * The same Theme and the same expectations run against the Live Preview's dev
 * server and against the built Worker behind Core's public entry
 * (`native-astro-syntax-gap.publish.test.ts`), so a feature cannot work in one
 * and be missing from the other without a test saying so.
 */

const CONFIG = `import { defineConfig, envField } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";

export default defineConfig({
  site: "https://shop.example",
  output: "server",
  adapter: cloudflare({ imageService: "passthrough", inspectorPort: false }),
  integrations: [react()],
  session: false,
  i18n: { locales: ["en", "fr"], defaultLocale: "en" },
  redirects: {
    "/old-about": "/target",
    "/moved": { status: 308, destination: "/target" },
    "/old-post/[slug]": "/post/[slug]",
  },
  env: {
    schema: {
      SHOP_LABEL: envField.string({ context: "client", access: "public", default: "ENV-CLIENT-DEFAULT" }),
      PAGE_LIMIT: envField.number({ context: "server", access: "public", default: 7 }),
    },
  },
});
`;

const html = (body: string, head = "") =>
  `<html><head><title>compat</title>${head}</head><body>${body}</body></html>\n`;

const page = (frontmatter: string, body: string, head = "") =>
  `---\n${frontmatter}\n---\n${html(body, head)}`;

const FILES: Readonly<Record<string, string>> = {
  "src/middleware.ts": `import { defineMiddleware, sequence } from "astro:middleware";

const tag = defineMiddleware((context, next) => {
  context.locals.tag = "MW-ONE";
  return next();
});
const header = defineMiddleware(async (context, next) => {
  if (context.url.pathname === "/guarded") return new Response("MW-REFUSED", { status: 403 });
  context.locals.tag += "+MW-TWO";
  const response = await next();
  response.headers.set("x-compat-mw", "ran");
  return response;
});
export const onRequest = sequence(tag, header);
`,
  "src/actions/index.ts": `import { ActionError, defineAction } from "astro:actions";
import { z } from "astro/zod";

export const server = {
  subscribe: defineAction({
    accept: "form",
    input: z.object({ email: z.string().email() }),
    handler: async ({ email }) => ({ subscribed: email }),
  }),
  add: defineAction({
    input: z.object({ a: z.number(), b: z.number() }),
    handler: async ({ a, b }) => {
      if (a < 0) throw new ActionError({ code: "FORBIDDEN", message: "ACTION-FORBIDDEN" });
      return { sum: a + b };
    },
  }),
};
`,
  "src/live.config.ts": `import { defineLiveCollection } from "astro:content";

const rows = [{ id: "one", data: { title: "LIVE-ONE" } }, { id: "two", data: { title: "LIVE-TWO" } }];
export const collections = {
  stock: defineLiveCollection({
    loader: {
      name: "stock",
      loadCollection: async () => ({ entries: rows }),
      loadEntry: async ({ filter }) => rows.find((row) => row.id === filter.id),
    },
  }),
};
`,
  "src/pages/target.astro": page(
    "",
    `<p id="target">TARGET {Astro.locals.tag}</p>`,
  ),
  "src/pages/guarded.astro": page("", `<p>GUARDED-PAGE</p>`),
  "src/pages/post/[slug].astro": page("", `<p>POST {Astro.params.slug}</p>`),
  "src/pages/docs/[...path].astro": page(
    "",
    `<p>DOCS [{Astro.params.path ?? "ROOT"}]</p>`,
  ),
  "src/pages/guides/[...path].astro": page(
    `export const prerender = true;
export function getStaticPaths() {
  return [{ params: { path: undefined } }, { params: { path: "start/install" } }];
}`,
    `<p>GUIDE [{Astro.params.path ?? "ROOT"}]</p>`,
  ),
  "src/pages/rewrite.astro": `---\nreturn Astro.rewrite("/target");\n---\n`,
  "src/pages/404.astro": page(
    "export const prerender = true;",
    `<p>CUSTOM-404</p>`,
  ),
  "src/pages/500.astro": page("", `<p>CUSTOM-500</p>`),
  "src/pages/broken.astro": page(
    `throw new Error("compat-broken");`,
    `<p>never</p>`,
  ),
  "src/pages/gone.astro": page(
    `Astro.response.status = 410;\nAstro.response.headers.set("x-compat-page", "gone");`,
    `<p>GONE</p>`,
  ),
  "src/pages/action.astro": page(
    `import { actions } from "astro:actions";
const result = Astro.getActionResult(actions.subscribe);
const called = await Astro.callAction(actions.add, { a: 1, b: 2 });`,
    `<form method="POST" action={actions.subscribe}><input name="email" /></form>
<p id="result">{result ? (result.error ? "ACTION-ERROR " + result.error.code : "ACTION-OK " + result.data.subscribed) : "ACTION-NONE"}</p>
<p id="called">CALLED {called.data?.sum}</p>`,
  ),
  "src/pages/cookie.astro": page(
    `const seen = Astro.cookies.get("compat")?.value ?? "none";
Astro.cookies.set("compat", "crumb", { path: "/", httpOnly: true });`,
    `<p>COOKIE {seen}</p>`,
  ),
  "src/pages/about.astro": page(
    `import { getRelativeLocaleUrl } from "astro:i18n";`,
    `<p>ABOUT {Astro.currentLocale} {Astro.preferredLocale ?? "none"}</p><a href={getRelativeLocaleUrl("fr", "about")}>fr</a>`,
  ),
  "src/pages/fr/about.astro": page("", `<p>A-PROPOS {Astro.currentLocale}</p>`),
  "src/pages/env.astro": page(
    `import { SHOP_LABEL } from "astro:env/client";\nimport { PAGE_LIMIT } from "astro:env/server";`,
    `<p>{SHOP_LABEL} LIMIT-{PAGE_LIMIT}</p><p>SITE {Astro.site?.href}</p>`,
  ),
  "src/pages/stock/[id].astro": page(
    `import { getLiveCollection, getLiveEntry } from "astro:content";
const { entry, error } = await getLiveEntry("stock", Astro.params.id);
const all = await getLiveCollection("stock");
if (error || !entry) return new Response("LIVE-MISSING", { status: 404 });`,
    `<p>{entry.data.title} OF {all.entries?.length}</p>`,
  ),
  "src/pages/note.md": `---\nlayout: ../layouts/Note.astro\ntitle: NOTE-TITLE\n---\n\n## Note heading\n\nA **bold note**.\n`,
  "src/layouts/Note.astro": page(
    "const { frontmatter } = Astro.props;",
    `<h1>{frontmatter.title}</h1><slot />`,
  ),
  "src/pages/partial.astro": `---\nexport const partial = true;\n---\n<li>PARTIAL-ROW</li>\n`,
  "src/pages/islands.astro": page(
    `import Counter from "../islands/Counter.jsx";`,
    `<Counter label="IDLE" client:idle />
<Counter label="VISIBLE" client:visible />
<Counter label="MEDIA" client:media="(min-width: 1px)" />
<Counter label="ONLY" client:only="react"><p slot="fallback">ONLY-FALLBACK</p></Counter>`,
  ),
  "src/islands/Counter.jsx": `import { useState } from "react";
export default function Counter({ label }) {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{"COUNTER-" + label + "-" + count}</button>;
}
`,
  "src/components/Greeting.astro": `---\nconst { name } = Astro.props;\n---\n<p>DEFERRED {name} <slot /></p>\n`,
  "src/pages/deferred.astro": page(
    `import Greeting from "../components/Greeting.astro";`,
    `<Greeting server:defer name="GUEST"><em>DEFERRED-SLOT</em><p slot="fallback">DEFERRED-FALLBACK</p></Greeting>`,
  ),
  "src/pages/transitions.astro": page(
    `import { ClientRouter, fade } from "astro:transitions";`,
    `<h1 transition:name="hero" transition:animate={fade({ duration: "0.1s" })}>TRANSITION-HERO</h1><video transition:persist></video>`,
    `<ClientRouter />`,
  ),
  "src/pages/styled.astro": `---
import "../styles/global.css";
import card from "../styles/card.module.css";
const tone = "rgb(1, 2, 3)";
---
<html><head><title>styled</title></head><body><div class={card.box}>CSS-MODULE</div><p class="scoped">SCOPED</p></body></html>
<style define:vars={{ tone }}>.scoped { color: var(--tone); }</style>
<script>
  import { label } from "../scripts/label.ts";
  document.body.dataset.label = label;
</script>
`,
  "src/styles/global.css": `body { --compat-global: 1; }\n`,
  "src/styles/card.module.css": `.box { --compat-card: 1; }\n`,
  "src/scripts/label.ts": `export const label: string = "SCRIPT-LABEL";\n`,
  "src/components/Slow.astro": `---\nawait new Promise((resolve) => setTimeout(resolve, 1500));\n---\n<p>STREAM-SLOW</p>\n`,
  "src/pages/stream.astro": page(
    `import Slow from "../components/Slow.astro";`,
    `<p>STREAM-SHELL</p><Slow />`,
  ),
  "src/pages/api/echo.ts": `import type { APIRoute } from "astro";
export const GET: APIRoute = ({ url, locals }) =>
  Response.json({ q: url.searchParams.get("q"), tag: (locals as { tag?: string }).tag });
export const POST: APIRoute = async ({ request }) =>
  Response.json({ posted: await request.json() }, { status: 201 });
export const ALL: APIRoute = ({ request }) => new Response("ALL " + request.method);
`,
  "src/pages/api/items/[id].json.ts": `import type { APIRoute } from "astro";
export const GET: APIRoute = ({ params }) => Response.json({ id: params.id });
`,
  "src/pages/api/go.ts": `import type { APIRoute } from "astro";
export const GET: APIRoute = ({ redirect }) => redirect("/target", 307);
`,
  "src/pages/rss.xml.ts": `export const prerender = true;
export const GET = ({ site }: { site: URL }) =>
  new Response("<rss><channel><link>" + site.href + "</link></channel></rss>", { headers: { "content-type": "application/xml" } });
`,
  "src/pages/feeds/[name].json.ts": `export const prerender = true;
export const getStaticPaths = () => [{ params: { name: "new" }, props: { count: 3 } }];
export const GET = ({ params, props }: { params: { name: string }; props: { count: number } }) =>
  Response.json({ feed: params.name, count: props.count });
`,
};

export const NATIVE_COMPAT_ASTRO_FILES = astroThemeFiles({
  config: CONFIG,
  pages: [],
  extra: Object.entries(FILES).map(([path, content]) => ({ path, content })),
}).filter(({ path }) => path !== "src/pages/ssr.astro");

/** A response as a visitor gets it; redirects are not followed. */
export type NativeCompatFetch = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

type Answer = Readonly<{
  status: number;
  headers: Headers;
  body: string;
}>;

export type NativeCompatAstroCase = Readonly<{
  name: string;
  /** What the feature answers; compared with what it should, field by field. */
  read: (fetchPath: NativeCompatFetch, origin: string) => Promise<unknown>;
  expected: unknown;
}>;

const answer = async (response: Response): Promise<Answer> => ({
  status: response.status,
  headers: response.headers,
  body: await response.text(),
});

/** The text a visitor reads: no scripts, styles or comments. */
const visible = (body: string) =>
  body
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const text =
  (path: string, init?: RequestInit): NativeCompatAstroCase["read"] =>
  async (get) => {
    const { status, body } = await answer(await get(path, init));
    return { status, text: visible(body) };
  };

const redirect =
  (path: string): NativeCompatAstroCase["read"] =>
  async (get) => {
    const response = await get(path);
    await response.body?.cancel();
    const location = response.headers.get("location");
    return {
      status: response.status,
      location: location && new URL(location, "https://shop.example").pathname,
    };
  };

export const NATIVE_COMPAT_ASTRO_CASES: readonly NativeCompatAstroCase[] = [
  {
    name: "sequenced middleware, its locals and its response header",
    read: async (get) => {
      const { headers, body } = await answer(await get("/target"));
      return { header: headers.get("x-compat-mw"), text: visible(body) };
    },
    expected: { header: "ran", text: "TARGET MW-ONE+MW-TWO" },
  },
  {
    name: "a middleware that answers itself",
    read: text("/guarded"),
    expected: { status: 403, text: "MW-REFUSED" },
  },
  {
    name: "redirects in astro.config",
    read: redirect("/old-about"),
    expected: { status: 301, location: "/target" },
  },
  {
    name: "a config redirect with its own status",
    read: redirect("/moved"),
    expected: { status: 308, location: "/target" },
  },
  {
    name: "a dynamic config redirect",
    read: redirect("/old-post/first"),
    expected: { status: 301, location: "/post/first" },
  },
  {
    name: "an endpoint's redirect()",
    read: redirect("/api/go"),
    expected: { status: 307, location: "/target" },
  },
  {
    name: "Astro.rewrite",
    read: text("/rewrite"),
    expected: { status: 200, text: "TARGET MW-ONE+MW-TWO" },
  },
  {
    name: "an on-demand dynamic route",
    read: text("/post/hello"),
    expected: { status: 200, text: "POST hello" },
  },
  {
    name: "an on-demand rest route, nested",
    read: text("/docs/a/b"),
    expected: { status: 200, text: "DOCS [a/b]" },
  },
  {
    name: "an on-demand rest route, at its root",
    read: text("/docs"),
    expected: { status: 200, text: "DOCS [ROOT]" },
  },
  {
    name: "a prerendered rest route, nested",
    read: text("/guides/start/install/"),
    expected: { status: 200, text: "GUIDE [start/install]" },
  },
  {
    name: "a prerendered rest route, at its root",
    read: text("/guides/"),
    expected: { status: 200, text: "GUIDE [ROOT]" },
  },
  {
    name: "a custom, prerendered 404 page",
    read: text("/no-such-page"),
    expected: { status: 404, text: "CUSTOM-404" },
  },
  {
    name: "a custom 500 page",
    read: text("/broken"),
    expected: { status: 500, text: "CUSTOM-500" },
  },
  {
    name: "Astro.response status and headers",
    read: async (get) => {
      const { status, headers } = await answer(await get("/gone"));
      return { status, header: headers.get("x-compat-page") };
    },
    expected: { status: 410, header: "gone" },
  },
  {
    name: "Astro.callAction, with no action submitted",
    read: text("/action"),
    expected: { status: 200, text: "ACTION-NONE CALLED 3" },
  },
  {
    name: "an HTML form posted to an action",
    read: async (get, origin) =>
      text("/action?_action=subscribe", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=a%40b.co",
      })(get, origin),
    expected: { status: 200, text: "ACTION-OK a@b.co CALLED 3" },
  },
  {
    name: "a form post whose input the action refuses",
    read: async (get, origin) =>
      text("/action?_action=subscribe", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=nope",
      })(get, origin),
    expected: { status: 400, text: "ACTION-ERROR BAD_REQUEST CALLED 3" },
  },
  {
    name: "a form post from another origin (Astro's checkOrigin)",
    read: async (get) => {
      const response = await get("/action?_action=subscribe", {
        method: "POST",
        headers: {
          origin: "https://elsewhere.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=a%40b.co",
      });
      await response.body?.cancel();
      return response.status;
    },
    expected: 403,
  },
  {
    name: "an action called as the client calls it (JSON)",
    read: async (get, origin) => {
      const call = async (a: number) => {
        const response = await get("/_actions/add", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ a, b: 2 }),
        });
        return { status: response.status, body: await response.text() };
      };
      const good = await call(40);
      const refused = await call(-1);
      return {
        good: { status: good.status, sum: /42/.test(good.body) },
        refused: {
          status: refused.status,
          message: refused.body.includes("ACTION-FORBIDDEN"),
        },
      };
    },
    expected: {
      good: { status: 200, sum: true },
      refused: { status: 403, message: true },
    },
  },
  {
    name: "Astro.cookies, read and set",
    read: async (get) => {
      const first = await answer(await get("/cookie"));
      const second = await answer(
        await get("/cookie", { headers: { cookie: "compat=crumb" } }),
      );
      return {
        first: visible(first.body),
        set: first.headers.get("set-cookie"),
        second: visible(second.body),
      };
    },
    expected: {
      first: "COOKIE none",
      set: "compat=crumb; Path=/; HttpOnly",
      second: "COOKIE crumb",
    },
  },
  {
    name: "i18n routing: the default locale, the preferred locale and a localized link",
    read: async (get) => {
      const { status, body } = await answer(
        await get("/about", { headers: { "accept-language": "fr,en;q=0.5" } }),
      );
      return {
        status,
        text: visible(body),
        link: /<a[^>]* href="([^"]+)"/.exec(body)?.[1],
      };
    },
    expected: { status: 200, text: "ABOUT en fr fr", link: "/fr/about/" },
  },
  {
    name: "i18n routing: a prefixed locale",
    read: text("/fr/about"),
    expected: { status: 200, text: "A-PROPOS fr" },
  },
  {
    name: "astro:env defaults and Astro.site",
    read: text("/env"),
    expected: {
      status: 200,
      text: "ENV-CLIENT-DEFAULT LIMIT-7 SITE https://shop.example/",
    },
  },
  {
    name: "a live collection entry",
    read: text("/stock/two"),
    expected: { status: 200, text: "LIVE-TWO OF 2" },
  },
  {
    name: "a live collection entry that does not exist",
    read: text("/stock/none"),
    expected: { status: 404, text: "LIVE-MISSING" },
  },
  {
    name: "a Markdown page with a layout",
    read: async (get) => {
      const { status, body } = await answer(await get("/note"));
      return {
        status,
        title:
          body.includes("<h1>NOTE-TITLE</h1>") ||
          /<h1[^>]*>NOTE-TITLE</.test(body),
        heading: /<h2 id="note-heading"[^>]*>/.test(body),
        bold: /<strong[^>]*>bold note<\/strong>/.test(body),
      };
    },
    expected: { status: 200, title: true, heading: true, bold: true },
  },
  {
    name: "a page partial",
    read: async (get) => {
      const { status, body } = await answer(await get("/partial"));
      return { status, doctype: /<!doctype/i.test(body), text: visible(body) };
    },
    expected: { status: 200, doctype: false, text: "PARTIAL-ROW" },
  },
  {
    name: "client:idle, client:visible, client:media and client:only islands",
    read: async (get) => {
      const { status, body } = await answer(await get("/islands"));
      const islands = body.match(/<astro-island\b[^>]*>/g) ?? [];
      const scripts = await Promise.all(
        islands.map(async (island) => {
          const url = /component-url="([^"]+)"/.exec(island)?.[1];
          if (!url) return "none";
          const response = await get(url.replaceAll("&amp;", "&"));
          await response.body?.cancel();
          return response.status;
        }),
      );
      return {
        status,
        directives: islands.map(
          (island) => /client="([^"]+)"/.exec(island)?.[1],
        ),
        scripts,
        text: visible(body.replace(/<template\b[\s\S]*?<\/template>/g, "")),
      };
    },
    expected: {
      status: 200,
      directives: ["idle", "visible", "media", "only"],
      scripts: [200, 200, 200, 200],
      text: "COUNTER-IDLE-0 COUNTER-VISIBLE-0 COUNTER-MEDIA-0 ONLY-FALLBACK",
    },
  },
  {
    name: "a server island: its fallback, then its own request with props and slot",
    read: async (get) => {
      const { body } = await answer(await get("/deferred"));
      const url = /["'](\/_server-islands\/Greeting\?[^"']+)["']/.exec(
        body,
      )?.[1];
      const island = url
        ? await answer(await get(url.replaceAll("&amp;", "&")))
        : null;
      return {
        page: visible(body),
        island: island && { status: island.status, text: visible(island.body) },
      };
    },
    expected: {
      page: "DEFERRED-FALLBACK",
      island: { status: 200, text: "DEFERRED GUEST DEFERRED-SLOT" },
    },
  },
  {
    name: "<ClientRouter /> and transition directives",
    read: async (get) => {
      const { status, body } = await answer(await get("/transitions"));
      return {
        status,
        enabled: body.includes('name="astro-view-transitions-enabled"'),
        scope: /<h1[^>]*data-astro-transition-scope=/.test(body),
        persist: /<video[^>]*data-astro-transition-persist/.test(body),
      };
    },
    expected: { status: 200, enabled: true, scope: true, persist: true },
  },
  {
    name: "global CSS, a CSS module, define:vars and a bundled <script>",
    read: async (get) => {
      const { status, body } = await answer(await get("/styled"));
      const linked = await Promise.all(
        [
          ...body.matchAll(/<(?:link|script)[^>]+(?:href|src)="(\/[^"]+)"/g),
        ].map(
          async (match) =>
            (await answer(await get(match[1]!.replaceAll("&amp;", "&")))).body,
        ),
      );
      const all = [body, ...linked].join("\n");
      return {
        status,
        moduleClass: /<div[^>]* class="[^"]*box[^"]*"/.test(body),
        global: all.includes("--compat-global"),
        card: all.includes("--compat-card"),
        vars: body.includes("--tone"),
        script: /SCRIPT-LABEL|scripts\/label\.ts/.test(all),
      };
    },
    expected: {
      status: 200,
      moduleClass: true,
      global: true,
      card: true,
      vars: true,
      script: true,
    },
  },
  {
    name: "HTML streamed before a slow component is done",
    read: async (get) => {
      const response = await get("/stream");
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes("STREAM-SHELL")) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      const early = !received.includes("STREAM-SLOW");
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      return { early, complete: received.includes("STREAM-SLOW") };
    },
    expected: { early: true, complete: true },
  },
  {
    name: "an endpoint's GET, POST and ALL",
    read: async (get, origin) => {
      const read = async (init?: RequestInit) => {
        const { status, body } = await answer(await get("/api/echo?q=1", init));
        return `${status} ${body}`;
      };
      return [
        await read(),
        await read({
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: '{"n":1}',
        }),
        await read({ method: "DELETE", headers: { origin } }),
      ];
    },
    expected: [
      '200 {"q":"1","tag":"MW-ONE+MW-TWO"}',
      '201 {"posted":{"n":1}}',
      "200 ALL DELETE",
    ],
  },
  {
    name: "a dynamic endpoint",
    read: async (get) => (await answer(await get("/api/items/7.json"))).body,
    expected: '{"id":"7"}',
  },
  {
    name: "prerendered endpoints: a feed, and getStaticPaths with props",
    read: async (get) => {
      const feed = await answer(await get("/rss.xml"));
      const json = await answer(await get("/feeds/new.json"));
      return {
        feed: `${feed.status} ${feed.body}`,
        json: `${json.status} ${json.body}`,
      };
    },
    expected: {
      feed: "200 <rss><channel><link>https://shop.example/</link></channel></rss>",
      json: '200 {"feed":"new","count":3}',
    },
  },
];
