/**
 * What installing, changing or removing the Google tag does to a Theme's
 * source, as whole files to save. Only places that are certain are written:
 * a site whose document cannot be recognised is refused with what to add.
 */
import { parse } from "@babel/parser";

import {
  googleTagSource,
  isUnchangedGoogleTag,
  readGoogleTagSettings,
} from "./google-tag-source";
import {
  GOOGLE_TAG_PATH,
  type GoogleTagChange,
  type GoogleTagSettings,
  type GoogleTagState,
} from "./google-tag-settings";

type SourceFile = Readonly<{ path: string; content: string }>;

export type GoogleTagPlan =
  | Readonly<{ ok: true; changes: readonly GoogleTagChange[] }>
  | Readonly<{ ok: false; reason: string }>;

const RUNS = /\.(?:astro|[cm]?[jt]sx?|html|vue|svelte|mdx)$/;
const NOT_SITE = /(?:^|\/)(?:node_modules|dist|\.[^/]+)\/|\.(?:test|spec)\./;
const TAG =
  /googletagmanager\.com|\bgtag\s*\(|["'`](?:GTM-[A-Z0-9]{4,12}|G-[A-Z0-9]{8,12})["'`]/;
const TAG_ID = /\b(?:GTM-[A-Z0-9]{4,12}|G-[A-Z0-9]{8,12})\b/;

export function readGoogleTagState(
  files: readonly SourceFile[],
  unread: readonly string[] = [],
): GoogleTagState {
  const own = files.find(({ path }) => path === GOOGLE_TAG_PATH);
  const others: { path: string; line: number; id: string | null }[] = [];
  const policies: string[] = [];
  const events = new Set<string>();
  for (const { path, content } of files) {
    if (NOT_SITE.test(path) || path === GOOGLE_TAG_PATH) continue;
    if (
      /content-security-policy/i.test(content) && // An answer to a program is not a page.
      !/\.md$|(?:^|\/)api\//.test(path)
    ) {
      policies.push(path);
    }
    if (!RUNS.test(path)) continue;
    const at = TAG.exec(content)?.index;
    if (at !== undefined) {
      others.push({
        path,
        line: content.slice(0, at).split("\n").length,
        id: TAG_ID.exec(content)?.[0] ?? null,
      });
    }
    for (const [, name] of content.matchAll(
      /(?:data-ga-event=|\btrackEvent\(\s*)["']([A-Za-z]\w{0,39})["']/g,
    )) {
      events.add(name!);
    }
  }
  const installed = own ? readGoogleTagSettings(own.content) : null;
  return {
    installed,
    edited: Boolean(own) && !installed,
    others,
    policies,
    events: [...events].sort(),
    unread: unread.filter(
      (path) =>
        // What `public/` holds is a library's more often than the site's.
        RUNS.test(path) && !NOT_SITE.test(path) && !path.startsWith("public/"),
    ),
  };
}

/** How `from` names the tag's file. */
const importPath = (from: string): string => {
  const here = from.split("/").slice(0, -1);
  const there = GOOGLE_TAG_PATH.replace(/\.ts$/, "").split("/");
  let common = 0;
  while (common < here.length && here[common] === there[common]) common += 1;
  const up = here.length - common;
  return `${up === 0 ? "./" : "../".repeat(up)}${there.slice(common).join("/")}`;
};

/** The line ending a file uses. */
const eolOf = (content: string) => (content.includes("\r\n") ? "\r\n" : "\n");

const astroMount = (from: string, indent: string, eol: string) =>
  [
    `${indent}<script>`,
    `${indent}  import { startGoogleTag } from "${importPath(from)}";`,
    `${indent}  startGoogleTag();`,
    `${indent}</script>`,
    "",
  ].join(eol);

/** Every document of an Astro site, with the tag before its `</body>`. */
function mountAstro(files: readonly SourceFile[]): GoogleTagChange[] {
  return files.flatMap(({ path, content }) => {
    if (!path.endsWith(".astro") || NOT_SITE.test(path)) return [];
    const frontmatter = /^\s*---\r?\n[\s\S]*?\r?\n---/.exec(content)?.[0] ?? "";
    // Comments and scripts are blanked: a body named there is not the page's.
    const markup =
      " ".repeat(frontmatter.length) +
      content
        .slice(frontmatter.length)
        .replace(
          /<!--[\s\S]*?-->|\{\/\*[\s\S]*?\*\/\}|<(script|style)\b[\s\S]*?<\/\1\s*>/g,
          (text) => " ".repeat(text.length),
        );
    const ends = [...markup.matchAll(/<\/body\s*>/g)];
    if (!/<html[\s>]/.test(markup) || ends.length !== 1) return [];
    const end = ends[0]!.index;
    const eol = eolOf(content);
    const line = content.lastIndexOf("\n", end - 1) + 1;
    const indent = /^[ \t]*$/.test(content.slice(line, end))
      ? content.slice(line, end)
      : null;
    const at = indent === null ? end : line;
    const mount =
      indent === null
        ? `${eol}${astroMount(path, "", eol)}`
        : astroMount(path, `${indent}  `, eol);
    return [
      {
        path,
        before: content,
        after: content.slice(0, at) + mount + content.slice(at),
      },
    ];
  });
}

const START_ROOT = /(?:^|\/)routes\/__root\.[jt]sx$/;

/** The root route of a TanStack Start site calls it once. */
function mountStart(files: readonly SourceFile[]): GoogleTagChange[] {
  const root = files.filter(
    ({ path }) => START_ROOT.test(path) && !NOT_SITE.test(path),
  );
  if (root.length !== 1) return [];
  const { path, content } = root[0]!;
  let body;
  try {
    ({ body } = parse(content, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
    }).program);
  } catch {
    return [];
  }
  const last = body.filter(({ type }) => type === "ImportDeclaration").at(-1);
  if (!last || /\bstartGoogleTag\b/.test(content)) return [];
  const eol = eolOf(content);
  const lineEnd = content.indexOf("\n", last.end!);
  const rest = content.slice(last.end!, lineEnd === -1 ? undefined : lineEnd);
  // Code can follow the import on its own line.
  const ownLine = lineEnd !== -1 && /^\s*(?:\/\/.*)?$/.test(rest);
  const at = ownLine ? lineEnd + 1 : last.end!;
  const call = [
    `import { startGoogleTag } from "${importPath(path)}";`,
    "",
    "startGoogleTag();",
    "",
  ].join(eol);
  return [
    {
      path,
      before: content,
      after: `${content.slice(0, at)}${ownLine ? "" : eol}${call}${content.slice(at)}`,
    },
  ];
}

const mounts = (framework: string | null, files: readonly SourceFile[]) =>
  framework === "astro" ? mountAstro(files) : mountStart(files);

/** The files that name the tag's own. */
const usersOf = (files: readonly SourceFile[]) =>
  files.filter(
    ({ path, content }) =>
      path !== GOOGLE_TAG_PATH &&
      RUNS.test(path) &&
      !NOT_SITE.test(path) &&
      /(?:\bfrom|\bimport|\bimport\s*\()\s*["'][^"'\n]*\/google-tag(?:\.[jt]s)?["']/.test(
        content,
      ),
  );

export function planGoogleTag(input: {
  framework: string | null;
  files: readonly SourceFile[];
  settings: GoogleTagSettings;
}): GoogleTagPlan {
  const { framework, files, settings } = input;
  const own = files.find(({ path }) => path === GOOGLE_TAG_PATH);
  const { others } = readGoogleTagState(files);
  if (others.length > 0) {
    const { path, line } = others[0]!;
    return {
      ok: false,
      reason: `This site already loads a Google tag in ${path}, line ${line}. Two would count every visit twice: remove that one first.`,
    };
  }
  const after = googleTagSource(settings);
  if (own && !isUnchangedGoogleTag(own.content)) {
    return {
      ok: false,
      reason: `${GOOGLE_TAG_PATH} was changed in Code. Change its settings there.`,
    };
  }
  // Already called, also when only the file itself was deleted.
  if (usersOf(files).length > 0) {
    return {
      ok: true,
      changes:
        own?.content === after
          ? []
          : [{ path: GOOGLE_TAG_PATH, before: own?.content ?? null, after }],
    };
  }
  const mounted = mounts(framework, files);
  if (mounted.length === 0) {
    return {
      ok: false,
      reason:
        framework === "astro"
          ? "No .astro file of this site has one <html> with a closing </body>, so there is no certain place for the tag."
          : "This site has no root route (routes/__root.tsx) that can be read, so there is no certain place for the tag.",
    };
  }
  return {
    ok: true,
    changes: [
      { path: GOOGLE_TAG_PATH, before: own?.content ?? null, after },
      ...mounted,
    ],
  };
}

/** Takes out what installing put in, and nothing else. */
export function planGoogleTagRemoval(input: {
  framework: string | null;
  files: readonly SourceFile[];
}): GoogleTagPlan {
  const { framework, files } = input;
  const own = files.find(({ path }) => path === GOOGLE_TAG_PATH);
  if (!own) return { ok: true, changes: [] };
  const alias = files.find(
    ({ path, content }) =>
      /(?:^|\/)(?:[jt]sconfig[^/]*\.json|package\.json|[^/]+\.config\.[cm]?[jt]s)$/.test(
        path,
      ) && content.includes("google-tag"),
  );
  if (alias) {
    return {
      ok: false,
      reason: `${alias.path} gives the tag another name, so what uses it is not certain. Take that out first.`,
    };
  }
  const changes: GoogleTagChange[] = [];
  for (const { path, content } of usersOf(files)) {
    const after = unmounted(framework, path, content);
    if (after === null) {
      return {
        ok: false,
        reason: `${path} uses the tag in its own way. Take it out there first, so the site still builds.`,
      };
    }
    changes.push({ path, before: content, after });
  }
  return {
    ok: true,
    changes: [
      ...changes,
      { path: GOOGLE_TAG_PATH, before: own.content, after: null },
    ],
  };
}

function unmounted(
  framework: string | null,
  path: string,
  content: string,
): string | null {
  const name = importPath(path).replace(/[.\\/]/g, "\\$&");
  const without =
    framework === "astro"
      ? content.replace(
          new RegExp(
            `(\\r?\\n)?[ \\t]*<script>\\s*import \\{ startGoogleTag \\} from "${name}";\\s*startGoogleTag\\(\\);\\s*</script>[ \\t]*\\r?\\n`,
          ),
          (found, eol?: string) =>
            eol && /^\s+?[ \t]/.test(found.slice(eol.length - 1)) ? eol : "",
        )
      : content
          .replace(
            new RegExp(`import \\{ startGoogleTag \\} from "${name}";\\r?\\n`),
            "",
          )
          .replace(/(?:\r?\n)?startGoogleTag\(\);\r?\n/, "");
  return without === content || /google-tag["']|startGoogleTag/.test(without)
    ? null
    : without;
}
