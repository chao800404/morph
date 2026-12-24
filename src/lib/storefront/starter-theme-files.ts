import { parseColocatedContentFields } from "./ast/theme-content-fields-source";
import { stripDerivableMarkers } from "./ast/strip-derivable-markers";
import { STARTER_THEME_CATALOG_FILES } from "./starter-theme-catalog-files";
import {
  LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_PATH_MARKED_SOURCE,
  LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_SOURCE,
  LEGACY_STARTER_THEME_FOOTER_SOURCE,
  LEGACY_STARTER_THEME_FOOTER_MARKED_SOURCE,
  LEGACY_STARTER_THEME_FOOTER_ID_FALLBACK_SOURCE,
  LEGACY_STARTER_THEME_FOOTER_MARKED_LINK_SOURCE,
  LEGACY_STARTER_THEME_FOOTER_UNMARKED_SOURCE,
  LEGACY_STARTER_THEME_HEADER_SOURCE,
  LEGACY_STARTER_THEME_HEADER_FIELD_MARKED_SOURCE,
  LEGACY_STARTER_THEME_HEADER_INDEXED_SPAN_SOURCE,
  LEGACY_STARTER_THEME_HEADER_ID_FALLBACK_SOURCE,
  LEGACY_STARTER_THEME_HEADER_INDEX_KEYED_SOURCE,
  LEGACY_STARTER_THEME_HEADER_UNINDEXED_SOURCE,
  LEGACY_STARTER_THEME_HEADER_ACCOUNTLESS_SOURCE,
  LEGACY_STARTER_THEME_HEADER_MARKED_SOURCE,
  LEGACY_STARTER_THEME_HEADER_UNMARKED_SOURCE,
  LEGACY_STARTER_THEME_HERO_SOURCE,
  LEGACY_STARTER_THEME_IMAGE_WITH_TEXT_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V12_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V13_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE,
  LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE,
  LEGACY_STARTER_THEME_INDEX_SOURCE,
  LEGACY_STARTER_THEME_LAYOUT_MARKED_SOURCE,
  LEGACY_STARTER_THEME_LAYOUT_ALWAYS_VISIBLE_SOURCE,
  LEGACY_STARTER_THEME_LAYOUT_PROPLESS_SOURCE,
  LEGACY_STARTER_THEME_HOME_ROUTE_SOURCE,
  LEGACY_STARTER_THEME_HOME_ROUTE_ALWAYS_VISIBLE_SOURCE,
  LEGACY_STARTER_THEME_HOME_ROUTE_SLOTLESS_SOURCE,
  LEGACY_STARTER_THEME_ROOT_ROUTE_CONTENTLESS_SOURCE,
  LEGACY_STARTER_THEME_ROOT_ROUTE_SOURCE,
  LEGACY_STARTER_THEME_ROOT_ROUTE_V32_SOURCE,
  LEGACY_STARTER_THEME_STOREFRONT_PAGE_ROUTE_SOURCE,
  STARTER_THEME_FOOTER_SOURCE,
  STARTER_THEME_V4_NEW_FILES,
  STARTER_THEME_HEADER_SOURCE,
  STARTER_THEME_INDEX_SOURCE,
  STARTER_THEME_LAYOUT_SOURCE,
  STARTER_THEME_HOME_ROUTE_SOURCE,
  STARTER_THEME_V3_NEW_FILES,
  LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_URL_FIELD_SOURCE,
  LEGACY_STARTER_THEME_IMAGE_WITH_TEXT_URL_FIELD_SOURCE,
  LEGACY_STARTER_THEME_LINK_MODULE_SOURCE,
} from "./starter-theme-v3-files";
import {
  LEGACY_STARTER_THEME_HOME_ROUTE_DATA_MORPH_ATTRS_BYTE_SET,
  LEGACY_STARTER_THEME_ONE_SIZE_IMAGE_SOURCES,
  legacyStarterThemeShippedSources,
} from "./starter-theme-legacy-byte-sets";
import {
  PREVIOUS_THEME_START_DEPENDENCY_VERSIONS,
  THEME_START_BUILD_DEPENDENCIES,
  THEME_START_RUNTIME_DEPENDENCIES,
} from "./compiler/theme-start-toolchain";
import { planAdoptPageOwnedSections } from "./editor/page-section-copy";
import {
  planThemeFileMove,
  readThemeFileImportTargets,
} from "./ast/theme-file-move";
import {
  confirmThemeContentModuleFunctionExport,
  readContentModuleValueImports,
} from "./ast/theme-content-module";
import { deriveThemeSourceRouterFramework } from "./theme-source-runtime-contract";

/**
 * Compatibility entry files for the original Starter Theme layout.
 *
 * Existing Starter workspaces keep their implementation files in
 * `src/components/`, because that path predates the section-folder convention
 * and their upgrades recognise Starter source by its bytes there. These tiny
 * entry modules make the convention available to them without moving or
 * rewriting authored files, and re-export the content contract so the editor
 * sees the same fields after a section is added through the library. New
 * workspaces do not get them: their library holds the implementations
 * themselves (see `starterThemeFilesWithLibraryImplementations`).
 */
const STARTER_THEME_SECTION_ENTRY_COMPONENTS = [
  "Hero",
  "EditorialIntro",
  "CategoryShowcase",
  "ImageWithText",
  "Principles",
  "Newsletter",
] as const;

/** The Starter components the home route renders as sections. */
const STARTER_HOME_SECTION_SOURCES = new Set<string>(
  STARTER_THEME_SECTION_ENTRY_COMPONENTS.map(
    (componentName) => `src/components/${componentName}.tsx`,
  ),
);

const STARTER_HOME_ROUTE_PATH = "src/routes/index.tsx";

/**
 * Whether a Starter file can replace an author's workspace file without an
 * import that the workspace, as the plan leaves it, cannot satisfy.
 *
 * An upgrade writes source the Starter owns into a workspace the author owns.
 * The content module is the author's (rule 01 §4.4): they may have edited or
 * removed it, and a component the new source imports may have been deleted.
 * Writing a route that imports what is not there turns a workspace that builds
 * today into one that does not. So every relative import must resolve to a
 * file, and every value imported from the content module must be confirmed as
 * a function by the same check Design writes use. Anything that cannot be
 * confirmed — a missing file, an unparseable module, a re-export, a factory's
 * result — keeps the author's file as it is.
 *
 * `afterPlan` is the workspace with the plan's writes applied.
 */
function starterSourceImportsSatisfied(
  sourcePath: string,
  source: string,
  afterPlan: ReadonlyMap<string, string>,
): boolean {
  const targets = readThemeFileImportTargets(
    sourcePath,
    source,
    new Set(afterPlan.keys()),
  );
  if (!targets) return false;
  if (
    targets.some(
      (target) => target.specifier.startsWith(".") && !target.resolvedPath,
    )
  ) {
    return false;
  }
  const contentImports = readContentModuleValueImports(sourcePath, source);
  if (!contentImports) return false;
  const contentModule = afterPlan.get("src/morph/content.ts");
  const files =
    contentModule === undefined
      ? []
      : [{ path: "src/morph/content.ts", content: contentModule }];
  return contentImports.every(
    (name) =>
      confirmThemeContentModuleFunctionExport(
        files,
        name,
        "upgrade the Starter",
      ).ok,
  );
}

const STARTER_THEME_SECTION_ENTRY_FILES =
  STARTER_THEME_SECTION_ENTRY_COMPONENTS.map((componentName) => ({
    path: `src/components/sections/${componentName}.tsx`,
    mimeType: "text/typescript",
    content: `export { contentFields, default } from "../${componentName}";\n`,
  }));

/**
 * The hero before its destination became one `link` field.
 *
 * Same shape as the split section it sat above: `actionHref` plus
 * `actionTarget`, with the `noopener` rule written out a second time.
 */
export const LEGACY_STARTER_THEME_HERO_URL_FIELD_SOURCE = `export type HeroProps = {
  eyebrow?: string;
  heading?: string;
  description?: string;
  actionLabel?: string;
  actionHref?: string;
  actionTarget?: "_self" | "_blank";
  image?: { src?: string; alt?: string };
  /** Read-only compatibility for documents created before image was grouped. */
  imageSrc?: string;
  imageAlt?: string;
};

export const contentFields = {
  eyebrow: { type: "text", label: "Eyebrow", maxLength: 100 },
  heading: { type: "text", label: "Heading", maxLength: 200 },
  description: { type: "textarea", label: "Description", maxLength: 500 },
  actionLabel: { type: "text", label: "Action label", maxLength: 100 },
  actionHref: { type: "url", label: "Action link" },
  actionTarget: { type: "text", label: "Open in" },
  image: { type: "image", label: "Image" },
} as const;

export default function Hero({
  eyebrow = "New collection",
  heading = "Objects for everyday rituals.",
  description = "Quiet essentials, thoughtfully made for the spaces you call home.",
  actionLabel = "Explore the collection",
  actionHref = "/collections/new",
  actionTarget = "_self",
  image,
  imageSrc,
  imageAlt,
}: HeroProps) {
  // A new tab must not hand the opened page a window.opener handle back to the
  // store, which it could use to redirect this tab to a spoofed page.
  const actionRel = actionTarget === "_blank" ? "noopener noreferrer" : undefined;
  const displayImage = image ?? {
    src: imageSrc ?? "/static/storefront/theme-preview-default.png",
    alt: imageAlt ?? "A neutral collection of ceramic objects",
  };
  return (
    <section
      className="grid min-h-[42rem] bg-stone-100 lg:min-h-[50rem] lg:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)]"
    >
      <div className="flex items-center px-[clamp(1.75rem,6vw,6rem)] py-20">
        <div className="max-w-xl">
          <p
            className="text-xs font-medium uppercase tracking-[0.24em] text-stone-500"
          >
            {eyebrow}
          </p>
          <h1
            className="mt-6 font-serif text-[clamp(3.25rem,7vw,7rem)] leading-[0.88] tracking-[-0.055em] text-stone-950"
          >
            {heading}
          </h1>
          <p
            className="mt-7 max-w-md text-base leading-7 text-stone-600"
          >
            {description}
          </p>
          <div className="mt-8">
            <a
              href={actionHref}
              target={actionTarget}
              rel={actionRel}
              className="inline-flex items-center justify-center rounded-md bg-stone-900 px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-stone-800"
            >
              {actionLabel}
            </a>
          </div>
        </div>
      </div>
      <div
        className="min-h-[30rem] overflow-hidden lg:min-h-0"
      >
        <img
          data-storefront-field="image"
          src={displayImage.src}
          alt={displayImage.alt}
          className="size-full object-cover"
        />
      </div>
    </section>
  );
}
`;

const STARTER_THEME_FILES_WITH_MANIFEST: Array<{
  path: string;
  content: string;
  mimeType: string;
  isEntry?: boolean;
}> = [
  {
    path: "package.json",
    mimeType: "application/json",
    content: JSON.stringify(
      {
        name: "morph-storefront-theme",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: {
          dev: "vite dev",
          build: "vite build",
        },
        dependencies: {
          ...THEME_START_RUNTIME_DEPENDENCIES,
          "lucide-react": "^0.475.0",
          clsx: "^2.1.1",
          "tailwind-merge": "^3.0.1",
        },
        devDependencies: THEME_START_BUILD_DEPENDENCIES,
      },
      null,
      2,
    ),
  },
  {
    path: "src/styles/global.css",
    mimeType: "text/css",
    content: `@import "tailwindcss";

:root {
  --color-brand-primary: #1c1917;
  --color-brand-accent: #78716c;
  --font-serif: Georgia, Cambria, "Times New Roman", Times, serif;
}

body {
  margin: 0;
  padding: 0;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  color: #1c1917;
  background-color: #fafaf9;
}

`,
  },
  {
    path: "src/components/Hero.tsx",
    mimeType: "text/typescript",
    content: `import { morphImage } from "@morph/sdk";
import type { ThemeContentFields } from "../morph/content-fields";
import ThemeLink from "../morph/link";

export type HeroLink = {
  href?: string;
  target?: "_self" | "_blank";
  rel?: string;
};

export type HeroProps = {
  eyebrow?: string;
  heading?: string;
  description?: string;
  actionLabel?: string;
  action?: HeroLink | string;
  image?: { src?: string; alt?: string };
  /** Read-only compatibility for documents created before image was grouped. */
  imageSrc?: string;
  imageAlt?: string;
};

export const contentFields = {
  eyebrow: { type: "text", label: "Eyebrow", maxLength: 100 },
  heading: { type: "text", label: "Heading", maxLength: 200 },
  description: { type: "textarea", label: "Description", maxLength: 500 },
  actionLabel: { type: "text", label: "Action label", maxLength: 100 },
  action: { type: "link", label: "Action link" },
  image: { type: "image", label: "Image" },
} as const satisfies ThemeContentFields;

export default function Hero({
  eyebrow = "New collection",
  heading = "Objects for everyday rituals.",
  description = "Quiet essentials, thoughtfully made for the spaces you call home.",
  actionLabel = "Explore the collection",
  action = { href: "/collections/new" },
  image,
  imageSrc,
  imageAlt,
}: HeroProps) {
  return (
    <section
      className="grid min-h-[42rem] bg-stone-100 lg:min-h-[50rem] lg:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)]"
    >
      <div className="flex items-center px-[clamp(1.75rem,6vw,6rem)] py-20">
        <div className="max-w-xl">
          <p
            className="text-xs font-medium uppercase tracking-[0.24em] text-stone-500"
          >
            {eyebrow}
          </p>
          <h1
            className="mt-6 font-serif text-[clamp(3.25rem,7vw,7rem)] leading-[0.88] tracking-[-0.055em] text-stone-950"
          >
            {heading}
          </h1>
          <p
            className="mt-7 max-w-md text-base leading-7 text-stone-600"
          >
            {description}
          </p>
          <div className="mt-8">
            <ThemeLink
              link={action}
              className="inline-flex items-center justify-center rounded-md bg-stone-900 px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-stone-800"
            >
              {actionLabel}
            </ThemeLink>
          </div>
        </div>
      </div>
      <div
        className="min-h-[30rem] overflow-hidden lg:min-h-0"
      >
        <img
          src={image?.src ?? imageSrc ?? "/static/storefront/theme-preview-default.png"}
          srcSet={morphImage(image?.src ?? imageSrc).srcSet}
          sizes="(min-width: 1024px) max(59vw, 60rem), max(100vw, 30rem)"
          fetchPriority="high"
          alt={image?.alt ?? imageAlt ?? "A neutral collection of ceramic objects"}
          className="size-full object-cover"
        />
      </div>
    </section>
  );
}`,
  },
  {
    path: "src/components/Header.tsx",
    mimeType: "text/typescript",
    content: STARTER_THEME_HEADER_SOURCE,
  },
  ...STARTER_THEME_V4_NEW_FILES,
  ...STARTER_THEME_V3_NEW_FILES,
  {
    path: "src/components/Principles.tsx",
    mimeType: "text/typescript",
    content: `import type { ThemeContentFields } from "../morph/content-fields";
import { clsx as cn } from "clsx";

export type PrincipleItem = {
  id?: string;
  number?: string;
  title?: string;
  body?: string;
};

export type PrinciplesProps = {
  items?: PrincipleItem[];
  label?: string;
};

export const contentFields = {
  items: {
    type: "array",
    label: "Principles",
    fields: {
      number: { type: "text", label: "Number", maxLength: 20 },
      title: { type: "text", label: "Title", maxLength: 150 },
      body: { type: "textarea", label: "Body", maxLength: 300 },
    },
  },
  label: { type: "text", label: "Label", maxLength: 100 },
} as const satisfies ThemeContentFields;

const morphInstanceClasses: Record<string, string> = {};

export default function Principles({
  items = [],
  label = "Why we choose differently",
}: PrinciplesProps) {
  return (
    <section
      className="bg-stone-50 px-[clamp(1.75rem,6vw,6rem)] py-[clamp(6rem,10vw,9rem)]"
    >
      <p
        className="mb-14 text-xs font-medium uppercase tracking-[0.22em] text-stone-500"
      >
        {label}
      </p>
      <div
        className="grid border-t border-stone-300 lg:grid-cols-3"
      >
        {items.map((item, idx) => (
          <article
            key={item.id ?? item.number ?? idx}
            className={cn(
              "border-b border-stone-300 py-8 lg:border-b-0 lg:border-r lg:px-8 lg:first:pl-0 lg:last:border-r-0",
              morphInstanceClasses[\`\${item.id}:principle-card\`],
            )}
          >
            <span
              className="text-xs text-stone-400"
            >
              {item.number ?? ("0" + (idx + 1))}
            </span>
            <h3
              className={cn(
                "mt-12 font-serif text-3xl tracking-tight text-stone-950",
                morphInstanceClasses[\`\${item.id}:principle-title\`],
              )}
            >
              {item.title ?? ""}
            </h3>
            <p
              className={cn(
                "mt-4 max-w-sm text-sm leading-6 text-stone-600",
                morphInstanceClasses[\`\${item.id}:principle-body\`],
              )}
            >
              {item.body ?? ""}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}
`,
  },
  ...STARTER_THEME_SECTION_ENTRY_FILES,
  {
    path: "src/components/Footer.tsx",
    mimeType: "text/typescript",
    content: STARTER_THEME_FOOTER_SOURCE,
  },
  {
    path: "morph.theme.json",
    mimeType: "application/json",
    content: JSON.stringify(
      {
        name: "Dawn Starter",
        version: "1.1.0",
        author: "Morph Studio",
        entry: "src/routes/index.tsx",
        router: {
          framework: "tanstack-start",
          previewAdapter: "tanstack-router-client",
          routesDirectory: "src/routes",
          rootRoute: "src/routes/__root.tsx",
          generatedRouteTree: "src/routeTree.gen.ts",
        },
        documentLayout: {
          source: "src/layouts/StorefrontLayout.tsx",
        },
        components: {
          "hero.default": {
            name: "Hero",
            source: "src/components/Hero.tsx",
            sectionType: "hero",
          },
          "editorial-intro.default": {
            name: "Editorial intro",
            source: "src/components/EditorialIntro.tsx",
            sectionType: "editorial-intro",
          },
          "category-showcase.default": {
            name: "Category showcase",
            source: "src/components/CategoryShowcase.tsx",
            sectionType: "category-showcase",
          },
          "image-with-text.default": {
            name: "Image with text",
            source: "src/components/ImageWithText.tsx",
            sectionType: "image-with-text",
          },
          "principles.default": {
            name: "Principles",
            source: "src/components/Principles.tsx",
            sectionType: "principles",
          },
          "newsletter.default": {
            name: "Newsletter",
            source: "src/components/Newsletter.tsx",
            sectionType: "newsletter",
          },
          // `layout.*` predates route-owned sections and its prefix is the
          // section type, so both would derive the type "layout". Kept for
          // manifests that already reference them; the `.default` pair is what
          // a slot resolves to.
          "layout.header": {
            name: "Header",
            source: "src/components/Header.tsx",
          },
          "layout.footer": {
            name: "Footer",
            source: "src/components/Footer.tsx",
          },
          "header.default": {
            name: "Header",
            source: "src/components/Header.tsx",
            sectionType: "header",
          },
          "footer.default": {
            name: "Footer",
            source: "src/components/Footer.tsx",
            sectionType: "footer",
          },
        },
        sections: {
          header: {
            componentRef: "header.default",
            source: "src/components/Header.tsx",
          },
          footer: {
            componentRef: "footer.default",
            source: "src/components/Footer.tsx",
          },
          hero: {
            componentRef: "hero.default",
            source: "src/components/Hero.tsx",
          },
          "editorial-intro": {
            componentRef: "editorial-intro.default",
            source: "src/components/EditorialIntro.tsx",
          },
          "category-showcase": {
            componentRef: "category-showcase.default",
            source: "src/components/CategoryShowcase.tsx",
          },
          "image-with-text": {
            componentRef: "image-with-text.default",
            source: "src/components/ImageWithText.tsx",
          },
          principles: {
            componentRef: "principles.default",
            source: "src/components/Principles.tsx",
          },
          newsletter: {
            componentRef: "newsletter.default",
            source: "src/components/Newsletter.tsx",
          },
        },
      },
      null,
      2,
    ),
  },
];

/**
 * New workspaces are source-first and do not author morph.theme.json. Keep the
 * old catalog available only as an explicit compatibility oracle for upgrades
 * and shadow comparisons of existing workspaces.
 */
export const STARTER_THEME_FILES = STARTER_THEME_FILES_WITH_MANIFEST.filter(
  (file) => file.path !== "morph.theme.json",
);

export const STARTER_THEME_FILES_WITH_LEGACY_MANIFEST =
  STARTER_THEME_FILES_WITH_MANIFEST;

/**
 * Page-owned copies for the Starter home route, when it is still the Starter's.
 *
 * The home route renders the same components the section library re-exports,
 * which makes every home section template source: Design mode may not write
 * it, because the next Add section copies from it. Giving each section its own
 * copy, exactly as detach would, keeps the library inert and the home page
 * editable. Only the untouched Starter route is adopted — an authored route is
 * the author's, and keeps its detach offer instead — and a plan that cannot
 * copy every section leaves the route as it was.
 *
 * `files` is the workspace as it will be once the rest of the plan lands.
 */
function planStarterHomeAdoption(
  files: ReadonlyArray<{ path: string; content: string }>,
  starter: Readonly<{
    homeRouteSource: string;
    sectionSources: ReadonlySet<string>;
  }> = {
    homeRouteSource: STARTER_THEME_HOME_ROUTE_SOURCE,
    sectionSources: STARTER_HOME_SECTION_SOURCES,
  },
) {
  const home = files.find((file) => file.path === STARTER_HOME_ROUTE_PATH);
  if (home?.content !== starter.homeRouteSource) return null;
  const plan = planAdoptPageOwnedSections({
    files,
    routeSourcePath: STARTER_HOME_ROUTE_PATH,
    shouldAdopt: (path) => starter.sectionSources.has(path),
  });
  return plan.ok && plan.adoptedSlotIds.length > 0 ? plan : null;
}

type StarterThemeFile = (typeof STARTER_THEME_FILES)[number];

/**
 * The Starter with its section implementations in the section library.
 *
 * `src/components/<Name>.tsx` plus a one-line re-export in `sections/` is how
 * the Starter joined the convention without moving anything an existing
 * workspace already has. A new workspace has nothing to preserve, so its
 * library holds the implementations themselves: one file per section, found
 * where the convention says, with every import that reached the old path
 * pointed at the new one by the same planner Code mode moves files with.
 *
 * Existing workspaces keep the old shape. Their upgrades recognise Starter
 * source by its bytes at `src/components/`, and moving an author's files is not
 * something an upgrade does.
 */
function starterThemeFilesWithLibraryImplementations(): StarterThemeFile[] {
  const entryPaths = new Set(
    STARTER_THEME_SECTION_ENTRY_FILES.map((file) => file.path),
  );
  const withoutEntries = STARTER_THEME_FILES.filter(
    (file) => !entryPaths.has(file.path),
  );
  const moved = planThemeFileMove(
    withoutEntries.map((file) => ({ path: file.path, content: file.content })),
    STARTER_THEME_SECTION_ENTRY_COMPONENTS.map((componentName) => ({
      from: `src/components/${componentName}.tsx`,
      to: `src/components/sections/${componentName}.tsx`,
    })),
  );
  if (!moved.ok) {
    throw new Error(`The Starter sections could not move: ${moved.reason}`);
  }
  const deleted = new Set(moved.deletions);
  const writes = new Map(moved.writes.map((file) => [file.path, file]));
  const mimeTypeByPath = new Map(
    withoutEntries.map((file) => [file.path, file.mimeType]),
  );
  const result: StarterThemeFile[] = [];
  for (const file of withoutEntries) {
    if (deleted.has(file.path)) continue;
    const write = writes.get(file.path);
    result.push(write ? { ...file, content: write.content } : file);
    writes.delete(file.path);
  }
  // What is left are the moved files, at the paths they now live at.
  for (const write of writes.values()) {
    const from = STARTER_THEME_SECTION_ENTRY_COMPONENTS.map(
      (componentName) => `src/components/${componentName}.tsx`,
    ).find(
      (path) =>
        write.path ===
        path.replace("src/components/", "src/components/sections/"),
    );
    result.push({
      path: write.path,
      content: write.content,
      mimeType: (from && mimeTypeByPath.get(from)) ?? "text/typescript",
    });
  }
  return result;
}

let starterThemeWorkspaceFilesCache:
  | ReadonlyArray<(typeof STARTER_THEME_FILES)[number]>
  | undefined;

/**
 * The files a new workspace starts with: the Starter, with its home sections
 * already on page-owned copies.
 *
 * Derived rather than written out, so the copies are exactly what Add section
 * would make from the same library and cannot drift from it. The Starter is
 * ours, so a copy that cannot be planned is a bug in this module, not a state a
 * workspace can be in; it throws rather than shipping a locked home page.
 */
export function starterThemeWorkspaceFiles(): ReadonlyArray<
  (typeof STARTER_THEME_FILES)[number]
> {
  if (starterThemeWorkspaceFilesCache) return starterThemeWorkspaceFilesCache;
  const files = starterThemeFilesWithLibraryImplementations();
  const home = files.find((file) => file.path === STARTER_HOME_ROUTE_PATH);
  const adoption = home
    ? planStarterHomeAdoption(files, {
        homeRouteSource: home.content,
        sectionSources: new Set(
          STARTER_THEME_SECTION_ENTRY_COMPONENTS.map(
            (componentName) => `src/components/sections/${componentName}.tsx`,
          ),
        ),
      })
    : null;
  if (!adoption) {
    throw new Error("The Starter home route could not adopt page-owned sections.");
  }
  starterThemeWorkspaceFilesCache = [
    ...files.map((file) =>
      file.path === STARTER_HOME_ROUTE_PATH
        ? { ...file, content: adoption.routeContent }
        : file,
    ),
    ...adoption.files.map((file) => ({
      path: file.path,
      content: file.content,
      mimeType: file.mimeType,
    })),
  ];
  return starterThemeWorkspaceFilesCache;
}

/**
 * Adds the home adoption to an upgrade or bootstrap plan.
 *
 * Run against the workspace the plan would produce, so a home route the same
 * plan restores or creates from the Starter is adopted in the same mutation,
 * and a route already adopted is left alone.
 */
function withAdoptedStarterHome(
  files: StarterThemeWorkspaceUpgradeFile[],
  deletions: readonly StarterThemeWorkspaceUpgradeDeletion[],
  existingFiles: readonly ExistingStarterThemeFile[],
): StarterThemeWorkspaceUpgradeFile[] {
  const deleted = new Set(deletions.map((deletion) => deletion.path));
  const view = new Map(
    existingFiles
      .filter((file) => !deleted.has(file.path))
      .map((file) => [file.path, file.content] as const),
  );
  for (const file of files) view.set(file.path, file.content);
  const adoption = planStarterHomeAdoption(
    [...view].map(([path, content]) => ({ path, content })),
  );
  if (!adoption) return files;

  const next = files.map((file) =>
    file.path === STARTER_HOME_ROUTE_PATH
      ? { ...file, content: adoption.routeContent }
      : file,
  );
  if (!next.some((file) => file.path === STARTER_HOME_ROUTE_PATH)) {
    const existingHome = existingFiles.find(
      (file) => file.path === STARTER_HOME_ROUTE_PATH,
    );
    if (!existingHome) return files;
    next.push({
      path: STARTER_HOME_ROUTE_PATH,
      content: adoption.routeContent,
      mimeType: "text/typescript",
      expectedFileId: existingHome.id,
      expectedVersion: existingHome.version,
    });
  }
  for (const copy of adoption.files) {
    next.push({
      path: copy.path,
      content: copy.content,
      mimeType: copy.mimeType,
      expectMissing: true,
    });
  }
  return next;
}

type ExistingStarterThemeFile = {
  id: string;
  path: string;
  content: string;
  version: number;
};

export type StarterThemeWorkspaceUpgradeFile = {
  path: string;
  content: string;
  mimeType: string;
  expectedFileId?: string;
  expectedVersion?: number;
  expectMissing?: boolean;
};

export type StarterThemeWorkspaceUpgradeDeletion = {
  path: string;
  expectedFileId: string;
  expectedVersion: number;
};

export type StarterThemeWorkspaceUpgradePlan = {
  files: StarterThemeWorkspaceUpgradeFile[];
  deletions: StarterThemeWorkspaceUpgradeDeletion[];
};

export type StarterThemeWorkspaceUpgradeOptions = {
  /**
   * Whether the plan may edit a file the author changed. Only the marker
   * cleanup does, in place. Code mode's one-click bootstrap keeps doing it; an
   * upgrade the author reviews sets this to false and lists those files as
   * kept instead.
   */
  editAuthoredFiles?: boolean;
};

/**
 * Builds the one-click bootstrap plan used by Code Mode.
 *
 * An empty workspace receives the complete Starter Theme. A partially
 * populated workspace receives only files that are missing, plus the existing
 * byte-for-byte-safe starter upgrades. Authored files are never replaced by a
 * template copy. This is intentionally a plan (rather than a direct write) so
 * the editor can show the user exactly what will be added before the OCC
 * mutation is applied.
 */
export function createStarterThemeWorkspaceBootstrapPlan(
  existingFiles: ExistingStarterThemeFile[],
): StarterThemeWorkspaceUpgradePlan {
  // Nothing to preserve, so the same workspace a new store starts with.
  if (existingFiles.length === 0) {
    return {
      files: starterThemeWorkspaceFiles().map((file) => ({
        path: file.path,
        content: file.content,
        mimeType: file.mimeType,
        expectMissing: true,
      })),
      deletions: [],
    };
  }
  const existingByPath = new Map(
    existingFiles.map((file) => [file.path, file]),
  );
  const upgradePlan = createStarterThemeWorkspaceUpgradePlan(existingFiles);
  const plannedPaths = new Set(upgradePlan.files.map((file) => file.path));
  const targetByPath = new Map(
    STARTER_THEME_FILES_WITH_LEGACY_MANIFEST.map((file) => [
      file.path,
      file,
    ]),
  );

  // `createStarterThemeWorkspaceUpgradePlan` already knows how to migrate
  // legacy Morph starters without touching authored bytes. Keep those changes
  // and add the complete template's missing files around them.
  const files = [...upgradePlan.files];
  for (const target of STARTER_THEME_FILES) {
    if (existingByPath.has(target.path) || plannedPaths.has(target.path)) {
      continue;
    }
    files.push({
      path: target.path,
      content: target.content,
      mimeType: target.mimeType,
      expectMissing: true,
    });
    plannedPaths.add(target.path);
  }

  // A customer may already have a package manifest. Merge the platform's
  // pinned toolchain and Starter dependencies instead of replacing the file.
  // This keeps custom packages/scripts while making the one-click bootstrap
  // buildable by the managed Sandbox toolchain.
  const existingPackage = existingByPath.get("package.json");
  const targetPackage = targetByPath.get("package.json");
  if (existingPackage && targetPackage && !plannedPaths.has("package.json")) {
    try {
      const parsedExisting: unknown = JSON.parse(existingPackage.content);
      const parsedTarget: unknown = JSON.parse(targetPackage.content);
      if (isRecord(parsedExisting) && isRecord(parsedTarget)) {
        const existingDependencies = isRecord(parsedExisting.dependencies)
          ? { ...parsedExisting.dependencies }
          : {};
        const existingDevDependencies = isRecord(parsedExisting.devDependencies)
          ? { ...parsedExisting.devDependencies }
          : {};
        const targetDependencies = isRecord(parsedTarget.dependencies)
          ? parsedTarget.dependencies
          : {};
        const targetDevDependencies = isRecord(parsedTarget.devDependencies)
          ? parsedTarget.devDependencies
          : {};
        const nextScripts = {
          ...(isRecord(parsedTarget.scripts) ? parsedTarget.scripts : {}),
          ...(isRecord(parsedExisting.scripts) ? parsedExisting.scripts : {}),
        };
        let packageChanged = false;

        for (const [dependency, version] of Object.entries(
          targetDependencies,
        )) {
          const isPlatformDependency =
            dependency in THEME_START_RUNTIME_DEPENDENCIES;
          const nextVersion = isPlatformDependency
            ? THEME_START_RUNTIME_DEPENDENCIES[
                dependency as keyof typeof THEME_START_RUNTIME_DEPENDENCIES
              ]
            : (existingDependencies[dependency] ?? version);
          if (existingDependencies[dependency] === nextVersion) continue;
          existingDependencies[dependency] = nextVersion;
          packageChanged = true;
        }
        for (const [dependency, version] of Object.entries(
          targetDevDependencies,
        )) {
          const isPlatformDependency =
            dependency in THEME_START_BUILD_DEPENDENCIES;
          const nextVersion = isPlatformDependency
            ? THEME_START_BUILD_DEPENDENCIES[
                dependency as keyof typeof THEME_START_BUILD_DEPENDENCIES
              ]
            : (existingDevDependencies[dependency] ?? version);
          if (existingDevDependencies[dependency] === nextVersion) continue;
          existingDevDependencies[dependency] = nextVersion;
          packageChanged = true;
        }
        const nextManifest: Record<string, unknown> = {
          ...parsedExisting,
          type: parsedExisting.type ?? parsedTarget.type,
          scripts: nextScripts,
          dependencies: existingDependencies,
          devDependencies: existingDevDependencies,
        };
        if (JSON.stringify(nextManifest) !== JSON.stringify(parsedExisting)) {
          packageChanged = true;
        }
        if (packageChanged) {
          files.push({
            path: existingPackage.path,
            content: `${JSON.stringify(nextManifest, null, 2)}\n`,
            mimeType: "application/json",
            expectedFileId: existingPackage.id,
            expectedVersion: existingPackage.version,
          });
        }
      }
    } catch {
      // Leave malformed authored manifests untouched. The normal build
      // diagnostics remain the source of truth for that error.
    }
  }

  return {
    files: withAdoptedStarterHome(files, upgradePlan.deletions, existingFiles),
    deletions: upgradePlan.deletions,
  };
}

const V3_COMPONENT_REFS = [
  "editorial-intro.default",
  "category-showcase.default",
  "image-with-text.default",
  "newsletter.default",
  "header.default",
  "footer.default",
] as const;

const V3_SECTION_TYPES = [
  "editorial-intro",
  "category-showcase",
  "image-with-text",
  "newsletter",
  "header",
  "footer",
] as const;

/** A `src/components/<Name>.tsx` source as its copy at `path` holds it. */
function starterSectionCopyAt(path: string, source: string): string {
  const up = "../".repeat(path.split("/").length - 2);
  return source.replaceAll(`from "../morph/`, `from "${up}morph/`);
}

/**
 * The previous Starter generation wrote content markers into the source that
 * authors open in Code mode. Keep a byte-exact representation of that
 * generation, derived from the current source, so existing untouched Starter
 * workspaces can receive the same cleanup as a newly created one. The upgrade
 * caller still compares bytes before applying it; authored files never enter
 * this path.
 */
function legacyStarterSourceWithHandWrittenFields(path: string): string | null {
  // The three files with a picture were derived from their Starter 34 source;
  // the current one names picture sizes that generation never had.
  const current =
    LEGACY_STARTER_THEME_ONE_SIZE_IMAGE_SOURCES.get(path) ??
    STARTER_THEME_FILES.find((file) => file.path === path)?.content;
  if (!current) return null;

  const replace = (source: string, from: string, to: string): string | null => {
    const index = source.indexOf(from);
    if (index < 0) return null;
    return source.slice(0, index) + to + source.slice(index + from.length);
  };

  switch (path) {
    case "src/components/Hero.tsx": {
      let source = replace(
        current,
        `}: HeroProps) {\n  return (`,
        `}: HeroProps) {\n  const displayImage = image ?? {\n    src: imageSrc ?? "/static/storefront/theme-preview-default.png",\n    alt: imageAlt ?? "A neutral collection of ceramic objects",\n  };\n  return (`,
      );
      if (!source) return null;
      return replace(
        source,
        `        <img\n          src={image?.src ?? imageSrc ?? "/static/storefront/theme-preview-default.png"}\n          alt={image?.alt ?? imageAlt ?? "A neutral collection of ceramic objects"}`,
        `        <img\n          data-storefront-field="image"\n          src={displayImage.src}\n          alt={displayImage.alt}`,
      );
    }
    case "src/components/Principles.tsx": {
      let source = replace(
        current,
        `import type { ThemeContentFields } from "../morph/content-fields";\n`,
        "",
      );
      if (!source) return null;
      source = replace(
        source,
        `export const contentFields = {\n  items: {\n    type: "array",\n    label: "Principles",\n    fields: {\n      number: { type: "text", label: "Number", maxLength: 20 },\n      title: { type: "text", label: "Title", maxLength: 150 },\n      body: { type: "textarea", label: "Body", maxLength: 300 },\n    },\n  },\n  label: { type: "text", label: "Label", maxLength: 100 },\n} as const satisfies ThemeContentFields;\n\n`,
        "",
      );
      if (!source) return null;
      return replace(
        source,
        `      <p\n        className="mb-14`,
        `      <p\n        data-storefront-field="label"\n        className="mb-14`,
      );
    }
    case "src/components/EditorialIntro.tsx": {
      let source = replace(
        current,
        `import type { ThemeContentFields } from "../morph/content-fields";\n\n`,
        "",
      );
      if (!source) return null;
      source = replace(
        source,
        `export const contentFields = {\n  label: { type: "text", label: "Label", maxLength: 100 },\n  heading: { type: "text", label: "Heading", maxLength: 200 },\n  body: { type: "textarea", label: "Body", maxLength: 500 },\n} as const satisfies ThemeContentFields;\n\n`,
        "",
      );
      if (!source) return null;
      for (const [from, to] of [
        [
          `        <p\n          className="text-xs`,
          `        <p\n          data-storefront-field="label"\n          className="text-xs`,
        ],
        [
          `          <h2\n            className="max-w-4xl`,
          `          <h2\n            data-storefront-field="heading"\n            className="max-w-4xl`,
        ],
        [
          `          <p\n            className="ml-auto`,
          `          <p\n            data-storefront-field="body"\n            className="ml-auto`,
        ],
      ] as const) {
        source = replace(source, from, to);
        if (!source) return null;
      }
      return source;
    }
    case "src/components/CategoryShowcase.tsx":
      return replace(
        current,
        `        <h2\n          className="font-serif`,
        `        <h2\n          data-storefront-field="heading"\n          className="font-serif`,
      );
    case "src/components/ImageWithText.tsx": {
      let source = replace(
        current,
        `}: ImageWithTextProps) {\n  return (`,
        `}: ImageWithTextProps) {\n  const displayImage = image ?? {\n    src: imageSrc ?? "/static/storefront/theme-preview-default.png",\n    alt: imageAlt ?? "Image with text",\n  };\n  return (`,
      );
      if (!source) return null;
      source = replace(
        source,
        `        <img\n          src={image?.src ?? imageSrc ?? "/static/storefront/theme-preview-default.png"}\n          alt={image?.alt ?? imageAlt ?? "Image with text"}`,
        `        <img\n          data-storefront-field="image"\n          src={displayImage.src}\n          alt={displayImage.alt}`,
      );
      if (!source) return null;
      for (const [from, to] of [
        [
          `          <p\n            className="text-xs`,
          `          <p\n            data-storefront-field="eyebrow"\n            className="text-xs`,
        ],
        [
          `          <h2\n            className="mt-5`,
          `          <h2\n            data-storefront-field="heading"\n            className="mt-5`,
        ],
        [
          `          <p\n            className="mt-7`,
          `          <p\n            data-storefront-field="body"\n            className="mt-7`,
        ],
        [
          `          <ThemeLink\n            link={action}\n            className=`,
          `          <ThemeLink\n            link={action}\n            data-storefront-field="actionLabel"\n            className=`,
        ],
      ] as const) {
        source = replace(source, from, to);
        if (!source) return null;
      }
      return source;
    }
    case "src/components/Newsletter.tsx": {
      let source = replace(
        current,
        `import type { ThemeContentFields } from "../morph/content-fields";\n\n`,
        "",
      );
      if (!source) return null;
      source = replace(
        source,
        `export const contentFields = {\n  eyebrow: { type: "text", label: "Eyebrow", maxLength: 100 },\n  heading: { type: "text", label: "Heading", maxLength: 200 },\n  body: { type: "textarea", label: "Body", maxLength: 700 },\n  placeholder: { type: "text", label: "Placeholder", maxLength: 100 },\n  actionLabel: { type: "text", label: "Action label", maxLength: 100 },\n} as const satisfies ThemeContentFields;\n\n`,
        "",
      );
      if (!source) return null;
      for (const [from, to] of [
        [
          `        <p\n          className="text-xs`,
          `        <p\n          data-storefront-field="eyebrow"\n          className="text-xs`,
        ],
        [
          `        <h2\n          className="mt-6`,
          `        <h2\n          data-storefront-field="heading"\n          className="mt-6`,
        ],
        [
          `        <p\n          className="mx-auto mt-6`,
          `        <p\n          data-storefront-field="body"\n          className="mx-auto mt-6`,
        ],
        [
          `          <span className="flex-1 text-sm text-stone-700">`,
          `          <span data-storefront-field="placeholder" className="flex-1 text-sm text-stone-700">`,
        ],
        [
          `          <span className="text-sm font-medium text-stone-950">`,
          `          <span data-storefront-field="actionLabel" className="text-sm font-medium text-stone-950">`,
        ],
      ] as const) {
        source = replace(source, from, to);
        if (!source) return null;
      }
      return source;
    }
    default:
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The media type Morph already records for a generated path.
 *
 * Rewriting a file must not quietly restate what kind of file it is: the two
 * generated sets disagree (`text/typescript` against `text/tsx`), and adopting
 * the wrong one would show up as a change in every such row.
 */
function generatedMimeType(path: string): string {
  return (
    STARTER_THEME_FILES.find((file) => file.path === path)?.mimeType ??
    STARTER_THEME_CATALOG_FILES.find((file) => file.path === path)?.mimeType ??
    (path.endsWith(".tsx") || path.endsWith(".ts")
      ? "text/typescript"
      : "text/plain")
  );
}

/**
 * Whether a missing `src/components/<Name>.tsx` may be added back.
 *
 * Only where the workspace's `sections/<Name>.tsx` is the one-line re-export
 * the Starter itself wrote, byte for byte: that file imports the old path, and
 * Morph wrote both. Anything else there is not added back next to:
 *
 * - an implementation, as a source-first workspace has: the component moved,
 *   and a copy at the old path would be one nothing imports;
 * - any other re-export, however close: the author wrote it, and a missing
 *   target is theirs to resolve, which the build reports, not Morph's to
 *   restore from the Starter.
 *
 * With no `sections/` file at all, a manifest-era workspace from before the
 * section library, the component is added as it always was.
 */
function oldSectionComponentRestorable(
  path: string,
  existingByPath: ReadonlyMap<string, ExistingStarterThemeFile>,
): boolean {
  const name = /^src\/components\/([^/]+)\.tsx$/.exec(path)?.[1];
  if (
    !name ||
    !(STARTER_THEME_SECTION_ENTRY_COMPONENTS as readonly string[]).includes(name)
  ) {
    return true;
  }
  const sectionPath = `src/components/sections/${name}.tsx`;
  const section = existingByPath.get(sectionPath);
  if (!section) return true;
  return (
    section.content ===
    STARTER_THEME_SECTION_ENTRY_FILES.find((file) => file.path === sectionPath)
      ?.content
  );
}

type StarterWorkspaceFramework = Readonly<{
  hasManifest: boolean;
  /** The router framework morph.theme.json declares, when it declares one. */
  declaredRouterFramework: string | null;
  manifestUnreadable: boolean;
  /** No declaration, and the source is a Start project by the build's rule. */
  isStartBySource: boolean;
}>;

function readStarterWorkspaceFramework(
  existingFiles: readonly ExistingStarterThemeFile[],
): StarterWorkspaceFramework {
  const manifest = existingFiles.find(
    (file) => file.path === "morph.theme.json",
  );
  let declaredRouterFramework: string | null = null;
  let manifestUnreadable = false;
  if (manifest) {
    try {
      const parsedManifest: unknown = JSON.parse(manifest.content);
      if (
        isRecord(parsedManifest) &&
        isRecord(parsedManifest.router) &&
        typeof parsedManifest.router.framework === "string"
      ) {
        declaredRouterFramework = parsedManifest.router.framework;
      }
    } catch {
      // Malformed authored manifests remain untouched and fail through the
      // normal compiler diagnostics rather than being inferred as Starter.
      manifestUnreadable = true;
    }
  }
  // A workspace created since the Starter went source-first has no
  // morph.theme.json, so nothing declares it to be on Start. Its source is then
  // asked the same question the Start adapter and the build materializer ask,
  // so this and the build cannot disagree. A manifest that declares a
  // framework, or that cannot be read, is never overruled by the files.
  const isStartBySource =
    !manifest &&
    deriveThemeSourceRouterFramework(existingFiles) === "tanstack-start";
  return {
    hasManifest: Boolean(manifest),
    declaredRouterFramework,
    manifestUnreadable,
    isStartBySource,
  };
}

/**
 * Whether the Starter upgrade has anything to say to this workspace at all.
 *
 * Not to one that is identifiably another framework: a manifest declaring a
 * router framework other than Start, or no manifest and source that is not a
 * Start project. Such a workspace may still carry a Starter version, because
 * it began as the Starter, and every rule here would otherwise run on it.
 * A manifest that cannot be read keeps the behaviour it had before this check.
 */
function starterUpgradeApplies(framework: StarterWorkspaceFramework): boolean {
  const { declaredRouterFramework, manifestUnreadable, hasManifest } = framework;
  // Declares a framework: only Start.
  if (declaredRouterFramework !== null) {
    return declaredRouterFramework === "tanstack-start";
  }
  // Cannot be read: as before this check.
  if (manifestUnreadable) return true;
  // Declares no router: a manifest-era workspace from before Start, which the
  // upgrade was first written for.
  if (hasManifest) return true;
  // No manifest: only a Start project by the build's rule.
  return framework.isStartBySource;
}

/** Whether the Starter upgrade has anything to say to these files at all. */
export function starterUpgradeAppliesTo(
  existingFiles: readonly ExistingStarterThemeFile[],
): boolean {
  return starterUpgradeApplies(readStarterWorkspaceFramework(existingFiles));
}

/**
 * Produces an additive, OCC-ready upgrade for an existing v2 starter
 * workspace. Authored files are preserved. Legacy shell components are
 * replaced only when their bytes still exactly match the previous bootstrap,
 * and new route/section files are inserted only when missing.
 *
 * The home route is decided last, against the rest of the plan: the new route
 * imports from files this same plan may add or replace (the content module is
 * seeded or upgraded further down), and it is written only when every one of
 * those imports will be satisfied (`starterSourceImportsSatisfied`).
 */
export function createStarterThemeWorkspaceUpgrade(
  existingFiles: ExistingStarterThemeFile[],
  options: StarterThemeWorkspaceUpgradeOptions = {},
): StarterThemeWorkspaceUpgradeFile[] {
  const deferred: { homeRoute: StarterThemeWorkspaceUpgradeFile | null } = {
    homeRoute: null,
  };
  const upgrades = planStarterThemeWorkspaceWrites(
    existingFiles,
    deferred,
    options,
  );
  const homeRoute = deferred.homeRoute;
  if (!homeRoute) return upgrades;
  const afterPlan = new Map(
    existingFiles.map((file) => [file.path, file.content] as const),
  );
  for (const file of upgrades) afterPlan.set(file.path, file.content);
  return starterSourceImportsSatisfied(
    homeRoute.path,
    homeRoute.content,
    afterPlan,
  )
    ? [...upgrades, homeRoute]
    : upgrades;
}

function planStarterThemeWorkspaceWrites(
  existingFiles: ExistingStarterThemeFile[],
  deferred: { homeRoute: StarterThemeWorkspaceUpgradeFile | null },
  options: StarterThemeWorkspaceUpgradeOptions,
): StarterThemeWorkspaceUpgradeFile[] {
  const existingByPath = new Map(
    existingFiles.map((file) => [file.path, file]),
  );
  const targetByPath = new Map(
    STARTER_THEME_FILES_WITH_LEGACY_MANIFEST.map((file) => [
      file.path,
      file,
    ]),
  );
  const upgrades: StarterThemeWorkspaceUpgradeFile[] = [];

  const existingLegacyPage = existingByPath.get("src/pages/index.tsx");
  const framework = readStarterWorkspaceFramework(existingFiles);
  if (!starterUpgradeApplies(framework)) return upgrades;
  const { declaredRouterFramework, isStartBySource } = framework;
  const alreadyUsesStartRouteContract =
    declaredRouterFramework === "tanstack-start";
  const canAdoptRouteContract =
    alreadyUsesStartRouteContract ||
    Boolean(
      existingLegacyPage &&
      (existingLegacyPage.content === STARTER_THEME_INDEX_SOURCE ||
        existingLegacyPage.content === LEGACY_STARTER_THEME_INDEX_SOURCE),
    );

  // Adding files stays with the manifest-era workspaces it was written for. A
  // source-first workspace that is missing one of these is not given it here.
  // Most started with every one, so a missing one was removed by its author;
  // but those created between 97e9474 and f010e91 never had the account and
  // order-transfer pages, and nothing here can tell the two apart. The review
  // offers those two to the author instead (`STARTER_OPTIONAL_ROUTES` in
  // starter-theme-upgrade-review.ts); only the author's selection adds them.
  if (canAdoptRouteContract) {
    for (const file of STARTER_THEME_V4_NEW_FILES) {
      if (existingByPath.has(file.path)) continue;
      upgrades.push({
        path: file.path,
        content: file.content,
        mimeType: file.mimeType,
        expectMissing: true,
      });
    }
  }

  // Replacing bytes Morph wrote, and correcting the pins it owns, is safe on
  // any Start workspace: each rule matches an exact Starter generation.
  if (canAdoptRouteContract || isStartBySource) {
    // Decided by the caller once the whole plan is known: the new route
    // imports from files this plan may still add or replace.
    const existingHomeRoute = existingByPath.get("src/routes/index.tsx");
    if (
      existingHomeRoute?.content === LEGACY_STARTER_THEME_HOME_ROUTE_SOURCE ||
      // Slotless route: renders every section with no props, so authored
      // content in the Document could never reach the component.
      existingHomeRoute?.content ===
        LEGACY_STARTER_THEME_HOME_ROUTE_SLOTLESS_SOURCE ||
      existingHomeRoute?.content ===
        LEGACY_STARTER_THEME_STOREFRONT_PAGE_ROUTE_SOURCE ||
      // Slot-bound but always visible: hiding a section in the editor still
      // published the component with its own defaults.
      existingHomeRoute?.content ===
        LEGACY_STARTER_THEME_HOME_ROUTE_ALWAYS_VISIBLE_SOURCE ||
      // The same route as shipped by v11/v12, with a data-morph-node on main.
      existingHomeRoute?.content ===
        LEGACY_STARTER_THEME_HOME_ROUTE_DATA_MORPH_ATTRS_BYTE_SET.content
    ) {
      deferred.homeRoute = {
        path: existingHomeRoute.path,
        content: STARTER_THEME_HOME_ROUTE_SOURCE,
        mimeType: "text/typescript",
        expectedFileId: existingHomeRoute.id,
        expectedVersion: existingHomeRoute.version,
      };
    }

    // A root route without a document shell builds successfully and previews
    // correctly, because the preview entry document is platform-generated.
    // Production serves the Theme's own SSR output, which would then have no
    // <html>, no <head> and no stylesheet. Only an untouched legacy copy is
    // replaced; an authored root route is left for its owner to migrate.
    const existingRootRoute = existingByPath.get("src/routes/__root.tsx");
    const targetRootRoute = targetByPath.get("src/routes/__root.tsx");
    if (
      existingRootRoute &&
      targetRootRoute &&
      // What is written is Starter 33's root, which imports what only its
      // content module exports (loadLayoutSlots). So whichever untouched
      // root this replaces, it is written only where that module is, or is
      // about to be, the Starter's: never beside an author's own module,
      // where it would not build.
      starterContentModuleAfterUpgrade(
        existingByPath.get("src/morph/content.ts")?.content,
        targetByPath.get("src/morph/content.ts")?.content,
      ) &&
      (existingRootRoute.content === LEGACY_STARTER_THEME_ROOT_ROUTE_SOURCE ||
        // Renders the shell but never loads slot values, so an edited heading
        // stayed in the Document and the site kept showing component defaults.
        existingRootRoute.content ===
          LEGACY_STARTER_THEME_ROOT_ROUTE_CONTENTLESS_SOURCE ||
        // Read a page's content even for an address no route matches
        // (Starter 33 reads the shared layout's there).
        existingRootRoute.content === LEGACY_STARTER_THEME_ROOT_ROUTE_V32_SOURCE)
    ) {
      upgrades.push({
        path: existingRootRoute.path,
        content: targetRootRoute.content,
        mimeType: "text/typescript",
        expectedFileId: existingRootRoute.id,
        expectedVersion: existingRootRoute.version,
      });
    }

    // The content module gained the SSR loader that fetches published values
    // from Morph Core. Without it a slot-based route renders, but always with
    // component defaults. Only an untouched copy is replaced.
    const existingContentModule = existingByPath.get("src/morph/content.ts");
    const targetContentModule = targetByPath.get("src/morph/content.ts");
    if (
      existingContentModule &&
      targetContentModule &&
      isLegacyStarterContentModule(existingContentModule.content)
    ) {
      upgrades.push({
        path: existingContentModule.path,
        content: targetContentModule.content,
        mimeType: "text/typescript",
        expectedFileId: existingContentModule.id,
        expectedVersion: existingContentModule.version,
      });
    }

    const existingPackage = existingByPath.get("package.json");
    const targetPackage = targetByPath.get("package.json");
    if (existingPackage && targetPackage) {
      try {
        const parsedExisting: unknown = JSON.parse(existingPackage.content);
        const parsedTarget: unknown = JSON.parse(targetPackage.content);
        if (isRecord(parsedExisting) && isRecord(parsedTarget)) {
          const existingDependencies = isRecord(parsedExisting.dependencies)
            ? { ...parsedExisting.dependencies }
            : {};
          const existingDevDependencies = isRecord(
            parsedExisting.devDependencies,
          )
            ? { ...parsedExisting.devDependencies }
            : {};
          const targetDependencies = isRecord(parsedTarget.dependencies)
            ? parsedTarget.dependencies
            : {};
          const targetDevDependencies = isRecord(parsedTarget.devDependencies)
            ? parsedTarget.devDependencies
            : {};
          let packageChanged = false;

          if (existingDependencies["@morph/storefront-runtime"] === "1.0.0") {
            delete existingDependencies["@morph/storefront-runtime"];
            packageChanged = true;
          }

          // Platform-owned toolchain versions are corrected, not merely added.
          // The build container ships one pinned version of each and the
          // build refuses any other (`INVALID_START_PACKAGE`), so a pin Morph
          // wrote and later moved leaves the workspace unbuildable until it is
          // brought forward. Only a missing entry or one of those earlier pins
          // is: a value Morph never wrote was chosen by the author, and is
          // left for the build to report rather than overwritten.
          const correctable = (
            current: unknown,
            dependency: string,
            resolved: unknown,
          ) =>
            current !== resolved &&
            (current === undefined ||
              (typeof current === "string" &&
                (PREVIOUS_THEME_START_DEPENDENCY_VERSIONS[dependency] ?? []).includes(
                  current,
                )));
          for (const [dependency, version] of Object.entries(
            THEME_START_RUNTIME_DEPENDENCIES,
          )) {
            const resolved = targetDependencies[dependency] ?? version;
            if (!correctable(existingDependencies[dependency], dependency, resolved)) {
              continue;
            }
            existingDependencies[dependency] = resolved;
            packageChanged = true;
          }
          for (const [dependency, version] of Object.entries(
            THEME_START_BUILD_DEPENDENCIES,
          )) {
            const resolved = targetDevDependencies[dependency] ?? version;
            if (
              !correctable(existingDevDependencies[dependency], dependency, resolved)
            ) {
              continue;
            }
            existingDevDependencies[dependency] = resolved;
            packageChanged = true;
          }

          if (packageChanged) {
            upgrades.push({
              path: existingPackage.path,
              content: `${JSON.stringify(
                {
                  ...parsedExisting,
                  dependencies: existingDependencies,
                  devDependencies: existingDevDependencies,
                },
                null,
                2,
              )}\n`,
              mimeType: "application/json",
              expectedFileId: existingPackage.id,
              expectedVersion: existingPackage.version,
            });
          }
        }
      } catch {
        // Invalid authored package metadata remains untouched so the normal
        // compiler diagnostic can fail closed without destroying customer work.
      }
    }
  }

  for (const file of STARTER_THEME_V3_NEW_FILES) {
    if (existingByPath.has(file.path)) continue;
    if (!oldSectionComponentRestorable(file.path, existingByPath)) continue;
    upgrades.push({
      path: file.path,
      content: file.content,
      mimeType: file.mimeType,
      expectMissing: true,
    });
  }

  // Existing Starter workspaces also need the section-folder entry points.
  // They are additive adapters, so authored implementation files stay where
  // they are and are never replaced or moved by this upgrade.
  for (const file of STARTER_THEME_SECTION_ENTRY_FILES) {
    if (existingByPath.has(file.path)) continue;
    upgrades.push({
      path: file.path,
      content: file.content,
      mimeType: file.mimeType,
      expectMissing: true,
    });
  }

  // Every byte-set Morph has emitted at a path, so a workspace on any of them
  // can still be upgraded. A generation left out of this list is not merely
  // skipped once: matching is byte-exact, so that workspace can never receive
  // the file again by any route the editor offers.
  const legacyFieldMarkerSources = new Map(
    [
      "src/components/Hero.tsx",
      "src/components/Principles.tsx",
      "src/components/EditorialIntro.tsx",
      "src/components/CategoryShowcase.tsx",
      "src/components/ImageWithText.tsx",
      "src/components/Newsletter.tsx",
    ].map((path) => [path, legacyStarterSourceWithHandWrittenFields(path)]),
  );
  const exactLegacyReplacements: ReadonlyArray<{
    readonly path: string;
    readonly legacy: readonly string[];
    readonly current: string;
    /**
     * `current` imports what the author may have changed or removed (the
     * content module is theirs, rule 01 §4.4), so it replaces their file only
     * when `starterSourceImportsSatisfied` confirms every import; otherwise
     * the file is left for the author rather than breaking the build.
     */
    readonly checkImports?: boolean;
  }> = [
    {
      path: "src/components/Hero.tsx",
      legacy: [
        LEGACY_STARTER_THEME_HERO_SOURCE,
        LEGACY_STARTER_THEME_HERO_URL_FIELD_SOURCE,
        ...(legacyFieldMarkerSources.get("src/components/Hero.tsx")
          ? [legacyFieldMarkerSources.get("src/components/Hero.tsx")!]
          : []),
        ...legacyStarterThemeShippedSources("src/components/Hero.tsx"),
      ],
      current: STARTER_THEME_FILES.find(
        (file) => file.path === "src/components/Hero.tsx",
      )!.content,
    },
    {
      path: "src/components/CategoryShowcase.tsx",
      legacy: [
        LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_SOURCE,
        LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_URL_FIELD_SOURCE,
        LEGACY_STARTER_THEME_CATEGORY_SHOWCASE_PATH_MARKED_SOURCE,
        ...(legacyFieldMarkerSources.get("src/components/CategoryShowcase.tsx")
          ? [
              legacyFieldMarkerSources.get(
                "src/components/CategoryShowcase.tsx",
              )!,
            ]
          : []),
        ...legacyStarterThemeShippedSources(
          "src/components/CategoryShowcase.tsx",
        ),
      ],
      current: STARTER_THEME_V3_NEW_FILES.find(
        (file) => file.path === "src/components/CategoryShowcase.tsx",
      )!.content,
    },
    {
      path: "src/components/ImageWithText.tsx",
      legacy: [
        LEGACY_STARTER_THEME_IMAGE_WITH_TEXT_SOURCE,
        LEGACY_STARTER_THEME_IMAGE_WITH_TEXT_URL_FIELD_SOURCE,
        ...(legacyFieldMarkerSources.get("src/components/ImageWithText.tsx")
          ? [legacyFieldMarkerSources.get("src/components/ImageWithText.tsx")!]
          : []),
        ...legacyStarterThemeShippedSources("src/components/ImageWithText.tsx"),
      ],
      current: STARTER_THEME_V3_NEW_FILES.find(
        (file) => file.path === "src/components/ImageWithText.tsx",
      )!.content,
    },
    {
      path: "src/components/EditorialIntro.tsx",
      legacy: [
        ...(legacyFieldMarkerSources.get("src/components/EditorialIntro.tsx")
          ? [legacyFieldMarkerSources.get("src/components/EditorialIntro.tsx")!]
          : []),
        ...legacyStarterThemeShippedSources(
          "src/components/EditorialIntro.tsx",
        ),
      ],
      current: STARTER_THEME_V3_NEW_FILES.find(
        (file) => file.path === "src/components/EditorialIntro.tsx",
      )!.content,
    },
    {
      path: "src/components/Newsletter.tsx",
      legacy: [
        ...(legacyFieldMarkerSources.get("src/components/Newsletter.tsx")
          ? [legacyFieldMarkerSources.get("src/components/Newsletter.tsx")!]
          : []),
        ...legacyStarterThemeShippedSources("src/components/Newsletter.tsx"),
      ],
      current: STARTER_THEME_V3_NEW_FILES.find(
        (file) => file.path === "src/components/Newsletter.tsx",
      )!.content,
    },
    {
      path: "src/components/Principles.tsx",
      legacy: [
        ...(legacyFieldMarkerSources.get("src/components/Principles.tsx")
          ? [legacyFieldMarkerSources.get("src/components/Principles.tsx")!]
          : []),
        ...legacyStarterThemeShippedSources("src/components/Principles.tsx"),
      ],
      current: STARTER_THEME_FILES.find(
        (file) => file.path === "src/components/Principles.tsx",
      )!.content,
    },
    {
      // `STARTER_THEME_V3_NEW_FILES` only creates a file that is missing, so a
      // workspace that already had this module could never be given a fixed
      // one. It is listed here so the `rel` correction actually reaches them.
      path: "src/morph/link.tsx",
      legacy: [LEGACY_STARTER_THEME_LINK_MODULE_SOURCE],
      current: STARTER_THEME_V3_NEW_FILES.find(
        (file) => file.path === "src/morph/link.tsx",
      )!.content,
    },
    {
      path: "src/components/Header.tsx",
      legacy: [
        LEGACY_STARTER_THEME_HEADER_ACCOUNTLESS_SOURCE,
        LEGACY_STARTER_THEME_HEADER_SOURCE,
        LEGACY_STARTER_THEME_HEADER_MARKED_SOURCE,
        LEGACY_STARTER_THEME_HEADER_UNMARKED_SOURCE,
        LEGACY_STARTER_THEME_HEADER_FIELD_MARKED_SOURCE,
        LEGACY_STARTER_THEME_HEADER_UNINDEXED_SOURCE,
        LEGACY_STARTER_THEME_HEADER_INDEXED_SPAN_SOURCE,
        LEGACY_STARTER_THEME_HEADER_INDEX_KEYED_SOURCE,
        LEGACY_STARTER_THEME_HEADER_ID_FALLBACK_SOURCE,
        ...legacyStarterThemeShippedSources("src/components/Header.tsx"),
      ],
      current: STARTER_THEME_HEADER_SOURCE,
    },
    {
      path: "src/components/Footer.tsx",
      legacy: [
        LEGACY_STARTER_THEME_FOOTER_SOURCE,
        LEGACY_STARTER_THEME_FOOTER_MARKED_SOURCE,
        LEGACY_STARTER_THEME_FOOTER_UNMARKED_SOURCE,
        LEGACY_STARTER_THEME_FOOTER_MARKED_LINK_SOURCE,
        LEGACY_STARTER_THEME_FOOTER_ID_FALLBACK_SOURCE,
        ...legacyStarterThemeShippedSources("src/components/Footer.tsx"),
      ],
      current: STARTER_THEME_FOOTER_SOURCE,
    },
    {
      // The shell that used to forward its own `storeName` and
      // `copyrightText` into Header and Footer, overriding the default props
      // the inspector patches. Both prior byte-sets are replaced by the shell
      // that lets the two components own their content.
      path: "src/layouts/StorefrontLayout.tsx",
      legacy: [
        LEGACY_STARTER_THEME_LAYOUT_MARKED_SOURCE,
        STARTER_THEME_INDEX_SOURCE,
        LEGACY_STARTER_THEME_LAYOUT_PROPLESS_SOURCE,
        // Slot-bound but always visible: a hidden Header or Footer still
        // rendered, with the component's defaults in place of the author's.
        LEGACY_STARTER_THEME_LAYOUT_ALWAYS_VISIBLE_SOURCE,
      ],
      current: STARTER_THEME_LAYOUT_SOURCE,
      checkImports: true,
    },
  ];

  const documentLayoutReady = Boolean(
    existingLegacyPage &&
    (existingLegacyPage.content === STARTER_THEME_INDEX_SOURCE ||
      existingLegacyPage.content === LEGACY_STARTER_THEME_INDEX_SOURCE),
  );
  for (const replacement of exactLegacyReplacements) {
    const existing = existingByPath.get(replacement.path);
    if (!existing) continue;
    const isLegacy = replacement.legacy.includes(existing.content);
    if (!isLegacy) continue;
    // Checked against the workspace as the plan leaves it so far: the content
    // module is seeded or upgraded above. A file a later step adds is not seen
    // yet, which can only keep the author's file, never break the build.
    if (replacement.checkImports) {
      const afterPlan = new Map(
        existingFiles.map((file) => [file.path, file.content] as const),
      );
      for (const file of upgrades) afterPlan.set(file.path, file.content);
      if (
        !starterSourceImportsSatisfied(
          replacement.path,
          replacement.current,
          afterPlan,
        )
      ) {
        continue;
      }
    }
    upgrades.push({
      path: replacement.path,
      content: replacement.current,
      mimeType: "text/typescript",
      expectedFileId: existing.id,
      expectedVersion: existing.version,
    });
  }

  // The same for the copies in the section library and in a page's own folder,
  // where every section has lived since Starter 28 and where Add section puts
  // another one. A copy is the component with its imports counted from its own
  // folder, so each is compared as the copy that folder would hold.
  const plannedPaths = new Set(upgrades.map((upgrade) => upgrade.path));
  for (const file of existingFiles) {
    if (
      plannedPaths.has(file.path) ||
      !/^src\/components\/(?:page-)?sections\/.+\.tsx$/.test(file.path)
    ) {
      continue;
    }
    for (const [flatPath, legacy] of LEGACY_STARTER_THEME_ONE_SIZE_IMAGE_SOURCES) {
      if (file.content !== starterSectionCopyAt(file.path, legacy)) continue;
      const current = STARTER_THEME_FILES.find(
        (candidate) => candidate.path === flatPath,
      )!.content;
      upgrades.push({
        path: file.path,
        content: starterSectionCopyAt(file.path, current),
        mimeType: "text/typescript",
        expectedFileId: file.id,
        expectedVersion: file.version,
      });
    }
  }

  const existingManifest = existingByPath.get("morph.theme.json");
  const targetManifestFile = targetByPath.get("morph.theme.json");
  // Everything else here replaces a file whose bytes Morph still recognises,
  // which is precisely the set an author has not touched. The markers, though,
  // are worst where the file has been edited: the author is looking at a
  // `data-*` they were told they would never have to write, in a file no
  // replacement will ever reach. So the attributes are removed in place
  // instead, and only where the compiler is shown to produce the same bindings
  // without them. Before the manifest, because a workspace whose manifest is
  // missing or unreadable still has source an author has to read.
  // An upgrade the author reviews keeps every file they changed, so there the
  // markers stay: the compiler reads them as it always has.
  const markerPlanned = new Set(upgrades.map((upgrade) => upgrade.path));
  for (const file of options.editAuthoredFiles === false
    ? []
    : existingFiles) {
    if (markerPlanned.has(file.path)) continue;
    const stripped = stripDerivableMarkers(file);
    if (!stripped) continue;
    upgrades.push({
      path: file.path,
      content: stripped.content,
      mimeType: generatedMimeType(file.path),
      expectedFileId: file.id,
      expectedVersion: file.version,
    });
  }

  if (!existingManifest || !targetManifestFile) return upgrades;

  try {
    const parsedExisting: unknown = JSON.parse(existingManifest.content);
    const parsedTarget: unknown = JSON.parse(targetManifestFile.content);
    if (!isRecord(parsedExisting) || !isRecord(parsedTarget)) return upgrades;

    const existingComponents = isRecord(parsedExisting.components)
      ? { ...parsedExisting.components }
      : {};
    const targetComponents = isRecord(parsedTarget.components)
      ? parsedTarget.components
      : {};
    const existingSections = isRecord(parsedExisting.sections)
      ? { ...parsedExisting.sections }
      : {};
    const targetSections = isRecord(parsedTarget.sections)
      ? parsedTarget.sections
      : {};
    let changed = false;

    for (const componentRef of V3_COMPONENT_REFS) {
      if (existingComponents[componentRef] !== undefined) continue;
      const target = targetComponents[componentRef];
      if (target === undefined) continue;
      existingComponents[componentRef] = target;
      changed = true;
    }
    for (const sectionType of V3_SECTION_TYPES) {
      if (existingSections[sectionType] !== undefined) continue;
      const target = targetSections[sectionType];
      if (target === undefined) continue;
      existingSections[sectionType] = target;
      changed = true;
    }

    // Remove redundant fallback declarations only for untouched starter source.
    // Authored components and manifest-only capabilities retain their fallback.
    for (const [ref, config] of Object.entries(existingComponents)) {
      if (!isRecord(config) || !("contentFields" in config)) continue;
      const target = targetComponents[ref];
      if (!isRecord(target) || typeof target.source !== "string") continue;
      if (config.source !== target.source) continue;
      const source = existingByPath.get(target.source)?.content;
      const starterSource = targetByPath.get(target.source)?.content;
      if (!source || source !== starterSource) continue;
      if (parseColocatedContentFields(source).declaration !== "valid") continue;
      const { contentFields: _fallback, ...metadata } = config;
      existingComponents[ref] = metadata;
      changed = true;
    }

    const nextManifest: Record<string, unknown> = {
      ...parsedExisting,
      components: existingComponents,
      sections: existingSections,
    };
    if (documentLayoutReady && canAdoptRouteContract) {
      for (const key of ["entry", "router", "documentLayout"] as const) {
        if (
          JSON.stringify(nextManifest[key]) ===
          JSON.stringify(parsedTarget[key])
        ) {
          continue;
        }
        nextManifest[key] = parsedTarget[key];
        changed = true;
      }
    }

    if (changed) {
      upgrades.push({
        path: existingManifest.path,
        content: `${JSON.stringify(nextManifest, null, 2)}\n`,
        mimeType: "application/json",
        expectedFileId: existingManifest.id,
        expectedVersion: existingManifest.version,
      });
    }
  } catch {
    // Invalid authored manifests remain untouched and continue to surface their
    // existing diagnostics. A bootstrap upgrade must never replace them.
  }

  return upgrades;
}

/**
 * Builds the complete OCC mutation for upgrading an existing Starter Theme.
 * The obsolete pages entry is removed only when its bytes still match a known
 * Morph Starter version and the TanStack Start route entry already exists or
 * will be inserted by the same mutation.
 */
export function createStarterThemeWorkspaceUpgradePlan(
  existingFiles: ExistingStarterThemeFile[],
  options: StarterThemeWorkspaceUpgradeOptions = {},
): StarterThemeWorkspaceUpgradePlan {
  // Before the deletions and the home adoption too, which are planned here
  // rather than in the upgrade: a workspace of another framework gets nothing.
  if (!starterUpgradeAppliesTo(existingFiles)) {
    return { files: [], deletions: [] };
  }
  const files = createStarterThemeWorkspaceUpgrade(existingFiles, options);
  const existingLegacyPage = existingFiles.find(
    (file) => file.path === "src/pages/index.tsx",
  );
  const hasStartRoute =
    existingFiles.some((file) => file.path === "src/routes/index.tsx") ||
    files.some((file) => file.path === "src/routes/index.tsx");
  const isPristineStarterPage = Boolean(
    existingLegacyPage &&
    (existingLegacyPage.content === STARTER_THEME_INDEX_SOURCE ||
      existingLegacyPage.content === LEGACY_STARTER_THEME_INDEX_SOURCE),
  );

  const deletions =
    existingLegacyPage && hasStartRoute && isPristineStarterPage
      ? [
          {
            path: existingLegacyPage.path,
            expectedFileId: existingLegacyPage.id,
            expectedVersion: existingLegacyPage.version,
          },
        ]
      : [];
  return {
    files: withAdoptedStarterHome(files, deletions, existingFiles),
    deletions,
  };
}

/**
 * Whether a content module is an untouched copy of one an earlier Starter
 * shipped, which the upgrade replaces with the current one.
 */
function isLegacyStarterContentModule(content: string): boolean {
  return (
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_SOURCE ||
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V12_SOURCE ||
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V13_SOURCE ||
    // Before `morph.pages.get`.
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V14_SOURCE ||
    // Before its server reads sent back the render context.
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V29_SOURCE ||
    // Before its reads went through the hosted SDK, and while a failed
    // server read still answered with empty content (Starter 32).
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V31_SOURCE ||
    // Before the layout read, and while its server function declared its
    // input check through `.inputValidator()` (Starter 33).
    content === LEGACY_STARTER_THEME_CONTENT_MODULE_V32_SOURCE
  );
}

/**
 * Whether the content module will be the current Starter's once this upgrade
 * is applied: it already is, it is an untouched earlier copy the upgrade
 * replaces, or the Theme has none and the current one is what gets added.
 * An author's own module is kept, and is not.
 */
export function starterContentModuleAfterUpgrade(
  existing: string | undefined,
  target: string | undefined,
): boolean {
  if (target === undefined) return false;
  return (
    existing === undefined ||
    existing === target ||
    isLegacyStarterContentModule(existing)
  );
}

/**
 * Whether a root route the upgrade keeps still needs Starter 33's change made
 * by hand: it loads page content in the root (`loadContentSlots`) and never
 * asks the router's not-found mark, so it reads a page for an address that
 * has none. A root that does not load content this way is not judged.
 */
export function starterRootNeedsNotFoundRead(content: string): boolean {
  return content.includes("loadContentSlots(") && !content.includes("_notFound");
}
