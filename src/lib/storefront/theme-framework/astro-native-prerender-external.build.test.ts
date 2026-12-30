// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { astroThemeFiles } from "./astro-native-prerender.fixtures";
import { siteSecretPlaceholder } from "../external-hosts/site-secret-placeholder";
import {
  astroExternalHosts,
  SITE_SECRET_PLACEHOLDERS_ENV,
} from "./astro-native-prerender";
import {
  astroToolchainInstalled,
  runAstroPrerenderBuild,
} from "./astro-native-prerender.test-support";

/**
 * A page that reads another host while a real `astro build` prerenders it,
 * with a server standing where the Worker answers a build container.
 */
const BUILD = { timeout: 200_000 };
const asked: string[] = [];
const keys: string[] = [];
let gateway: http.Server;
let externalGateway = "";

beforeAll(async () => {
  gateway = http.createServer((req, res) => {
    const url = String(req.headers["x-morph-external-url"]);
    asked.push(`${req.method} ${url}`);
    if (req.headers.authorization) keys.push(req.headers.authorization);
    if (new URL(url).hostname !== "api.example.com")
      return res
        .writeHead(403, { "x-morph-external-refused": "NOT_APPROVED" })
        .end();
    if (url.endsWith("/old"))
      return res.writeHead(302, { location: "/items" }).end();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ name: "FROM-THE-API" }));
  });
  await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
  externalGateway = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});
afterAll(() => gateway?.close());

const page = (path: string, script: string) => ({
  path,
  content: `---\nexport const prerender = true;\n${script}\n---\n<p>{name}</p>\n`,
});
const READ = `const { name } = await (await fetch("https://api.example.com/old")).json();`;
const REFUSED = `const { name } = await (await fetch("https://other.example.net/")).json();`;
const CAUGHT = `let name = "OWN-FALLBACK"; try { name = await (await fetch("https://other.example.net/")).text(); } catch {}`;

/** Astro's own static renderer, and the Cloudflare adapter's Worker. */
const lanes = {
  static: astroThemeFiles({ config: "export default {};" }).filter(
    (file) =>
      file.path !== "src/pages/ssr.astro" && file.path !== "wrangler.jsonc",
  ),
  worker: astroThemeFiles({}),
};
const text = (
  run: Awaited<ReturnType<typeof runAstroPrerenderBuild>>,
  name: string,
) => {
  const found = [...run.outputs].find(([path]) => path.endsWith(name));
  return found ? Buffer.from(found[1]).toString("utf8") : undefined;
};

describe.skipIf(!astroToolchainInstalled).each(Object.entries(lanes))(
  "other hosts while prerendering (%s)",
  (lane, files) => {
    it("reads an allowed host, and records it", BUILD, async () => {
      const run = await runAstroPrerenderBuild({
        files: [
          ...files.filter((file) => !file.path.startsWith("src/pages/")),
          page("src/pages/api.astro", READ),
          page("src/pages/caught.astro", CAUGHT),
        ],
        externalGateway,
      });
      expect(run.exitCode, run.output).toBe(0);
      expect(text(run, "api/index.html")).toContain("FROM-THE-API");
      expect(text(run, "caught/index.html")).toContain("OWN-FALLBACK");
      expect(asked).toContain("GET https://api.example.com/items");
      expect(await astroExternalHosts(run.outputs, run.nonce)).toEqual({
        read: ["https://api.example.com"],
        refused: ["https://other.example.net"],
      });
    });

    it(
      "fails on a host nobody allowed, and says where to allow it",
      BUILD,
      async () => {
        const run = await runAstroPrerenderBuild({
          files: [
            ...files.filter((file) => !file.path.startsWith("src/pages/")),
            page("src/pages/api.astro", REFUSED),
          ],
          externalGateway,
        });
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toContain("https://other.example.net");
        expect(run.output).toContain("Settings > External hosts");
      },
    );

    it("sends a secret as its placeholder, and writes it nowhere", BUILD, async () => {
      keys.length = 0;
      const secret = siteSecretPlaceholder("API_KEY");
      const ways = {
        process: "process.env.API_KEY",
        meta: "import.meta.env.API_KEY",
        astro: 'getSecret("API_KEY")',
        ...(lane === "worker" ? { binding: "env.API_KEY" } : {}),
      };
      const run = await runAstroPrerenderBuild({
        files: [
          ...files.filter((file) => !file.path.startsWith("src/pages/")),
          ...Object.entries(ways).map(([name, value]) =>
            page(
              `src/pages/${name}.astro`,
              `import { getSecret } from "astro:env/server";
${lane === "worker" ? 'import { env } from "cloudflare:workers";' : ""}
const { name } = await (await fetch("https://api.example.com/items", { headers: { authorization: \`${name} \${${value}}\` } })).json();`,
            ),
          ),
          {
            path: "src/content.config.ts",
            content: `import { defineCollection } from "astro:content";
export const collections = { posts: defineCollection({ loader: async () => {
  const { name } = await (await fetch("https://api.example.com/items", { headers: { authorization: "Basic " + btoa("loader:" + process.env.API_KEY) } })).json();
  return [{ id: name }];
} }) };`,
          },
        ],
        externalGateway,
        env: {
          API_KEY: secret,
          [SITE_SECRET_PLACEHOLDERS_ENV]: JSON.stringify({ API_KEY: secret }),
        },
      });
      expect(run.exitCode, run.output).toBe(0);
      expect(keys.sort()).toEqual(
        [
          `Basic ${btoa(`loader:${secret}`)}`,
          ...Object.keys(ways).map((name) => `${name} ${secret}`),
        ].sort(),
      );
      expect(
        [...run.outputs].flatMap(([path, content]) =>
          path.startsWith("dist/") &&
          Buffer.from(content).toString("latin1").includes(secret)
            ? [path]
            : [],
        ),
      ).toEqual([]);
    });
  },
);
