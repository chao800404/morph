import type { ThemeBuildContentSnapshot } from "../dto/storefront-theme-build.dto";
import {
  resolveStorefrontContent,
  templateTypeForPath,
  type StorefrontContentResult,
  type StorefrontContentScope,
} from "../service/storefront-content-runtime";
import {
  storefrontContentScopedBody,
  storefrontContentScopedRead,
  type StorefrontContentScopedRead,
} from "../service/storefront-content-read";
import {
  answerCollectionRead,
  collectionReadRecordPath,
  storefrontCollectionRead,
  type StorefrontCollectionsContent,
} from "../collections/collection-read";
import {
  astroCollectionExpandedPaths,
  astroNonCollectionDynamicTemplates,
} from "./astro-static-page-paths";
import { normalizeRoutePath } from "../theme-template-routes";
import type { ThemeRouteRegistry } from "./theme-route-registry";
import { isStaticPageRoute, themePrerenderOptions } from "./theme-prerender";
import { THEME_PRERENDER_CONTENT_DATA_RELATIVE_PATH } from "./theme-workspace-path";
import { frozenContentRoute } from "./theme-build-content-route";
import { isStorefrontTemplateType } from "../dto/storefront-content-publication.dto";
import type { StorefrontTemplateType } from "@/db/storefront.schema";

export const THEME_PRERENDER_CONTENT_FILE =
  THEME_PRERENDER_CONTENT_DATA_RELATIVE_PATH;
/**
 * A build's sealed content for the SDK's scoped reads
 * (`storefront-content-read.ts`), from the same sealed snapshot and resolver
 * as the merged content beside it, for the same paths: each path's page-only
 * and layout content, both cut from that path's merged content.
 */
export type SealedScopedContent = Readonly<{
  page: Readonly<Record<string, StorefrontContentResult>>;
  layout: Readonly<Record<string, StorefrontContentResult>>;
  /**
   * The layout content of each named-param route template of an Astro Theme
   * that is not a Morph collection route, by template (`"/posts/[id]"`). The
   * pages such a template emits are known only once the build has run, so a
   * layout read for a path of the template's shape (`"/posts/a"`) is answered
   * with the template's. Layout only: such a path has no Page Document, and
   * its page-only and merged reads stay refused.
   */
  layoutTemplates?: Readonly<Record<string, StorefrontContentResult>>;
}>;

/**
 * What a platform build's prerender may read: the merged content of each
 * page the CMS marks SSG, by path, and the same pages' scoped content.
 */
export type ThemePrerenderContent = Readonly<{
  content: Readonly<Record<string, StorefrontContentResult>>;
  scoped: SealedScopedContent;
}>;

/**
 * Where a build's prerender records each content read it could not answer,
 * one JSON line (`{ path, reason }`, never content) per read, relative to the
 * workspace root. A native build's is read back by `nativeBuildResult` (and
 * a failed native build's by its framework's `failedBuildCause`), which fails
 * the build if it exists; a platform build's by its runner after the
 * prerendering build, which fails, naming the paths, when it holds a refused
 * read (`platformPrerenderFailure`).
 */
export const NATIVE_PRERENDER_REFUSED_READS_PATH =
  ".morph/prerender-refused-reads.ndjson";

/**
 * Why a platform build's content endpoint refused a read. A platform build
 * seals content for exactly the pages it prerenders (the CMS's SSG pages), so
 * unlike the native path — which seals every static route — the path may be
 * a real route of the Theme that is simply not prerendered.
 */
export const PLATFORM_PRERENDER_PATH_NOT_SEALED =
  "PLATFORM_PRERENDER_PATH_NOT_SEALED: this build sealed content only for the pages it prerenders";

/** A failed platform build whose prerender read content it has not sealed. */
export const PLATFORM_PRERENDER_CONTENT_UNAVAILABLE =
  "PLATFORM_PRERENDER_CONTENT_UNAVAILABLE";

export type PrerenderRefusedRead = Readonly<{ path: string; reason: string }>;

/**
 * A refused-read record exists but could not be read — larger than
 * `MAX_PRERENDER_RECORD_BYTES`, or the read failed: a read was refused, and
 * the record cannot say which.
 */
export const PRERENDER_RECORD_UNREADABLE: unique symbol = Symbol(
  "PRERENDER_RECORD_UNREADABLE",
);

/** A refused-read record larger than this is not read. */
export const MAX_PRERENDER_RECORD_BYTES = 1024 * 1024;

/** At most this many refused paths are named in a message or diagnostics. */
const MAX_NAMED_REFUSED_READS = 10;

/**
 * The refused reads a prerender recorded, first reason per path, in order.
 * A torn line is skipped: it still means a read was refused, and the others
 * say which.
 */
export function readPrerenderRefusedReads(
  record: Uint8Array | string,
): PrerenderRefusedRead[] {
  const reasons = new Map<string, string>();
  const text =
    typeof record === "string" ? record : new TextDecoder().decode(record);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const read = JSON.parse(line) as { path?: unknown; reason?: unknown };
      if (typeof read.path === "string" && !reasons.has(read.path)) {
        reasons.set(
          read.path,
          typeof read.reason === "string" ? read.reason : "unknown",
        );
      }
    } catch {
      // Torn line: see above.
    }
  }
  return [...reasons].map(([path, reason]) => ({ path, reason }));
}

/** `path (reason), …` for the first refused reads, or "" for none. */
export function prerenderRefusedReadsDetail(
  reads: readonly PrerenderRefusedRead[],
): string {
  return reads
    .slice(0, MAX_NAMED_REFUSED_READS)
    .map(({ path, reason }) => `${path} (${reason})`)
    .join(", ");
}

/**
 * A native build's refused-read failure: which paths' content reads were
 * refused, and why, from the prerender's record. Shared by `nativeBuildResult`
 * and the frameworks' `failedBuildCause`.
 */
export function nativeRefusedReadsMessage(record: Uint8Array | string): string {
  const detail = prerenderRefusedReadsDetail(readPrerenderRefusedReads(record));
  return `NATIVE_PRERENDER_CONTENT_UNAVAILABLE: prerendering read Morph content this build has not sealed${detail ? `: ${detail}` : ""}. Build from the editor so the content is sealed with the build, or stop prerendering pages that read content.`;
}

/**
 * A platform build's error when its prerender recorded a refused content
 * read: the paths and reasons first, then the build's own output (if any),
 * which alone only says a page failed to fetch. `undefined` when there is no
 * record or it is empty — no read was refused.
 *
 * A recorded read fails the build even when the build itself exited 0: a
 * Theme that caught the refused read prerendered component defaults where
 * the author's content belongs, so that HTML is not a success. Pass `""` as
 * `output` for such a build.
 */
export function platformPrerenderFailure(
  output: string,
  /** `PRERENDER_RECORD_UNREADABLE`: a record exists but could not be read. */
  record: Uint8Array | string | typeof PRERENDER_RECORD_UNREADABLE | undefined,
):
  | {
      code: typeof PLATFORM_PRERENDER_CONTENT_UNAVAILABLE;
      message: string;
      refusedReads: PrerenderRefusedRead[];
    }
  | undefined {
  if (
    record === undefined ||
    (record !== PRERENDER_RECORD_UNREADABLE && record.length === 0)
  )
    return undefined;
  const reads =
    record === PRERENDER_RECORD_UNREADABLE
      ? []
      : readPrerenderRefusedReads(record).slice(0, MAX_NAMED_REFUSED_READS);
  const detail =
    record === PRERENDER_RECORD_UNREADABLE
      ? "paths unknown (the record of refused reads could not be read)"
      : prerenderRefusedReadsDetail(reads);
  return {
    code: PLATFORM_PRERENDER_CONTENT_UNAVAILABLE,
    message: `${PLATFORM_PRERENDER_CONTENT_UNAVAILABLE}: prerendering read Morph content this build has not sealed${detail ? `: ${detail}` : ""}. Only the pages this build prerenders (SSG) have sealed content: make the page whose content is read SSG as well, or stop reading it while prerendering.${output ? `\n\n${output}` : ""}`,
    refusedReads: reads,
  };
}

/**
 * What a native build's prerender may read from Morph's content endpoint.
 *
 * Whether to prerender is the project's own config's to say, not the CMS
 * render policy's, so every static route's content is sealed here rather
 * than only the pages the CMS marks SSG. A read this cannot answer is
 * refused and recorded, never answered with nothing: the Theme falls back to
 * component defaults on a failed read, and static HTML built that way would
 * publish defaults in place of the author's content.
 */
export type NativePrerenderContent = Readonly<{
  /** Each static route's content, from the build's sealed snapshot only. */
  content: Readonly<Record<string, StorefrontContentResult>>;
  /** Why a static route has no content here. */
  unavailable: Readonly<Record<string, string>>;
  /** Why no route has content: no snapshot, or one Core alone can read. */
  refusedAll?: string;
  /**
   * The scoped reads' content (`SealedScopedContent`), for the same routes as
   * `content`. Absent from content sealed before scoped reads, and when
   * `refusedAll` is set: every scoped read is then refused.
   */
  scoped?: SealedScopedContent;
  /**
   * Why a named-param template's layout is not in `scoped.layoutTemplates`,
   * by template (`"/posts/[id]"`). Apart from `unavailable`, whose keys are
   * paths: a template is never looked up as a path, nor a path as a template.
   */
  unavailableTemplates?: Readonly<Record<string, string>>;
  /**
   * Each collection the build's source declares, with its sealed entries
   * (`collection-read.ts`), answered through `answerCollectionRead`. Absent
   * from content sealed without collection data: every collection read is
   * then refused, never answered empty.
   */
  collections?: StorefrontCollectionsContent;
}>;

/**
 * What a build's sealed content answers for one read: the content, or why the
 * read is refused. Every content server a native build runs answers through
 * this one function — Start's preview middleware and Astro's loopback server
 * embed its source (`toString`), so it uses nothing outside itself.
 */
export function answerSealedContentRead(
  sealed: NativePrerenderContent,
  path: string,
): { content: StorefrontContentResult } | { refused: string } {
  if (Object.hasOwn(sealed.content, path)) {
    return { content: sealed.content[path]! };
  }
  return {
    refused:
      sealed.refusedAll ||
      (Object.hasOwn(sealed.unavailable, path)
        ? sealed.unavailable[path]!
        : "NATIVE_PRERENDER_PATH_NOT_SEALED: no static route of this build has this path"),
  };
}

/**
 * What a build's sealed content answers for one scoped read
 * (`storefront-content-read.ts`): the content, or why the read is refused.
 * Like `answerSealedContentRead`, embedded by source in every content server
 * a build runs, so it uses nothing outside itself. `notSealed` is the reason
 * a path the build did not seal is refused with, the same as the merged
 * read's for that server.
 */
export function answerSealedScopedRead(
  sealed: Readonly<{
    scoped?: SealedScopedContent;
    unavailable?: Readonly<Record<string, string>>;
    unavailableTemplates?: Readonly<Record<string, string>>;
    refusedAll?: string;
  }>,
  read: StorefrontContentScopedRead,
  notSealed: string,
): { content: StorefrontContentResult } | { refused: string } {
  if (sealed.refusedAll) return { refused: sealed.refusedAll };
  const scoped = sealed.scoped;
  if (!scoped) {
    return {
      refused:
        "PRERENDER_SCOPED_CONTENT_NOT_SEALED: this build sealed no layout or page-only content",
    };
  }
  const byPath = read.scope === "layout" ? scoped.layout : scoped.page;
  if (byPath && Object.hasOwn(byPath, read.path)) {
    return { content: byPath[read.path]! };
  }
  if (sealed.unavailable && Object.hasOwn(sealed.unavailable, read.path)) {
    return { refused: sealed.unavailable[read.path]! };
  }
  if (read.scope === "layout") {
    // A path that is a page of a named-param template reads that template's
    // layout, by the rule that admits the page itself
    // (`matchesAstroDynamicTemplate` in astro-static-page-paths.ts): the same
    // literal segments, and one plain NFC segment for each `[param]`. The
    // rule is written out here because this function is embedded by source;
    // astro-static-output.test.ts holds the two to the same answers. Both
    // sides are compared decoded: the path is as `Astro.url.pathname` has it.
    const decode = (segment: string) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return null;
      }
    };
    const param = /^\[[A-Za-z_][A-Za-z0-9_]*\]$/;
    const plain = /^[\p{L}\p{M}\p{N}-][\p{L}\p{M}\p{N}_-]*$/u;
    const segments = read.path.split("/").map(decode);
    const params = (key: string) =>
      key.split("/").filter((part) => param.test(part)).length;
    // Of several templates a path is a page of, the one with the fewest
    // params (the most literal segments), then the first by name: the same
    // one whatever order they were sealed in.
    const template = (templates: Readonly<Record<string, unknown>>) =>
      Object.keys(templates)
        .filter((key) => {
          const parts = key.split("/");
          return (
            parts.length === segments.length &&
            parts.every((part, index) => {
              const segment = segments[index];
              if (segment === null || segment === undefined) return false;
              return param.test(part)
                ? plain.test(segment) && segment.normalize("NFC") === segment
                : decode(part) === segment;
            })
          );
        })
        .sort(
          (left, right) =>
            params(left) - params(right) ||
            (left < right ? -1 : left > right ? 1 : 0),
        )[0];
    const sealedTemplate = template(scoped.layoutTemplates ?? {});
    if (sealedTemplate !== undefined) {
      return { content: scoped.layoutTemplates![sealedTemplate]! };
    }
    const unavailableTemplate = template(sealed.unavailableTemplates ?? {});
    if (unavailableTemplate !== undefined) {
      return { refused: sealed.unavailableTemplates![unavailableTemplate]! };
    }
  }
  return { refused: notSealed };
}

/** What a native build's merged read refuses a path it did not seal with. */
const NATIVE_PRERENDER_PATH_NOT_SEALED =
  "NATIVE_PRERENDER_PATH_NOT_SEALED: no static route of this build has this path";

/** A native build with no sealed content: every content read is refused. */
export const NATIVE_PRERENDER_WITHOUT_SNAPSHOT: NativePrerenderContent = {
  content: {},
  unavailable: {},
  refusedAll:
    "NATIVE_PRERENDER_NO_CONTENT_SNAPSHOT: this build has no sealed content",
};

/**
 * Resolves a path's content from the sealed snapshot only, with the public
 * content resolver. Legacy unmapped content is refused, never assigned using
 * current draft rows; so is a path whose document's role the snapshot cannot
 * prove. Throws for the first while being built and for the second per path.
 */
function assertSnapshotTemplateTypes(
  snapshot: ThemeBuildContentSnapshot | undefined,
) {
  for (const { item } of snapshot?.documents ?? []) {
    if (
      item.metadata?.templateType !== undefined &&
      (item.itemType !== "template" ||
        !isStorefrontTemplateType(item.metadata.templateType))
    )
      throw new Error("SSG_INVALID_TEMPLATE_TYPE");
  }
}

function sealedContentResolver(snapshot: ThemeBuildContentSnapshot) {
  assertSnapshotTemplateTypes(snapshot);
  const layout =
    snapshot.documents.find(
      ({ item, document }) =>
        item.metadata?.templateType === "layout" ||
        document.websiteRenderPolicy !== undefined,
    )?.document ?? null;
  const byPath = new Map(
    snapshot.documents.flatMap(({ item, document }) => {
      if (document === layout) return [];
      const path = frozenContentRoute(item);
      if (!path) {
        if (
          item.itemType === "template" &&
          isStorefrontTemplateType(item.metadata?.templateType)
        )
          return [];
        if (document.sections.length)
          throw new Error(
            "SSG_CONTENT_ROUTE_REQUIRED: Content needs an immutable route or layout reference.",
          );
        return [];
      }
      return [[path, document] as const];
    }),
  );
  const byType = new Map<StorefrontTemplateType, typeof layout>();
  for (const { item, document } of snapshot.documents) {
    const type = item.metadata?.templateType;
    if (item.itemType !== "template" || item.metadata?.routePath || !type)
      continue;
    if (!isStorefrontTemplateType(type))
      throw new Error("SSG_INVALID_TEMPLATE_TYPE");
    if (byType.has(type)) throw new Error("SSG_DUPLICATE_TEMPLATE_TYPE");
    byType.set(type, document);
  }
  return async (
    path: string,
    scope?: StorefrontContentScope,
  ): Promise<StorefrontContentResult> => {
    // A concrete route reference alone does not prove the role of a generic
    // product/page/blog template. Do not render a different document than Core.
    const type = templateTypeForPath(path);
    const owner = snapshot.documents.find(
      ({ item }) => frozenContentRoute(item) === path,
    )?.item;
    if (
      type &&
      byPath.get(path)?.sections.length &&
      owner?.itemType === "template" &&
      owner.metadata?.routePath &&
      (type !== "index" ||
        (owner.metadata.templateType &&
          owner.metadata.templateType !== "index"))
    )
      throw new Error("SSG_CONTENT_TEMPLATE_IDENTITY_REQUIRED");
    return resolveStorefrontContent({
      publicationId: snapshot.publicationId,
      pathname: path,
      ...(scope ? { scope } : {}),
      ports: {
        getPublishedDocument: async ({ templateType }) =>
          templateType === "layout"
            ? layout
            : byType.has(templateType)
              ? (byType.get(templateType) ?? null)
              : path === "/" && templateType === "index"
                ? (byPath.get(path) ?? null)
                : null,
        getPublishedRouteDocument: async ({ routePath }) =>
          byPath.get(routePath) ?? null,
        getPublishedPageDocument: async () => byPath.get(path) ?? null,
      },
    });
  };
}

/** The content of the pages the CMS marks SSG, for a platform build. */
export async function createThemePrerenderContent(
  snapshot: ThemeBuildContentSnapshot | undefined,
  registry: ThemeRouteRegistry,
): Promise<ThemePrerenderContent | undefined> {
  assertSnapshotTemplateTypes(snapshot);
  const options = themePrerenderOptions(snapshot, registry, true);
  if (!snapshot || !options) return undefined;
  const resolve = sealedContentResolver(snapshot);
  const content: Record<string, StorefrontContentResult> = {};
  const page: Record<string, StorefrontContentResult> = {};
  const layout: Record<string, StorefrontContentResult> = {};
  for (const { path } of options.pages) {
    content[path] = await resolve(path);
    page[path] = await resolve(path, "page");
    layout[path] = await resolve(path, "layout");
  }
  return { content, scoped: { page, layout } };
}

/** The content a native build's prerender may read (`NativePrerenderContent`). */
export async function createNativePrerenderContent(
  snapshot: ThemeBuildContentSnapshot | undefined,
  registry: ThemeRouteRegistry | null,
  options?: Readonly<{
    files?: readonly Readonly<{ path: string; content?: string }>[];
  }>,
): Promise<NativePrerenderContent> {
  if (!snapshot) return NATIVE_PRERENDER_WITHOUT_SNAPSHOT;
  if (!registry) {
    return {
      content: {},
      unavailable: {},
      refusedAll:
        "NATIVE_PRERENDER_NO_ROUTES: the Theme's routes could not be read",
    };
  }
  let resolve: ReturnType<typeof sealedContentResolver>;
  try {
    resolve = sealedContentResolver(snapshot);
  } catch (error) {
    return {
      content: {},
      unavailable: {},
      refusedAll: error instanceof Error ? error.message : String(error),
    };
  }
  const content: Record<string, StorefrontContentResult> = {};
  const page: Record<string, StorefrontContentResult> = {};
  const layout: Record<string, StorefrontContentResult> = {};
  const unavailable: Record<string, string> = {};
  for (const route of registry.routes) {
    if (!isStaticPageRoute(route)) continue;
    try {
      // All or none: a path is sealed for every read or for none.
      const merged = await resolve(route.path);
      const own = await resolve(route.path, "page");
      const shared = await resolve(route.path, "layout");
      content[route.path] = merged;
      page[route.path] = own;
      layout[route.path] = shared;
    } catch (error) {
      unavailable[route.path] =
        error instanceof Error ? error.message : String(error);
    }
  }
  // Seal shared layout-only content for every expanded published collection
  // entry path so a `[slug].astro` page wrapping itself in the site Layout
  // (`layouts.get("default", { path: Astro.url.pathname })`) can render the
  // sealed Header/Footer without sealing any Page Document for those paths.
  if (snapshot.collections && options?.files?.length) {
    for (const expanded of astroCollectionExpandedPaths(
      options.files,
      snapshot.collections,
    )) {
      const key = normalizeRoutePath(
        new URL(expanded, "http://astro.invalid").pathname,
      );
      if (Object.hasOwn(layout, key)) continue;
      try {
        layout[key] = await resolve(key, "layout");
      } catch (error) {
        unavailable[key] =
          error instanceof Error ? error.message : String(error);
      }
    }
  }
  // A named-param page that is not a collection route (`posts/[id].astro`)
  // emits paths only the build knows, in an `output: "static"` Theme and as
  // a prerendered page of an `output: "server"` one. Its template's layout is
  // sealed under the template itself, and `answerSealedScopedRead` answers a
  // layout read for a page of that template with it. No Page Document is
  // sealed for such a path.
  const layoutTemplates: Record<string, StorefrontContentResult> = {};
  const unavailableTemplates: Record<string, string> = {};
  for (const template of astroNonCollectionDynamicTemplates(
    options?.files ?? [],
  )) {
    const key = template
      .split("/")
      .map((segment) =>
        segment.startsWith("[")
          ? segment
          : new URL("/" + segment, "http://astro.invalid").pathname.slice(1),
      )
      .join("/");
    try {
      layoutTemplates[key] = await resolve(key, "layout");
    } catch (error) {
      unavailableTemplates[key] =
        error instanceof Error ? error.message : String(error);
    }
  }
  return {
    content,
    unavailable,
    ...(Object.keys(unavailableTemplates).length
      ? { unavailableTemplates }
      : {}),
    scoped: {
      page,
      layout,
      ...(Object.keys(layoutTemplates).length ? { layoutTemplates } : {}),
    },
    ...(snapshot.collections ? { collections: snapshot.collections } : {}),
  };
}

/** Node preview middleware only: neither the snapshot nor this plugin belongs
 * to the compiled Worker. The same endpoint/header contract is used in Core.
 *
 * With `refusedReadsPath` alone (a native build), the content file is a
 * `NativePrerenderContent` and each read it cannot answer is appended there
 * with `answerSealedContentRead`'s reason.
 *
 * With `refusedReadsPath` and `platform` (a platform build), the file maps
 * paths to content (`ThemePrerenderContent`), and each read it cannot answer
 * is appended with `PLATFORM_PRERENDER_PATH_NOT_SEALED`. A record already in
 * the workspace when the server starts is removed first: the workspace holds
 * Theme files, and the runner reads this record only as this prerender's.
 *
 * A collection read (`collection-read.ts`) is answered from the same file
 * through `answerCollectionRead`, and refused and recorded as a page read is,
 * under `collection:<name>`. A platform build seals no collection data, so
 * every collection read of one is refused.
 *
 * Either way the read itself is still a 404: the record names it, never
 * answers it. Without `refusedReadsPath`, a read it cannot answer is a plain
 * 404 and nothing is recorded.
 */
export function themePrerenderContentPluginSource(
  root: string,
  options: Readonly<{ refusedReadsPath?: string; platform?: boolean }> = {},
): string {
  const contentFile = `path.join(${JSON.stringify(root)}, ${JSON.stringify(THEME_PRERENDER_CONTENT_FILE)})`;
  const refusedReadsFile = options.refusedReadsPath
    ? `const refusedReads = path.join(${JSON.stringify(root)}, ${JSON.stringify(options.refusedReadsPath)});`
    : "";
  // Without a record (tests only) the file is a bare path map and has no
  // scoped content; a platform build's is a `ThemePrerenderContent`, a native
  // build's a `NativePrerenderContent`. A platform file sealed before scoped
  // reads is a bare path map too: its merged reads are answered from it as
  // before, and its scoped reads refused. Every path key starts with `/`, so a
  // file naming both `content` and `scoped` is the current shape.
  const load = !options.refusedReadsPath
    ? `const content = JSON.parse(fs.readFileSync(${contentFile}, "utf8"));
      const sealed = {};`
    : options.platform
      ? `const file = JSON.parse(fs.readFileSync(${contentFile}, "utf8"));
      const current = file && typeof file === "object" &&
        Object.hasOwn(file, "content") && Object.hasOwn(file, "scoped");
      const sealed = current ? file : {};
      const content = current ? file.content : file;
      ${refusedReadsFile}
      fs.rmSync(refusedReads, { force: true });`
      : `const sealed = JSON.parse(fs.readFileSync(${contentFile}, "utf8"));
      const content = sealed.content;
      const answerSealedContentRead = (${answerSealedContentRead.toString()});
      ${refusedReadsFile}`;
  const reason = options.platform
    ? JSON.stringify(PLATFORM_PRERENDER_PATH_NOT_SEALED)
    : "answerSealedContentRead(sealed, pathname).refused";
  const scopedNotSealed = JSON.stringify(
    options.platform
      ? PLATFORM_PRERENDER_PATH_NOT_SEALED
      : NATIVE_PRERENDER_PATH_NOT_SEALED,
  );
  // A scoped read (`storefront-content-read.ts`), answered from the same
  // sealed file through `answerSealedScopedRead`; refused as the merged read
  // is, and recorded under the path it names.
  const scopedRead = `const scopedRead = storefrontContentScopedRead(url.searchParams);
          if (scopedRead !== null) {
            const answer = scopedRead === "invalid"
              ? { refused: "PRERENDER_CONTENT_READ_INVALID: this content read cannot be answered" }
              : answerSealedScopedRead(sealed, scopedRead, ${scopedNotSealed});
            if (req.method !== "GET" || "refused" in answer) {
              ${
                options.refusedReadsPath
                  ? `if (req.method === "GET") {
                const recorded = scopedRead === "invalid" ? "(invalid read)" : scopedRead.path;
                fs.mkdirSync(path.dirname(refusedReads), { recursive: true });
                fs.appendFileSync(refusedReads, JSON.stringify({ path: recorded, reason: answer.refused || "not a GET" }) + "\\n");
              }`
                  : ""
              }
              res.statusCode = 404; res.end(); return;
            }
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(storefrontContentScopedBody(scopedRead, answer.content)));
            return;
          }`;
  // A collection read, before the page reads: it carries no `path`, and must
  // never be answered with the content of "/".
  const collectionRead = `const collectionRead = storefrontCollectionRead(url.searchParams);
          if (collectionRead !== null) {
            const answer = collectionRead === "invalid"
              ? { refused: "PRERENDER_CONTENT_READ_INVALID: this content read cannot be answered" }
              : answerCollectionRead(sealed, collectionRead);
            if (req.method !== "GET" || "refused" in answer) {
              ${
                options.refusedReadsPath
                  ? `if (req.method === "GET") {
                fs.mkdirSync(path.dirname(refusedReads), { recursive: true });
                fs.appendFileSync(refusedReads, JSON.stringify({ path: collectionReadRecordPath(collectionRead), reason: answer.refused || "not a GET" }) + "\\n");
              }`
                  : ""
              }
              res.statusCode = 404; res.end(); return;
            }
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(answer.body));
            return;
          }`;
  const refuse = options.refusedReadsPath
    ? `if (req.method === "GET") {
              const reason = ${reason};
              fs.mkdirSync(path.dirname(refusedReads), { recursive: true });
              fs.appendFileSync(refusedReads, JSON.stringify({ path: pathname, reason }) + "\\n");
            }
            res.statusCode = 404; res.end(); return;`
    : `res.statusCode = 404; res.end(); return;`;
  return `{
    name: "morph:frozen-prerender-content",
    enforce: "pre",
    configurePreviewServer(server) {
      if (process.env.TSS_PRERENDERING !== "true") return;
      ${load}
      const storefrontContentScopedRead = (${storefrontContentScopedRead.toString()});
      const storefrontContentScopedBody = (${storefrontContentScopedBody.toString()});
      const answerSealedScopedRead = (${answerSealedScopedRead.toString()});
      const storefrontCollectionRead = (${storefrontCollectionRead.toString()});
      const answerCollectionRead = (${answerCollectionRead.toString()});
      const collectionReadRecordPath = (${collectionReadRecordPath.toString()});
      server.middlewares.use((req, res, next) => {
        const address = server.httpServer?.address();
        if (!address || typeof address === "string") return next(new Error("SSG_CONTENT_SERVER_UNAVAILABLE"));
        // Vite binds localhost using the host's DNS order. In CI this can
        // be IPv6-only; an IPv4 origin then silently loses sealed content.
        // Use the actual listener, never the incoming Host or Theme headers.
        const host = address.address === "::" || address.address === "::1"
          ? "[::1]"
          : address.address === "0.0.0.0" ? "127.0.0.1" : address.address;
        if (typeof host !== "string" ||
            (host !== "[::1]" && !/^127[.][0-9]+[.][0-9]+[.][0-9]+$/.test(host)) ||
            !Number.isInteger(address.port) || address.port < 1 || address.port > 65535)
          return next(new Error("SSG_CONTENT_LOOPBACK_REQUIRED"));
        const origin = "http://" + host + ":" + address.port;
        const url = new URL(req.url || "/", origin);
        if (url.pathname === "/_morph/content") {
          ${collectionRead}
          ${scopedRead}
          const pathname = url.searchParams.get("path") || "/";
          if (req.method !== "GET" || !Object.hasOwn(content, pathname)) {
            ${refuse}
          }
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify(content[pathname]));
          return;
        }
        req.headers["x-morph-content-origin"] = origin;
        // Cloudflare's Node request adapter reads rawHeaders, not headers.
        const raw = [];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (req.rawHeaders[i].toLowerCase() !== "x-morph-content-origin") raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
        }
        req.rawHeaders = [...raw, "x-morph-content-origin", origin];
        next();
      });
      // After every plugin's own middleware, the Worker's among them: a
      // request that fails on this server says why, in the build's output and
      // in the response, rather than as the default handler's bare 500 page,
      // which Start reports without reading.
      return () => {
        server.middlewares.use((error, req, res, next) => {
          const detail = (error && (error.stack || String(error))) || "unknown error";
          process.stderr.write("PRERENDER_SERVER_ERROR: " + req.method + " " + req.url + ": " + detail + "\\n");
          if (res.headersSent) return next(error);
          res.statusCode = 500;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("PRERENDER_SERVER_ERROR: " + detail);
        });
      };
    }
  }`;
}
