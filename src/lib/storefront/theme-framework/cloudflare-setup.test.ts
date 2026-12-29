import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_SETUP_COMPATIBILITY_DATE,
  planCloudflareSetup,
  setManifestVersions,
} from "./cloudflare-setup";

const START = "1.169.3";

function lock(packages: Record<string, string>) {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": {},
      ...Object.fromEntries(
        Object.entries(packages).map(([name, version]) => [
          `node_modules/${name}`,
          { version },
        ]),
      ),
    },
  });
}

const DASHBOARD = `import { devtools } from '@tanstack/devtools-vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { nitro } from 'nitro/vite';

export default defineConfig({
  server: { port: 3000 },
  plugins: [
    // Must come first.
    devtools(),
    tanstackStart(),
    nitro({ preset: process.env.SERVER_PRESET }),
    viteReact()
  ]
});
`;

const NETLIFY = `import netlify from '@netlify/vite-plugin-tanstack-start'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { defineConfig } from 'vite'

const isHosted = Boolean(process.env.NETLIFY)

export default defineConfig({
	plugins: [
		...(isHosted ? [netlify()] : []),

		tanstackStart({ prerender: { enabled: isHosted } }),
	],
})
`;

function start(
  config: string,
  extra: Record<string, string | null> = {},
  versions: Record<string, string> = {},
) {
  const files: Record<string, string | null> = {
    "vite.config.ts": config,
    "package.json": `{
  "name": "@acme/My Dashboard",
  "scripts": { "build": "vite build" },
  "dependencies": {
    "@tanstack/react-start": "^${START}",
    "nitro": "^3.0.0"
  },
  "devDependencies": {
    "vite": "^8.3.4"
  }
}
`,
    "package-lock.json": lock({
      "@tanstack/react-start": START,
      vite: "8.3.8",
      ...versions,
    }),
    "src/router.tsx": "export {}",
    ...extra,
  };
  return planCloudflareSetup(
    Object.entries(files).flatMap(([path, content]) =>
      content === null ? [] : [{ path, content }],
    ),
  );
}

function ready(plan: ReturnType<typeof planCloudflareSetup>) {
  if (plan.kind !== "ready") throw new Error(JSON.stringify(plan));
  return {
    ...plan,
    file: (path: string) =>
      plan.edits.find((edit) => edit.path === path)?.content,
  };
}

describe("a TanStack Start project set up for another host", () => {
  it("gets the Cloudflare plugin before Start's, and Nitro is taken out", () => {
    const plan = ready(start(DASHBOARD));
    expect(plan.file("vite.config.ts")).toBe(
      DASHBOARD.replace("import { nitro } from 'nitro/vite';\n", "")
        .replace("    nitro({ preset: process.env.SERVER_PRESET }),\n", "")
        .replace(
          "    tanstackStart(),",
          `    cloudflare({ viteEnvironment: { name: "ssr" } }),\n    tanstackStart(),`,
        )
        .replace(
          /^/,
          "import { cloudflare } from '@cloudflare/vite-plugin';\n",
        ),
    );
    expect(plan.removes).toEqual(["Nitro (nitro() in vite.config.ts)"]);
    expect(JSON.parse(plan.file("wrangler.jsonc")!)).toEqual({
      $schema: "node_modules/wrangler/config-schema.json",
      name: "acme-my-dashboard",
      compatibility_date: CLOUDFLARE_SETUP_COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      main: "@tanstack/react-start/server-entry",
      observability: { enabled: true },
    });
    expect(plan.packages.map(({ name, from }) => [name, from])).toEqual([
      ["@cloudflare/vite-plugin", null],
      ["wrangler", null],
    ]);
    const manifest = JSON.parse(plan.file("package.json")!);
    expect(manifest.devDependencies).toEqual({
      vite: "^8.3.4",
      "@cloudflare/vite-plugin": plan.packages[0]!.version,
      wrangler: plan.packages[1]!.version,
    });
    expect(manifest.scripts).toEqual({ build: "vite build" });
  });

  it("keeps a plugin that only that host's builds turn on", () => {
    const plan = ready(start(NETLIFY));
    expect(plan.file("vite.config.ts")).toContain(
      "...(isHosted ? [netlify()] : []),",
    );
    expect(plan.file("vite.config.ts")).toContain(
      '\t\tcloudflare({ viteEnvironment: { name: "ssr" } }),\n\t\ttanstackStart({',
    );
    expect(plan.removes).toEqual([]);
    expect(plan.notices).toContainEqual(expect.stringContaining("vite.config.ts reads NETLIFY"));
  });

  it("goes before parentheses around Start, not into them", () => {
    const plan = ready(start(DASHBOARD.replace("tanstackStart()", "(tanstackStart())")));
    expect(plan.file("vite.config.ts")).toMatch(/cloudflare\(\{[^\n]*\}\),\s*\(tanstackStart\(\)\)/);
  });

  it("runs the project's own server entry", () => {
    const plan = ready(
      start(NETLIFY, { "src/server.ts": "export default {}" }),
    );
    expect(JSON.parse(plan.file("wrangler.jsonc")!).main).toBe(
      "./src/server.ts",
    );
  });

  it("raises a locked Vite that has a known security problem, and says from what", () => {
    const plan = ready(start(DASHBOARD, {}, { vite: "8.1.6" }));
    expect(plan.packages).toContainEqual({
      name: "vite",
      version: "8.3.8",
      from: "^8.3.4",
    });
    expect(JSON.parse(plan.file("package.json")!).devDependencies.vite).toBe(
      "8.3.8",
    );
  });

  it("says which build steps will not run and which host file is not read", () => {
    const plan = ready(
      start(DASHBOARD, { "vercel.json": '{"framework":"tanstack-start"}' }),
    );
    expect(plan.notices).toEqual([
      expect.stringContaining("Look at a Build Preview before the first publish"),
      "vercel.json stays in the project and is not read on Cloudflare.",
    ]);
  });

  it("reads a config held in a constant and one a function returns", () => {
    for (const config of [
      DASHBOARD.replace(
        "export default defineConfig({",
        "const config = defineConfig({",
      ).replace(/\}\);\n$/, "});\nexport default config;\n"),
      DASHBOARD.replace(
        "defineConfig({\n",
        "defineConfig(({ mode }) => ({\n",
      ).replace(/\}\);\n$/, "}));\n"),
      DASHBOARD.replace(
        "defineConfig({\n",
        "defineConfig(() => { return {\n",
      ).replace(/\}\);\n$/, "} });\n"),
    ]) {
      expect(ready(start(config)).file("vite.config.ts")).toContain(
        "cloudflare({",
      );
    }
  });

  it.each<[string, string, Record<string, string | null>, string]>([
    [
      "Nitro options",
      DASHBOARD.replace(
        "preset: process.env.SERVER_PRESET",
        "routeRules: {}, vercel: {}",
      ),
      {},
      "routeRules, vercel",
    ],
    [
      "a Nitro config file",
      DASHBOARD,
      { "nitro.config.ts": "" },
      "nitro.config.ts",
    ],
    [
      "Nitro server files",
      DASHBOARD,
      { "server/api/a.ts": "" },
      "server/api/a.ts",
    ],
    [
      "Nitro used in the site",
      DASHBOARD,
      { "src/lib/kv.ts": 'import { useStorage } from "nitro/storage"' },
      'src/lib/kv.ts imports "nitro/storage"',
    ],
    [
      "Netlify's options",
      NETLIFY.replace(
        "...(isHosted ? [netlify()] : [])",
        "netlify({ edgeSSR: true })",
      ),
      {},
      "edgeSSR",
    ],
    [
      "a condition that is not the host's own",
      NETLIFY.replace("process.env.NETLIFY", "process.env.HOSTED"),
      {},
      "Netlify adapter in a form",
    ],
    [
      "plugins from elsewhere",
      DASHBOARD.replace("plugins: [", "plugins: more, x: ["),
      {},
      "does not list its plugins",
    ],
    [
      "a spread that may replace the plugins",
      DASHBOARD.replace("  ]\n});", "  ],\n  ...shared\n});"),
      {},
      "after any spread",
    ],
    [
      "Start not called directly",
      DASHBOARD.replace("    tanstackStart(),", "    ...[tanstackStart()],"),
      {},
      "tanstackStart() once",
    ],
    [
      "a source folder of its own",
      DASHBOARD.replace("tanstackStart()", 'tanstackStart({ srcDirectory: "app" })'),
      {},
      "sets srcDirectory",
    ],
    [
      "a server entry of its own",
      DASHBOARD.replace("tanstackStart()", 'tanstackStart({ server: { entry: "./worker.ts" } })'),
      {},
      "sets server.entry",
    ],
    [
      "Start options it cannot read",
      DASHBOARD.replace("tanstackStart()", "tanstackStart(options())"),
      {},
      "options Morph cannot read",
    ],
    [
      "the name taken",
      DASHBOARD.replace("devtools(),", "devtools(), cloudflare,"),
      {},
      'the name "cloudflare"',
    ],
    [
      "two configs",
      DASHBOARD,
      { "vite.config.js": DASHBOARD },
      "more than one config",
    ],
    ["no lockfile", DASHBOARD, { "package-lock.json": null }, "no lockfile"],
    [
      "Vercel's crons",
      DASHBOARD,
      { "vercel.json": '{"crons":[],"framework":"x"}' },
      "vercel.json sets crons",
    ],
    [
      "Netlify's redirects",
      NETLIFY,
      { "netlify.toml": '[build]\ncommand = "x"\n[[redirects]]\nfrom = "/a"' },
      "netlify.toml sets redirects",
    ],
    [
      "Netlify's functions",
      NETLIFY,
      { "netlify/functions/a.ts": "" },
      "only on Netlify",
    ],
  ])("refuses %s", (_label, config, extra, message) => {
    expect(start(config, extra)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining(message),
    });
  });

  it("refuses a Start older than any Morph builds", () => {
    expect(
      start(DASHBOARD, {}, { "@tanstack/react-start": "1.120.0" }),
    ).toMatchObject({
      kind: "refused",
      message: expect.stringContaining(
        "installs @tanstack/react-start 1.120.0",
      ),
    });
  });

  it("leaves a project with a Cloudflare setup of its own, and its own result, alone", () => {
    for (const path of [
      "wrangler.jsonc",
      "wrangler.toml",
      "cloudflare.config.ts",
    ]) {
      expect(start(DASHBOARD, { [path]: "" })).toEqual({ kind: "none" });
    }
    const plan = ready(start(DASHBOARD));
    expect(
      start(
        DASHBOARD,
        Object.fromEntries(plan.edits.map((edit) => [edit.path, edit.content])),
      ),
    ).toEqual({ kind: "none" });
    expect(
      start(
        DASHBOARD.replace(
          "preset: process.env.SERVER_PRESET",
          'preset: "cloudflare-module", cloudflare: { wrangler: { name: "a", compatibility_date: "2026-01-01" } }',
        ),
        {
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "package-lock.json": null,
        },
      ),
    ).toEqual({ kind: "none" });
  });
});

function astro(
  config: string,
  extra: Record<string, string> = {},
  version = "7.4.4",
) {
  const files: Record<string, string> = {
    "astro.config.mjs": config,
    "package.json": `{"name":"blog","dependencies":{"astro":"^7.4.0"}}`,
    "package-lock.json": lock({ astro: version }),
    "src/pages/index.astro":
      "---\nexport const prerender = false;\n---\n<p>hi</p>",
    ...extra,
  };
  return planCloudflareSetup(
    Object.entries(files).map(([path, content]) => ({ path, content })),
  );
}

describe("an Astro project set up for another host", () => {
  const NODE = `import { defineConfig } from "astro/config";
import node from "@astrojs/node";

export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
});
`;

  it("has its adapter replaced", () => {
    const plan = ready(astro(NODE));
    expect(plan.file("astro.config.mjs")).toBe(
      `import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "server",
  adapter: cloudflare(),
});
`,
    );
    expect(plan.removes).toEqual([
      "the Node.js adapter (@astrojs/node in astro.config.mjs)",
    ]);
    expect(plan.packages.map(({ name }) => name)).toEqual([
      "@astrojs/cloudflare",
      "wrangler",
    ]);
    expect(plan.edits.map(({ path }) => path)).toEqual([
      "astro.config.mjs",
      "package.json",
    ]);
  });

  it("gets the adapter of its own Astro", () => {
    expect(ready(astro(NODE, {}, "7.5.2")).packages).toEqual([
      { name: "@astrojs/cloudflare", version: "15.0.0", from: null },
    ]);
  });

  it("is given one where a page needs a server and none is named", () => {
    expect(
      ready(
        astro(
          `import { defineConfig } from "astro/config";\nexport default defineConfig({\n  site: "https://a.example",\n});\n`,
        ),
      ).file("astro.config.mjs"),
    ).toContain(
      'defineConfig({\n  adapter: cloudflare(),\n  site: "https://a.example",',
    );
    expect(
      ready(astro("export default {};\n")).file("astro.config.mjs"),
    ).toContain("export default { adapter: cloudflare() };");
  });

  it("stays as it is when every page is static", () => {
    expect(
      astro("export default {};\n", { "src/pages/index.astro": "<p>hi</p>" }),
    ).toEqual({ kind: "none" });
  });

  it.each([
    [
      "the host's options",
      NODE.replace(
        "node({ mode",
        "node({ experimentalStaticHeaders: true, mode",
      ),
      "7.4.4",
      "experimentalStaticHeaders",
    ],
    [
      "an adapter it does not know",
      NODE.replace("@astrojs/node", "astro-deno"),
      "7.4.4",
      "an adapter Morph cannot replace",
    ],
    ["Astro 5", NODE, "5.14.0", "installs astro 5.14.0"],
  ])("is refused for %s", (_label, config, version, message) => {
    expect(astro(config, {}, version)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining(message),
    });
  });
});

describe("package.json", () => {
  it("keeps everything else as it was written", () => {
    const source = `{\n\t"name": "x",\n\t"files": ["a", "b"],\n\t"devDependencies": {\n\t\t"vite": "8.1.6"\n\t}\n}`;
    expect(
      setManifestVersions(source, { vite: "8.3.8", wrangler: "4.0.0" }),
    ).toBe(
      `{\n\t"name": "x",\n\t"files": ["a", "b"],\n\t"devDependencies": {\n\t\t"vite": "8.3.8",\n\t\t"wrangler": "4.0.0"\n\t}\n}`,
    );
  });

  it("adds devDependencies where there is none", () => {
    for (const source of [
      '{\n  "name": "x"\n}\n',
      '{\n  "name": "x",\n  "devDependencies": {}\n}\n',
    ]) {
      expect(setManifestVersions(source, { a: "1.0.0" })).toBe(
        '{\n  "name": "x",\n  "devDependencies": {\n    "a": "1.0.0"\n  }\n}\n',
      );
    }
  });
});
