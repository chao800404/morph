/**
 * `@morph/sdk/astro`: the platform's thin entry for an Astro Theme that
 * Morph hosts.
 *
 * The core (`../src`) knows nothing about frameworks or requests. This entry
 * is the one place a hosted Astro Theme learns which content source the
 * request it is serving may read, the way `@morph/sdk/start` does for Start:
 *
 * - The platform names it on every request in `x-morph-content-origin`: Core
 *   on the public site, the preview Worker for the draft snapshot, the build's
 *   prerender wrapper for the sealed snapshot. A Theme never picks the source.
 * - Astro has no `getRequest()`, and a module a page imports does not see
 *   `Astro.request`. So the platform's middleware (theme-morph-sdk.ts, added
 *   by Morph's integrations with `addMiddleware`, never by the author) runs
 *   each render inside its own AsyncLocalStorage and hands that storage to
 *   this entry with `useMorphRenders`; the reads take the request from it.
 *   The storage is the platform's, not this package's, so the package names
 *   no Node built-in (scripts/sdk-package-check.mjs). Nothing about a request
 *   is kept at module scope, so two renders at once cannot see each other's
 *   source.
 * - A read outside a render the platform wired, or a request without the
 *   header, fails with `no_content_source`; it never falls back to default
 *   content. (Reading published content on the author's own machine is
 *   deferred; it must stay possible: docs/content-read-core-design.md §4.7.)
 * - Morph's media paths come back as Morph sent them, relative, as from
 *   `@morph/sdk/start` (README.md, "Media URL mode").
 *
 * Server only: frontmatter, endpoints and middleware.
 *
 * Theme code imports this as `@morph/sdk/astro`. The platform resolves that
 * name to its own copy written into the workspace (`.morph/sdk/`); the Theme
 * does not carry or own these files.
 */
import { createMorphReader, MORPH_RENDER_CONTEXT_HEADER } from "../src/client";
import { MorphError } from "../src/index";
import type {
  Morph,
  MorphCollectionEntry,
  MorphLayout,
  MorphLayoutName,
  MorphLayoutReadOptions,
  MorphPage,
  MorphPageReadOptions,
  MorphProductList,
  MorphProductListParams,
  MorphProductResult,
} from "../src/index";

export * from "../src/index";

/** The header the platform names a request's content source in. */
export const MORPH_CONTENT_ORIGIN_HEADER = "x-morph-content-origin";

/**
 * Where the platform keeps each render's request: its AsyncLocalStorage, of
 * which this entry needs only `getStore`.
 */
export interface MorphRenders {
  getStore(): Request | undefined;
}

/**
 * Where the storage is kept: on `globalThis`, under a registered symbol, not
 * in this module. A dev server loads this module again after a save while the
 * middleware, or Astro's kept handler, is still the one from before; a copy
 * per load would leave the page without its request.
 */
const RENDERS = Symbol.for("morph.sdk.renders");
const shared = globalThis as { [RENDERS]?: MorphRenders };

/**
 * Called by the platform's middleware, when it is loaded. The storage holds
 * no request outside a render, so keeping it keeps none either.
 */
export function useMorphRenders(source: MorphRenders): void {
  shared[RENDERS] = source;
}

/**
 * Where the platform's middleware leaves a page's own address when Astro
 * renders it at another one: "/about.html" for the page of "/about", under
 * `build.format` "file" or "preserve". Morph keys content by the page.
 */
const ADDRESSES = Symbol.for("morph.sdk.addresses");
const addresses = globalThis as {
  [ADDRESSES]?: WeakMap<Request, Readonly<{ from: string; to: string }>>;
};

/** The address a read of the page being rendered is kept under. */
function pageAddress(path: string): string {
  const request = shared[RENDERS]?.getStore();
  const own = request && addresses[ADDRESSES]?.get(request);
  return own && own.from === path ? own.to : path;
}

/** The content origin a request may read: the platform's header only. */
export function contentOriginFor(request: Request): string {
  const forwarded = request.headers.get(MORPH_CONTENT_ORIGIN_HEADER);
  if (forwarded !== null) return forwarded;
  throw new MorphError("no_content_source", null);
}

/**
 * A reader for the render running now. Created per call and never kept: the
 * next call, from this render or another, asks again.
 */
export function morphForRequest(): Morph {
  const request = shared[RENDERS]?.getStore();
  if (!request) throw new MorphError("no_content_source", null);
  const renderContext = request.headers.get(MORPH_RENDER_CONTEXT_HEADER);
  // As `@morph/sdk/start`: a published render (the release id marks it)
  // never falls back to unpinned reads, which could mix two releases across
  // a publish. Core alone verifies the signed context.
  if (request.headers.has("x-morph-release-id") && !renderContext?.trim()) {
    throw new MorphError("no_content_source", null);
  }
  return createMorphReader(
    { baseUrl: contentOriginFor(request) },
    // The hosted entry's mode, as `@morph/sdk/start`'s: see the comment above.
    // The render context keeps this render's page reads on its release.
    {
      mediaUrls: "relative",
      renderContext,
    },
  );
}

/**
 * The reads a Theme calls, each resolving the render's source when called.
 * Holds no state: every method asks `morphForRequest()` again.
 */
export const morph: Morph = {
  pages: {
    async get(
      path: string,
      options?: MorphPageReadOptions,
    ): Promise<MorphPage> {
      // Forwarded only when given, so a legacy call reaches the core exactly
      // as it did before the option existed.
      return options === undefined
        ? morphForRequest().pages.get(pageAddress(path))
        : morphForRequest().pages.get(pageAddress(path), options);
    },
    isHidden(page: MorphPage, slotId: string): boolean {
      return page._hidden.includes(slotId);
    },
  },
  layouts: {
    async get(
      name: MorphLayoutName,
      options: MorphLayoutReadOptions,
    ): Promise<MorphLayout> {
      return morphForRequest().layouts.get(
        name,
        typeof options?.path === "string"
          ? { ...options, path: pageAddress(options.path) }
          : options,
      );
    },
    isHidden(layout: MorphLayout, slotId: string): boolean {
      return layout._hidden.includes(slotId);
    },
  },
  collections: {
    async list(name: string): Promise<readonly MorphCollectionEntry[]> {
      return morphForRequest().collections.list(name);
    },
    async get(
      name: string,
      slug: string,
    ): Promise<MorphCollectionEntry | null> {
      return morphForRequest().collections.get(name, slug);
    },
  },
  products: {
    async list(params?: MorphProductListParams): Promise<MorphProductList> {
      return morphForRequest().products.list(params);
    },
    async get(handle: string): Promise<MorphProductResult | null> {
      return morphForRequest().products.get(handle);
    },
  },
};

/**
 * Where the platform hands a build's (or a Live Preview's) content source to
 * `morphLoader`. A content loader runs in Astro's own process during content
 * sync, outside any render, so no request names the source; Morph's
 * integration, which starts the content server, sets this before the content
 * config is read. Kept on `globalThis` under a registered symbol because the
 * integration and this module are loaded by different module loaders in the
 * one process. Never set by a Theme.
 */
export const MORPH_COLLECTIONS_SOURCE = "morph.sdk.collectionsSource";

/** What the platform's integration hands to `morphLoader`. */
export interface MorphCollectionsSource {
  /** The content origin collection reads go to. */
  readonly origin: string;
  /** The schema of a declared collection, built by the platform, or none. */
  schema?(name: string): unknown;
  /** Told of each `morphLoader(name)` the content config makes. */
  declared?(name: string): void;
  /**
   * Refuses (throws) unless the collection Astro resolved under `name` is a
   * `morphLoader` one with no schema of its own. Asked by the loader before
   * it reads.
   */
  inspect?(name: string): void | Promise<void>;
  /** Told when a collection was read and stored whole. */
  loaded?(
    name: string,
    /** The store written to and the entries put in it, to compare later. */
    stored?: {
      store: MorphLoaderContext["store"];
      entries: readonly { id: string; data: Record<string, unknown> }[];
    },
  ): void;
  /** Told when a collection could not be read or stored. */
  failed?(name: string, error: unknown): void;
}

function collectionsSource(): MorphCollectionsSource | undefined {
  return (globalThis as Record<symbol, unknown>)[
    Symbol.for(MORPH_COLLECTIONS_SOURCE)
  ] as MorphCollectionsSource | undefined;
}

/** The part of Astro's loader context `morphLoader` uses. */
export interface MorphLoaderContext {
  store: {
    clear(): void;
    set(entry: {
      id: string;
      data: Record<string, unknown>;
      digest?: string;
    }): unknown;
  };
  parseData(props: {
    id: string;
    data: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
  generateDigest(data: Record<string, unknown>): string;
}

/** An Astro content loader (`Loader`), as far as this package names it. */
export interface MorphLoader {
  name: string;
  schema?: any;
  load(context: MorphLoaderContext): Promise<void>;
}

/**
 * The Astro content loader of one collection the Theme declares in
 * `src/morph/collections.ts`:
 *
 *   defineCollection({ loader: morphLoader("cases") })
 *
 * Write no `schema` beside it: the fields are the declaration's, and the
 * platform gives the loader a schema built from it. An entry's `id` is its
 * slug and its `data` its field values, as `morph.collections.list` reads
 * them; this is that same read, from the source the platform names.
 *
 * A read that fails throws; the loader never stores an empty collection in
 * place of one it could not read.
 */
export function morphLoader(name: string): MorphLoader {
  const source = collectionsSource();
  const schema = source?.schema?.(name);
  // Frozen: the loader keeps its schema and its `load` as they are returned.
  // What Astro resolved for the collection is the platform's to check
  // (`inspect`), as is what the store holds afterwards (`loaded`).
  const loader: MorphLoader = Object.freeze({
    name: "morph-loader",
    ...(schema ? { schema } : {}),
    async load(context: MorphLoaderContext): Promise<void> {
      const current = collectionsSource();
      try {
        if (!current) throw new MorphError("no_content_source", null);
        await current.inspect?.(name);
        const entries = await createMorphReader(
          { baseUrl: current.origin },
          { mediaUrls: "relative" },
        ).collections.list(name);
        // Every entry is checked before any is stored: all or none.
        const parsed: { id: string; data: Record<string, unknown> }[] = [];
        for (const entry of entries) {
          parsed.push({
            id: entry.slug,
            data: await context.parseData({ id: entry.slug, data: entry.data }),
          });
        }
        context.store.clear();
        for (const entry of parsed) {
          context.store.set({
            id: entry.id,
            data: entry.data,
            digest: context.generateDigest(entry.data),
          });
        }
        current.loaded?.(name, { store: context.store, entries: parsed });
      } catch (error) {
        current?.failed?.(name, error);
        throw error;
      }
    },
  });
  source?.declared?.(name);
  return loader;
}
