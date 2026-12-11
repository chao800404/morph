/**
 * The acceptance Theme of Category A (design section 7): the official
 * TanStack Start + Cloudflare starter, read unchanged from
 * `fixtures/tanstack/start-basic-cloudflare` (byte-verified against
 * `fixtures/tanstack/SOURCES.json` by official-start-import.test.ts), plus a
 * small, listed overlay. One Theme file set for the unit, Live Preview and
 * published tests.
 *
 * The overlay adds something visible that only the author's own Vite config
 * can produce: `src/routes/index.tsx` renders a badge imported through a
 * custom `resolve.alias` (`#author-badge`), showing a constant from the
 * config's `define` (`__AUTHOR_BUILD_TAG__`). Under any other config the
 * import does not resolve and the constant is undefined, so the badge cannot
 * appear by accident. The starter's own `resolve.tsconfigPaths` (its `~/`
 * imports) is a third, upstream signal.
 *
 * Overlay, each item a concession the gap list names:
 * - `package.json`: versions re-pinned to the Theme toolchain's (exact pins;
 *   the starter's ranges are not supported); `scripts`, `postinstall`
 *   included, kept as written and never run;
 * - `vite.config.ts`: the official file plus the two author settings above;
 * - `src/theme-kit/author-badge.tsx`, and the index route importing it;
 * - Morph content, read the official way: `src/components/NativeHero.tsx`
 *   declares its `contentFields`, and the index route reads the home page's
 *   `hero` slot through `@morph/sdk/start` (`morph.pages.get("/")`) in a
 *   server function, so Design can edit it (A-1 review, acceptance fixture).
 *   A failed read is shown as such (`data-morph-content="unavailable"`),
 *   never as default content, and does not take the badge down with it.
 *
 * Binary `public/`
 * files are not in `NATIVE_OFFICIAL_THEME_FILES` (the Theme renders without
 * them); `nativeOfficialThemeBinaryFiles` reads them for a test that stores
 * them.
 *
 * Node only: reads the fixture from the checkout.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { STARTER_THEME_FILES } from "../starter-theme-files";
import { PINNED_SANDBOX_DEPENDENCIES } from "../compiler/theme-sandbox-workspace";

export type NativeOfficialThemeFile = Readonly<{
  path: string;
  content: string;
}>;

/** What the badge shows when the author's config is the one in effect. */
export const AUTHOR_BUILD_TAG = "author-config:ok";
/** The badge's test id. */
export const AUTHOR_BADGE_TEST_ID = "author-config-badge";
/** The alias the author's config defines, and the file it points at. */
export const AUTHOR_BADGE_ALIAS = "#author-badge";
export const AUTHOR_BADGE_PATH = "src/theme-kit/author-badge.tsx";

const FIXTURE = fileURLToPath(
  new URL(
    "../../../../fixtures/tanstack/start-basic-cloudflare/",
    import.meta.url,
  ),
);
const BINARY = /\.(?:png|ico|jpe?g|gif|webp|woff2?)$/i;
/** pnpm's lockfile of the upstream project: not Theme source. */
const LOCKFILE = "pnpm-lock.yaml";

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const full = join(directory, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

function fixturePaths(): string[] {
  return walk(FIXTURE)
    .map((full) => relative(FIXTURE, full).split(sep).join("/"))
    .filter((path) => path !== LOCKFILE)
    .sort();
}

/**
 * The author's `vite.config.ts`: the official one with an alias and a
 * `define` Morph's platform config never had. `tag` is what the define
 * says, so a test can save a changed config.
 */
export function nativeOfficialViteConfig(tag = AUTHOR_BUILD_TAG): string {
  return `import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  server: {
    port: 3000,
  },
  resolve: {
    tsconfigPaths: true,
    alias: {
      '${AUTHOR_BADGE_ALIAS}': fileURLToPath(new URL('./${AUTHOR_BADGE_PATH}', import.meta.url)),
    },
  },
  define: {
    __AUTHOR_BUILD_TAG__: JSON.stringify(${JSON.stringify(tag)}),
  },
  plugins: [
    tailwindcss(),
    cloudflare({ viteEnvironment: { name: 'ssr' } }),
    tanstackStart(),
    viteReact(),
  ],
})
`;
}

const AUTHOR_BADGE = `declare const __AUTHOR_BUILD_TAG__: string

export function AuthorBadge() {
  return <p data-testid="${AUTHOR_BADGE_TEST_ID}">{__AUTHOR_BUILD_TAG__}</p>
}
`;

/** The test id of the hero's heading. */
export const NATIVE_HERO_TEST_ID = "native-official-hero";
/** Where the hero component lives. */
export const NATIVE_HERO_PATH = "src/components/NativeHero.tsx";

const NATIVE_HERO = `export const contentFields = {
  heading: { type: "text", label: "Heading", maxLength: 200 },
} as const

type NativeHeroProps = { heading?: string }

export default function NativeHero({ heading = "Native official hero" }: NativeHeroProps) {
  return (
    <section className="p-2">
      <h2 data-testid="${NATIVE_HERO_TEST_ID}">{heading}</h2>
    </section>
  )
}
`;

/**
 * The official index route, rendering the badge through the alias and the
 * home page's hero read through `@morph/sdk/start`.
 */
function indexRoute(official: string): string {
  const withImport = official.replace(
    "import { env } from 'cloudflare:workers'\n",
    `import { env } from 'cloudflare:workers'\nimport { morph } from '@morph/sdk/start'\nimport { AuthorBadge } from '${AUTHOR_BADGE_ALIAS}'\nimport NativeHero from '../components/NativeHero'\n`,
  );
  const withHeroRead = withImport.replace(
    "export const Route = createFileRoute('/')({\n  loader: () => getData(),\n",
    `const getHero = createServerFn().handler(async () => {
  // The official read: a failure is shown as one, never as default content.
  try {
    const page = await morph.pages.get('/')
    return { ok: true as const, hero: page.hero ?? null, hidden: morph.pages.isHidden(page, 'hero') }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : 'read failed' }
  }
})

export const Route = createFileRoute('/')({
  loader: async () => ({ ...(await getData()), hero: await getHero() }),
`,
  );
  const withBadge = withHeroRead.replace(
    "      <h3>Welcome Home!!!</h3>\n",
    `      {data.hero.ok ? (
        data.hero.hidden ? null : <NativeHero {...data.hero.hero} />
      ) : (
        <p data-morph-content="unavailable">{data.hero.error}</p>
      )}
      <h3>Welcome Home!!!</h3>
      <AuthorBadge />
`,
  );
  if (
    withImport === official ||
    withHeroRead === withImport ||
    withBadge === withHeroRead
  ) {
    throw new Error(
      "NATIVE_OFFICIAL_THEME: the official index route changed; update the overlay.",
    );
  }
  return withBadge;
}

/** The official package.json with the toolchain's exact pins. */
function packageJson(official: string): string {
  const upstream = JSON.parse(official) as Record<string, unknown>;
  const starter = JSON.parse(
    STARTER_THEME_FILES.find((file) => file.path === "package.json")!.content,
  ) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const devtools = PINNED_SANDBOX_DEPENDENCIES["@tanstack/react-router-devtools"];
  if (!devtools) {
    throw new Error(
      "NATIVE_OFFICIAL_THEME: @tanstack/react-router-devtools is not a pinned Theme dependency.",
    );
  }
  const keep = (
    from: Record<string, string>,
    names: readonly string[],
  ): Record<string, string> =>
    Object.fromEntries(
      names.flatMap((name) => (from[name] ? [[name, from[name]!]] : [])),
    );
  return `${JSON.stringify(
    {
      ...upstream,
      dependencies: {
        ...keep(starter.dependencies, [
          "@tanstack/react-router",
          "@tanstack/react-start",
          "react",
          "react-dom",
        ]),
        "@tanstack/react-router-devtools": devtools,
      },
      devDependencies: keep(starter.devDependencies, [
        "@cloudflare/vite-plugin",
        "@tailwindcss/vite",
        "@tanstack/router-plugin",
        "@vitejs/plugin-react",
        "tailwindcss",
        "vite",
      ]),
    },
    null,
    2,
  )}\n`;
}

/** The acceptance Theme's text files: the official starter plus the overlay. */
export function nativeOfficialThemeFiles(
  options: Readonly<{ viteConfig?: string }> = {},
): NativeOfficialThemeFile[] {
  const read = (path: string) => readFileSync(join(FIXTURE, path), "utf8");
  const files: NativeOfficialThemeFile[] = fixturePaths()
    .filter((path) => !BINARY.test(path))
    .map((path) => {
      const content = read(path);
      if (path === "package.json") return { path, content: packageJson(content) };
      if (path === "vite.config.ts") {
        return { path, content: options.viteConfig ?? nativeOfficialViteConfig() };
      }
      if (path === "src/routes/index.tsx") {
        return { path, content: indexRoute(content) };
      }
      return { path, content };
    });
  files.push({ path: AUTHOR_BADGE_PATH, content: AUTHOR_BADGE });
  files.push({ path: NATIVE_HERO_PATH, content: NATIVE_HERO });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** The starter's binary `public/` files, as bytes. */
export function nativeOfficialThemeBinaryFiles(): Array<{
  path: string;
  bytes: Buffer;
}> {
  return fixturePaths()
    .filter((path) => BINARY.test(path))
    .map((path) => ({ path, bytes: readFileSync(join(FIXTURE, path)) }));
}
