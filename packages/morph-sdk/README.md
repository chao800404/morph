# Morph SDK v0 (read core)

One framework-agnostic core for reading published Morph content and public products. It imports nothing outside this folder: no React, TanStack Start, Astro or Morph server code. It talks to Morph over HTTP only.

The contract is proposed in [draft PR #245](https://github.com/chao800404/morph/pull/245). It is **not published to npm**. The app's own code does not import it; the platform copies it into every TanStack Start and Astro Theme workspace (see "How a Theme gets the SDK"). `start/` is the platform's thin entry for a hosted Start Theme (`@morph/sdk/start`); `astro/` is the one for a hosted Astro Theme (`@morph/sdk/astro`, see "Astro"). The Starter migration comes later.

```ts
import { createMorph, MorphError } from "@morph/sdk";

const morph = createMorph({ baseUrl: "https://shop.example.com" });

const home = await morph.pages.get("/"); // server side only
const layout = await morph.layouts.get("default", { path: "/" }); // the shared header, footer…
const own = await morph.pages.get("/", { scope: "page" }); // the page's sections only
const list = await morph.products.list({ q: "linen", page: 1, limit: 12 });
const one = await morph.products.get("linen-shirt"); // null if not found
```

## What v0 does (wraps Morph's current API)

- **`createMorph({ baseUrl, fetch? })`**
  - Keeps only the origin and the fetch.
  - Nothing about a request (store, preview, credential) is kept between calls.
  - `baseUrl` must be an `http(s)` origin, optionally with one trailing `/` (dropped). Any other path, a query or credentials are refused.
- **Every read**
  - Does not follow redirects (`redirect: "manual"`). A 3xx or an opaque redirect throws `redirect_refused`, and its body is not read.
  - Reads at most 2 MB (the local development proxy's cap). A larger declared `content-length` is refused before reading; otherwise the body is counted as it streams and reading stops once the cap is passed.
- **`pages.get(path)`**
  - Reads `GET <baseUrl>/_morph/content?path=`, which serves published content only: the active release's.
  - In a hosted Theme (`@morph/sdk/start`, `@morph/sdk/astro`), each page read also sends back the render context the platform sent with the request being served (`x-morph-render-context`). Every read of that render then stays on the release the page was resolved to, even if a publish or rollback lands mid-render. `createMorph` never sends one.
  - Returns the Starter's `MorphPage` shape: slots spread onto one object, hidden slot ids in `_hidden`.
  - Refused in a browser (`window` and `document` both present), because the endpoint sends no CORS headers. This throws `invalid_content_origin` before anything is sent; v0 keeps the code set the same as the Starter's and #245's rather than adding one.
- **`layouts.get("default", { path })`** and **`pages.get(path, { scope: "page" })`**: see "Shared layout content".
- **`products.list({ q, page, limit, order })`**
  - Accepts only the parameters the Store API has, and checks them the way the API does before sending.
  - Returns `{ products, pagination, context }`.
- **`products.get(handle)`**
  - Returns `{ product, context }`.
  - Returns `null` only for the Store API's own JSON `404 { error: "NOT_FOUND" }`.
- **No key is sent.** On the merchant host both reads are scoped by host.
- **Morph paths follow the entry's media URL mode** (see "Media URL mode"). From `createMorph` they are made absolute against `baseUrl`; from `@morph/sdk/start` they stay as Morph sent them. Only paths with these prefixes are ever rewritten:
  - `/_storefront-media/…` (page media);
  - `/api/store/assets/…` (product images).

## Shared layout content

A page renders inside a shared layout: the header, the footer, an announcement bar. The layout's content is one Document, the store's singleton layout. The author edits it once, and every page shows it.

`pages.get(path)` has always returned the layout's sections and the page's own sections together, in one slot namespace. Two more reads return them separately. Both take the page being rendered:

```ts
const layout = await morph.layouts.get("default", { path }); // the layout's sections, as this page shows them
const page = await morph.pages.get(path, { scope: "page" }); // the page's own sections
const both = await morph.pages.get(path); // unchanged: merged, as before

if (!morph.layouts.isHidden(layout, "header")) render(layout.header);
```

### `layouts.get(name, { path })`

- **What it returns.** A `MorphLayout`, which has the same shape as `MorphPage`. It holds the sections the layout Document declares, as the page at `path` renders them.
- **Hidden sections.** `_hidden` lists every id the merged read hides on that page, whichever Document hid it. A hidden section carries no values. Layout and page share one slot namespace, so a page can hide a layout section on itself. That is why the layout read is per page.
  - The list also covers a section the layout component renders from its own defaults without declaring it: if the page hides that id, the layout read hides it too, as the merged read does.
  - A path with no Document of its own reads the layout as the author left it.
  - `layouts.isHidden` (or `pages.isHidden`) reads `_hidden` the same way as on a page.
- **Name.** One layout exists today, `"default"`. Any other name throws `invalid_request` before anything is sent.
- **Path.** `path` is required, because the page cannot be derived. A Start loader runs on a server-function request on client navigation, so the request URL is not the page.
  - A missing or bad path throws `invalid_path`.
  - Any option other than `path` throws `invalid_request`.
- **Collisions.** If the page shows its own section under a layout id, every read has the page's values for that id, because that is what the page renders. So a layout component reading it shows what the merged read shows.

### `pages.get(path, { scope: "page" })`

- **What it returns.** The sections declared by the Document that `path` resolves to, without the layout's.
- **Hidden sections.** `_hidden` lists every id the merged read hides on that page, as for the layout read.
- **No Document.** A path with no Document of its own has no sections of its own: `_hidden` alone, with whatever the layout hides.
- **Options.** Any other option or `scope` value throws `invalid_request` before anything is sent. `{}` and `{ scope: undefined }` give the merged read.

### What both reads share

- **One source of truth.** Both are cut from that path's merged read on the server. They never show a value the merged read hides on that path, and they never disagree with it.
  - Without id collisions, `{ ...layout, ...page }` (without `_hidden`) equals the merged slots.
  - Public media authorisation is unchanged, because both reads stay within what the merged read and the layout alone already emit.
- **The merged read is unchanged.** `pages.get(path)` sends the same request as before, and Morph answers it byte for byte as before.
- **Same reader as `pages.get`.** Both use:
  - the request's content origin;
  - in a hosted Theme, its render context, so a page and its layout read in one render come from the same release on the public site;
  - server-only reads, read only;
  - the same error codes, with resource `"page"`.
- **Every source answers them.** All of them answer from the same Documents through Core's own resolver (`resolveStorefrontContent` with a `scope`):
  - the public site, from the pinned or active publication;
  - Build Preview, from the build's publication;
  - the Live Preview, from the confirmed draft snapshot. This covers the Start and Astro Workers, the dev server and the in-page fetch shim.
    - **Live edits.** The page's live edits are included, and an unsaved edit stays on the path it was made on.
    - **One snapshot per request.** Both Workers pin one snapshot per request, including reads made while a response body streams. So one render's reads never mix two drafts.
  - a build's prerender, from the sealed snapshot. This covers Start and Astro, native and platform builds.

### Wire format

| Read | Request | Answer |
| --- | --- | --- |
| merged (legacy) | `GET /_morph/content?path=/x` | `{ slots, hiddenSlots }`, unchanged |
| page-only | `GET /_morph/content?path=/x&scope=page` | `{ scope: "page", slots, hiddenSlots }` |
| layout | `GET /_morph/content?scope=layout&layout=default&path=/x` | `{ scope: "layout", layout: "default", slots, hiddenSlots }` |

- **Versioned by the echo.** A content source from before scoped reads ignores `scope` and answers with merged content that names no scope. The SDK refuses a scoped answer that does not name the scope (and layout) it asked for, with `invalid_response`. So merged content is never read as a layout or as page-only.
  - Old SDK copies in existing builds never send `scope`, so they get the legacy answer.
- **One rule for the query.** One function holds it, `storefrontContentScopedRead` (`src/lib/storefront/service/storefront-content-read.ts`). The preview and prerender servers embed it by source.
  - It takes exactly one `path`, which starts with `/`, is at most 500 characters, and has well-formed percent-escapes.
  - It normalises the path to one canonical key, so `/關於` and `/%E9%97%9C%E6%96%BC` are one page:
    - the URL pathname spelling, with non-ASCII percent-encoded, as `Astro.url.pathname` and a browser's `location.pathname` spell it;
    - no query and no trailing `/`.
- **Unusable queries.** Core refuses them with 400. Examples: an unknown scope, a missing or repeated path, a malformed escape, another layout name. The preview and prerender servers refuse them as they refuse an unreadable read.
- **Caching on the public site.** A scoped answer has its own `ETag`, with the path percent-encoded: `"<release>:page:<path>"` or `"<release>:layout:default:<path>"`. The merged one keeps `"<release>:<path>"`.
  - Both use the merged read's cache policy. A read with no render context is `public, max-age=60, must-revalidate`, so a cache may serve the previous release's answer for up to 60 seconds after a publish or rollback, exactly as for the merged read.
  - A read with a render context, which is what a hosted Theme's page render sends, is `private, no-store` and always pinned to its release.

### Not in this change

- **The bare name.** `@morph/sdk` still resolves to the generic client (`createMorph`) in every workspace (`theme-morph-sdk.ts`). A hosted Theme imports the request-scoped `morph` from `@morph/sdk/start` or `@morph/sdk/astro`. Mapping the bare name to the framework adapter is the later "uniform SDK import" step.
- **Other work:** Core's binding analysis of layout reads, layout writes from the editor, and more than one layout.
- **The local development proxy.** The opt-in proxy (`morph-dev-content-proxy.ts`) forwards only `path`. It answers browser navigation reads, and scoped reads are server only.

## Errors

Every failure throws a `MorphError` with a `code`, a `resource` (`"page"`, `"product"`, or `null` for configuration), and the HTTP `status` when there was one. A refusal from a `storage` call also carries `reason`: the service's own identifier for it, or `null` (see "Private storefront uploads").

- **Fixed messages.** Messages are written in the SDK. They never carry the response body, the address, the query or the underlying error.
- **No silent fallback.** No failure falls back to `{}`, an empty page or an empty list.

| Code                     | When                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `invalid_content_origin` | Bad `baseUrl`; or `pages.get` called in a browser                                                     |
| `invalid_path`           | Page path not starting with `/`, or longer than 500 characters; a missing `layouts.get` path          |
| `invalid_request`        | Unsupported list parameter or bad handle (checked before sending); or the API's `400 INVALID_REQUEST`; an unknown `pages.get` option or layout name (checked before sending) |
| `invalid_store_context`  | The API's `401 INVALID_STORE_CONTEXT`                                                                 |
| `content_not_found`      | A plain 404 from the host lookup: the address has no published store. Any 404 on a page read.         |
| `store_unreachable`      | Network failure, timeout (15 s), or a body that breaks off                                            |
| `redirect_refused`       | A 3xx, or an opaque redirect (status 0); the body is not read                                         |
| `response_too_large`     | A body, or a declared `content-length`, over 2 MB                                                     |
| `store_error`            | Any other non-2xx                                                                                     |
| `invalid_response`       | Not JSON, or not the expected shape; a scoped read answered without naming its scope                  |
| `reserved_slot`          | A slot named `_hidden`                                                                                |

`no_content_source` is in the type for parity with the Starter. The core never produces it, because there is always a `baseUrl`. `@morph/sdk/start` produces it when the request carries no `x-morph-content-origin` header and no development fallback applies.

## Astro

`@morph/sdk/astro` is the hosted Astro entry. An Astro page reads in its frontmatter exactly as ROADMAP 1.2 writes it:

```astro
---
import { morph } from "@morph/sdk/astro";
import Hero from "../components/Hero.astro";
const home = await morph.pages.get("/");
const { hero } = home;
---
<Hero {...hero} />
```

- **The request.** Astro has no `getRequest()`, and a module a page imports does not see `Astro.request`. So the platform's middleware runs every render inside an AsyncLocalStorage that holds that render's request, and hands that storage to this entry (`useMorphRenders`). Each read takes the request from there. The middleware and its storage are the platform's (`src/lib/storefront/compiler/theme-morph-sdk.ts`), not this package's: the package names no Node built-in, so it still passes `pnpm check:sdk-package`.
- **Wiring.** Morph's own Astro integrations add the middleware with `addMiddleware({ order: "pre" })`: the Live Preview's (`astro-preview-workspace.ts`) and the build's (`astro-native-prerender.ts`). It runs before any middleware of the author's. The author writes no middleware and no reader, and their `astro.config.*` is not changed.
- **Source.** The source is the platform's `x-morph-content-origin` header only. On the public site Core sets it; in the Live Preview the preview Worker sets it, for the draft snapshot; when prerendering, the build's wrapper sets it, for the sealed snapshot.
- **Failures.**
  - A read outside a wired render, or a request without the header, fails with `no_content_source`. It never falls back to default content.
  - Reading published content on the author's own machine is deferred, but must stay possible (docs/content-read-core-design.md §4.7).
- **AsyncLocalStorage on Workers.** The official `@astrojs/cloudflare` adapter already adds `nodejs_als` to the Worker config it writes, when no ALS-capable flag is set. Morph adds nothing.
- **Build identity.** An Astro build names the SDK it carries in its compiler version, as a Start build does: `<astro>+morph-sdk.<16 hex>`.

## Pictures

Morph serves the pictures of published content and of products at six widths:
320, 640, 960, 1280, 1920 and 2560 pixels. `morphImage` writes the attributes
that let the browser take the one it needs:

```jsx
import { morphImage } from "@morph/sdk";

<img
  {...morphImage(hero.image, { sizes: "(min-width: 60rem) 50vw, 100vw" })}
  alt={hero.image.alt}
/>
```

- It takes an address, an image field's `{ src, alt }`, or a product's picture.
  The same object works on an `<img>` in an Astro file.
- `sizes` says how wide the picture is shown. Left out, it is `100vw`.
- Pictures load lazily. Give the first large picture of a page
  `{ priority: true }`.
- `width` and `height` are written when Morph knows the picture's size, so the
  page does not move while it loads. Content whose picture was chosen before
  this existed has none until the picture is chosen again; `width` and `height`
  can also be given as options. Style the picture with `height: auto` where
  only its width is set.
- An address Morph does not serve (another site's, a file of the Theme, the
  editor's preview) is left as it is, without a `srcset`. A plain `<img>` is
  never rewritten.
- In Design the picture is selected as its field either way. The Position
  control also needs `src` written as its own attribute, as the Starter does:
  `src={image.src} srcSet={morphImage(image.src).srcSet} sizes="50vw"`.
- The helper reads no content, so a component that takes it can still be hidden
  and published. Taking anything else of the SDK in a component cannot.
- In an Astro Theme, a picture that is a file of the Theme belongs to Astro's
  own `<Image>`.

What is sent: WebP where the browser takes it, else the picture's own format;
never larger than the original. SVG, GIF, AVIF, animated pictures and files over
20 MB are sent as they are, and so is any picture whose resize fails. A width
that is not one of the six is answered with 400.

## How a Theme gets the SDK

A Theme does not install the SDK or own its files. The platform puts a copy in each build workspace, so the code a Theme runs is the code these tests ran.

1. **Sources.** `packages/morph-sdk/src/*.ts`, `packages/morph-sdk/start/*.ts` and `packages/morph-sdk/astro/*.ts`. Test files are left out.
2. **Generator.** `scripts/generate-morph-sdk-sources.mjs` is the only way the generated module is produced. Run `pnpm generate:morph-sdk` after any SDK change and commit the result.
   - It refuses an import that would not resolve in a workspace. Only the copy itself and `@tanstack/react-start` (and `/server`) are allowed.
   - `--check` (`pnpm check:morph-sdk-sources`) writes nothing. It exits 1 when the committed module is stale.
   - It is not a pre-step of `typecheck`, `test` or `build`, because a pre-step would repair a stale copy before anyone saw it. `src/lib/storefront/compiler/morph-sdk-sources-freshness.test.ts` runs `--check` in `pnpm test`, so a stale copy fails CI.
3. **Generated module.** `src/lib/storefront/compiler/morph-sdk-sources.generated.ts` (do not edit) exports:
   - `GENERATED_MORPH_SDK_SOURCES`: the files, at `.morph/sdk/src/*` and `.morph/sdk/start/*`;
   - `MORPH_SDK_SOURCE_HASH`: SHA-256 of the UTF-8 JSON `[[path, content], …]`, in path order.
4. **Workspace.** `theme-morph-sdk.ts` hands the files to every TanStack Start workspace, and every Astro preview and build workspace (`astro-preview-workspace.ts`, `astro-native-prerender.ts`), under `.morph/sdk/`:
   - the platform preview and build (`theme-sandbox-workspace.ts`, Themes with a route registry);
   - the local platform build runner (`local-vite-theme-build-runner.ts`), which writes the same files and aliases into its own configs;
   - the native Start build (`tanstack-start-native-build.ts`).
   A Theme file at the same path is replaced, never used.
5. **Aliases.** The generated Vite config (`theme-sandbox-workspace.ts`), the local runner's in-process configs (`themeMorphSdkAliases`) and the native wrapper (`tanstack-start-native-wrapper.ts`) map the exact names `@morph/sdk` → `.morph/sdk/src/index.ts`, `@morph/sdk/start` → `.morph/sdk/start/index.ts` and `@morph/sdk/astro` → `.morph/sdk/astro/index.ts`. They come before the Theme's own aliases. Any other `@morph/…` name is an unapproved package.

### Build identity

Every TanStack Start build records the SDK it was built with, in the build record's existing `compiler_version`. The value is `<toolchain>+morph-sdk.<first 16 hex of MORPH_SDK_SOURCE_HASH>`, for example `4.1.17+morph-sdk.0123456789abcdef`. A native build uses the pinned `@tanstack/react-start` version in place of `4.1.17`.

- The compiler version feeds `inputHash`, the reuse match (`findSucceededBuildByIdentity`), the runners' identity check and the artifact store's check. So an SDK change gives the same revision a new identity, and an old artifact is never reused for it.
- The value is frozen on the record when the build starts. A recorded build keeps naming its own SDK, and its hash still verifies after the SDK changes.
- A preview's workspace fingerprint covers every planned file, the copy included. So after an SDK change, the old workspace is not reused as current.

To compare a build with a checkout, take `MORPH_SDK_SOURCE_HASH` from the generated module. Its first 16 hex digits must match the suffix of the build's `compilerVersion`.

### Identity coverage of platform-injected files

Three kinds of file reach a Theme's workspace from the platform rather than from the Theme's revision. The table shows what notices a change to each. Paths are under `src/lib/storefront/`. Line numbers are as of this change.

- **Preview identity:** `themeWorkspaceFingerprint` (`compiler/theme-sandbox-workspace.ts:330`, computed over every planned file at `:1128`; Astro at `theme-framework/astro-preview-workspace.ts:397`).
- **Build identity:** the tuple `(sourceRevisionId, inputHash, compilerId, compilerVersion)` used by the reuse match (`service/theme-build.service.ts:118-171` → `dal/storefront-theme-build.dal.ts:394-419`), the runners' identity check and the artifact store (`compiler/cloudflare-r2-theme-build-artifact-store.ts:230`). `inputHash` (`compiler/theme-compiler-hasher.ts:62-115`) covers the revision's files and binary digests, the entry, the dependencies, the content snapshot, the framework, `toolchainId` and the compiler id and version. `toolchainId` is the SHA-256 of the Sandbox image's toolchain manifest (`theme-framework/theme-toolchains.ts:13-17`), so it names the installed packages, not anything Morph writes.

| Part | Written by | Preview identity | Build identity | In builds? |
| --- | --- | --- | --- | --- |
| (a) SDK copy, `.morph/sdk/*` | Start Themes, preview and build: `compiler/theme-sandbox-workspace.ts:609`; local platform build runner: `compiler/local-vite-theme-build-runner.ts:419-432`; native Start: `theme-framework/tanstack-start-native-build.ts:155` | **Covered.** A planned file like any other. Test: `compiler/theme-build-sdk-identity.test.ts:170` | **Covered** through `compilerVersion` = `<toolchain>+morph-sdk.<16 hex>` (`compiler/theme-morph-sdk.ts:68`). Set by the materializer default (`compiler/theme-build-materializer.ts:469`), both runners (`compiler/local-vite-theme-build-runner.ts:127`, `compiler/cloudflare-sandbox-vite-theme-build-runner.ts:247`) and native Start (`theme-framework/tanstack-start.framework.ts:89`). It feeds `inputHash` (`theme-compiler-hasher.ts:71`) and every check above. Tests: `theme-build-sdk-identity.test.ts:88-139` | Yes. Bundled into the artifact. |
| (b) Preview bridge: `compiler/preview-bridge-sources.generated.ts` → `src/morph/preview/` in the workspace, with the bridge entry and the preview content modules | Only when `mode === "preview-server"` (`compiler/theme-sandbox-workspace.ts:660-685`); Astro preview: `theme-framework/astro-preview-workspace.ts:358` | **Covered.** Planned files, fingerprinted with the rest | **Not applicable.** Never written into a build: not in mode `"build"`, not in the native Start plan (`tanstack-start-native-build.ts:137-161`), not in the Astro native build. The `index.html` script tag is preview-only too (`theme-sandbox-workspace.ts:650`). | **No.** Preview only. |
| (c) Platform wrappers: generated `vite.config.ts` with the SDK aliases and the prerender content plugin (`compiler/theme-sandbox-workspace.ts:745`, `:1015`, `:1119`); `wrangler.json` (`:583`); the full-Start preview Worker and client (`:616`, preview only); the local runner's in-process Vite configs (`compiler/local-vite-theme-build-runner.ts`, build only); native `.morph/vite.config.ts`, `.morph/native-build-hooks.mjs`, `.morph/native-build-loader.mjs`, `.morph/wrangler.json` (`theme-framework/tanstack-start-native-build.ts:137-153`); Astro native `.morph/` wrapper (`theme-framework/astro-native-build.ts:40-55`); Astro preview `.morph/astro.preview.config.mjs`, integration and `wrangler.preview.json` (`theme-framework/astro-preview-workspace.ts:66-71`) | As listed | **Covered.** Planned files, fingerprinted with the rest | **GAP.** Not covered. The wrapper text comes from the running Morph's code. It is in none of the inputs to `inputHash`, and it is not in `compilerVersion` (a fixed toolchain version, plus the SDK hash for Start) or `toolchainId` (the image manifest). After a Morph change that alters a wrapper, the same revision keeps the same identity tuple. | Yes |

**Gap (c), current exposure.** Reuse by identity is opt-in. `reuseExisting` defaults to `false` (`service/theme-build.service.ts:101`), and no product code path sets it. So today no artifact is handed back across a wrapper change. The gap matters once reuse is enabled, and for provenance: a build record does not say which wrapper built it. It is not fixed here.

**Proposal for (c), not implemented.** Name the wrappers in the same build-metadata slot as the SDK, with no schema change:

- A generator (or the existing SDK one) renders each wrapper with fixed canonical inputs: the native wrapper config, hooks and loader; the platform `vite.config.ts` and `wrangler.json` of a canonical Start fixture in mode `"build"`; the Astro wrapper. Build-specific values are left out: build id, workspace roots and content. The generator emits `MORPH_WRAPPER_HASH`, and its `--check` freshness test fails when a wrapper changes without regeneration.
- `compilerVersion` becomes `<toolchain>+morph-sdk.<12 hex>.wrap.<8 hex>`. Astro gets `<astro>+wrap.<8 hex>`.
- The column's 50-character input limit holds: `1.168.61+morph-sdk.<12>.wrap.<8>` is 45 characters.
- Existing records keep their frozen value and still verify. A new build gets a new tuple, so a reuse match can no longer cross a wrapper change.

One side effect of (a): a platform build of a legacy Theme with no route registry also records the SDK suffix, though its workspace carries no SDK. This only makes an identity change more often than needed. It never makes one too rarely.

## Compatibility contract

This section covers `@morph/sdk` and `@morph/sdk/start`. `start/api-surface.test.ts` enforces it:

- runtime names and error codes, in `pnpm test`;
- type names and signatures, in `pnpm typecheck`.

### Public surface

`@morph/sdk`:

- Values:
  - `createMorph(options: MorphOptions): Morph`;
  - `class MorphError extends Error { code: MorphErrorCode; resource: "page" | "product" | null; status: number | null; reason: string | null }`;
  - `isMorphError(value: unknown): value is MorphError`.
- Types: `Morph`, `MorphFetch`, `MorphLayout` (`= MorphPage`), `MorphLayoutName` (`"default"`), `MorphLayoutReadOptions` (`{ path: string }`), `MorphOptions` (`{ baseUrl: string; fetch?: MorphFetch }`), `MorphPage`, `MorphPageReadOptions` (`{ scope?: "page" }`), `MorphPagination`, `MorphProduct`, `MorphProductAsset`, `MorphProductList`, `MorphProductListItem`, `MorphProductListParams`, `MorphProductResult`, `MorphStoreContext`, `MorphErrorCode`, `MorphErrorResource`.
- `Morph` methods:
  - `pages.get(path: string, options?: MorphPageReadOptions): Promise<MorphPage>` (`options` added for the scoped read; a call without it is unchanged);
  - `pages.isHidden(page: MorphPage, slotId: string): boolean`;
  - `layouts.get(name: MorphLayoutName, options: MorphLayoutReadOptions): Promise<MorphLayout>`;
  - `layouts.isHidden(layout: MorphLayout, slotId: string): boolean`;
  - `products.list(params?: MorphProductListParams): Promise<MorphProductList>`;
  - `products.get(handle: string): Promise<MorphProductResult | null>`.

`@morph/sdk/start` re-exports everything above, the same values rather than copies. It adds:

- `morph: Morph`. Each call reads the current request's `x-morph-content-origin` through Start's `getRequest()`. Nothing is kept at module scope.
- `morphForRequest(): Morph`. A server-only function that returns a reader for the request being served.
- `contentOriginFor(request: Request, development?: boolean): string`.
- `MORPH_CONTENT_ORIGIN_HEADER = "x-morph-content-origin"`.

### `pages.get` is server only

- In the core, `pages.get` called where `window` and `document` both exist throws `invalid_content_origin` before anything is sent. The content endpoint sends no CORS headers.
- In `@morph/sdk/start`, the reads run through `createServerOnlyFn`. Start removes them from the client bundle, so call them from a loader's server function, a server route or `createServerFn`.

### Error codes

The codes are stable. The list is in the order of `src/errors.ts`:

`no_content_source`, `invalid_content_origin`, `invalid_path`, `store_unreachable`, `content_not_found`, `store_error`, `redirect_refused`, `invalid_response`, `response_too_large`, `reserved_slot`, `invalid_request`, `invalid_store_context`.

D5 is undecided: whether a browser call to `pages.get` should get its own code instead of `invalid_content_origin`. Until it is decided, the code stays as it is, and any change goes through the rule below.

### Media URL mode

Each entry point has one media URL mode. The mode is part of that entry's stable contract: changing an entry's mode is a breaking change, under the rule for changes below.

| Entry                         | Mode         | `/_storefront-media/…`, `/api/store/assets/…`                   | Why                                                                                                                                                                                                                                                                  |
| ----------------------------- | ------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createMorph({ baseUrl })`    | `"absolute"` | Made absolute against `baseUrl`                                 | An external site is on another origin and would resolve them against itself.                                                                                                                                                                                         |
| `@morph/sdk/start` (`morph`, `morphForRequest()`) | `"relative"` | Left exactly as Morph sent them, as the Starter's `content.ts` does | A hosted Theme's pages are served on the origin these paths belong to. Its content origin is a platform address that must never reach a page: `http://morph-preview-content.invalid` in a full-Start preview, a loopback address during a build's prerender. |

- **One implementation.** Both entries build on the same reader (`createMorphReader` in `src/client.ts`). The mode is an explicit argument, and the entry fixes it. Every other step of a read is shared: validation, size cap, refusals and errors. Only the URL step differs (`resolveMorphPaths` in `src/urls.ts`).
- **Not a caller option.** `createMorphReader` is not exported from either entry, and `MorphOptions` has no mode field. A site or Theme gets its entry's mode; it cannot choose another.
- `createMorph`, re-exported from `@morph/sdk/start`, is still the external entry. It stays absolute when called from a hosted Theme.
- Other strings are never rewritten in either mode (see "Limits").
- Tests: `src/media-urls.test.ts` (both modes, pages and products, nested arrays and objects), `start/index.test.ts` (the hosted entry against the preview, IPv4 and IPv6 loopback origins), `start/api-surface.test.ts` (each entry's mode). Integration: `local-vite-preview-server.start.test.ts` (full-Start preview), `native-prerender.test.ts` (prerendered HTML), `native-start-build.test.ts` (a native build served per request).

### What a Theme gets, and when

- **Every preview and every new build** gets the SDK the running Morph injects at that moment. An existing Theme picks up an SDK change on its next build, with no change of its own.
- **A built release keeps the SDK it was built with.** The SDK is resolved through the aliases at build time and bundled into the build's artifact, like any other module. The build's `compilerVersion` records which SDK that was.
- **Rollback restores that build's SDK.** Activating an earlier release (`activateStorefrontRelease` → `activateReleaseWithDeployment` in `storefront-release-reconciler.ts`) redeploys that release's stored build artifact from R2 (`build.artifactPrefix`). It does not rebuild. So the rolled-back site runs exactly the SDK bundled when that build ran. A source rollback (`rollbackStorefrontThemeRevision`) is different: it creates a new revision, and that revision's next build gets the current SDK.

### Rule for changes

Because every next build picks up the current SDK, a change here reaches every hosted Theme without its author doing anything.

- Only backward-compatible, additive changes go into these two entry points, for example a new optional parameter, a new method or a new export.
- Nothing is removed or renamed, and the meaning of an existing method, parameter or error code does not change. That includes when a code is thrown.
- A breaking change needs a new entry path (for example `@morph/sdk/v2` or `@morph/sdk/start/v2`), a migration plan for existing Themes, and the user's approval before it starts.
- An addition updates the lists in `start/api-surface.test.ts` and this section in the same change.

## Limits (current behaviour, not the target)

- **Empty vs. missing pages.** A path without a document of its own answers with only the layout's slots, the same as a page whose document is empty. The SDK cannot tell them apart because the service does not say. Telling them apart is a target that needs an API and Starter change (#245 §6.2).
- **`content_not_found` names a missing store, not a missing page.** Renaming it is a target in the same change.
- **A published Theme is required.** `baseUrl` must be a merchant domain with a published Theme release. A content backend without a Theme is a target (#245 §4).
- **Server only for pages.** Browser reads across origins are deferred.
- **Other relative strings stay as sent.** Content values carry no field types, so a stored relative media URL (for example `/images/a.png`) or a link is not rewritten.
- **Not implemented:**
  - `If-None-Match` / 304;
  - `pages.list`, filters, other sorting, field selection;
  - draft reads (#214);
  - the platform's publishable-key path;
  - GraphQL.

## As its own package

- **A workspace member.** It is listed in `pnpm-workspace.yaml` and stays `private`. The app does not depend on it or import it; that is stage 2 (#245 §7).
- **`pnpm check:sdk-package`** (CI: "Architecture guards") fails unless all of these hold:
  - it compiles from `tsconfig.json` in this folder alone: no app `paths`, no `baseUrl`, no `extends`, no ambient types;
  - every module a shipped file names is in this folder, or a dependency `package.json` declares;
  - Vite bundles the entry for a browser, a worker and Node with nothing loaded from outside this folder, and the Node bundle imports.

  This proves the package is self-contained and bundles for those targets. It does not prove that a Start or Astro app builds with it, or that it runs in a browser or a Worker.
- **Two entries.** `.` (the core) and `./start` (the hosted thin entry). `./start` imports `@tanstack/react-start` and `@tanstack/react-start/server`. That is declared as an optional peer dependency, pinned to the Start toolchain's version. The core needs it not at all.
  - The import scan above covers both entries.
  - The package's own `tsconfig.json` and the bundles cover only `.`.
  - `./start` is type-checked by the app's `pnpm typecheck` and tested in `pnpm test`, including real preview and Start builds (see "Media URL mode").

## Staff access on a published site

Use the named `auth` export from `@morph/sdk` in browser code on the storefront origin. This API uses same-origin cookies and never takes a token or a configurable API origin.

```ts
import { auth } from "@morph/sdk";

const viewer = await auth.getViewer();
if (!viewer) {
  window.location.assign(auth.signInUrl("/member"));
}
```

Start sign-in with a top-level navigation. An administrator confirms the target site on the CMS for every login. The grant is tied to that hostname, the storefront and the CMS session for at most four hours. Only the viewer ID is returned. Treat any JavaScript on the site as able to exercise the grant. Scope checks still run in Core. Use `await auth.signOut()` to revoke the website grant and clear site storage and caches. Preview is unavailable (403). Server-side Theme code cannot obtain the grant.

To guard server-rendered pages and their private assets, add `src/morph.staff.json` to the Theme source with e.g. `{"paths":["/member"]}`. Use up to 32 absolute ASCII path prefixes made of letters, digits, underscores and hyphens. Core stores them with the release, so rollback restores the previous list. Staff pages require SSR. A static build or a registered static page under a protected prefix prevents publication. Put sensitive data behind authorized APIs. A route prefix does not secure a separate public URL serving the same content.

## Private storefront uploads

Import `storage` from `@morph/sdk` in browser code on the published site. A staff grant with the corresponding read or write scope is required. Files are scoped to one storefront and one user. The storage API accepts PNG, JPEG, WebP and binary glTF (GLB v2).

```ts
import { storage } from "@morph/sdk";

const uploadId = storage.uploadId();
const asset = await storage.put(file, uploadId);
const response = await storage.get(asset.id);
const previewUrl = await storage.url(asset.id);
await storage.delete(asset);
const trash = await storage.list({ deleted: true });
const deleted = trash.items.find(item => item.id === asset.id);
if (deleted) await storage.restore(deleted);
```

Keep the same upload ID and identical file across retries, including a lost response. A completed retry returns the same asset. Use a new upload ID for new content.

A refused call throws a `MorphError` with code `store_error`, the HTTP `status`, and the service's identifier in `reason`. Two refusals share status 409 and need different handling:

| `reason`             | Status | Meaning                                                                                   |
| -------------------- | ------ | ----------------------------------------------------------------------------------------- |
| `upload_in_progress` | 409    | The same file under this ID is still being processed. Ask again later with the same ID.    |
| `upload_conflict`    | 409    | This ID already belongs to a different file, or to one since deleted. Use a new upload ID. |
| `quota_unavailable`  | 429    | The site has no capacity left for this file.                                               |
| `invalid_file`       | 415    | The bytes are not the declared type or length.                                             |
| `digest_mismatch`    | 400    | The bytes received do not match the SHA-256 sent. Sending them again will not help.        |
| `upload_failed`      | 503    | Storage failed. Retry with the same ID.                                                    |
| `version_conflict`   | 409    | `delete` or `restore` was given a stale version (or a file that is not this user's).       |

`reason` is `null` when the answer carried no identifier. Treat an unknown one as you would its status. The browser computes SHA-256 and supplies the Blob body. The browser manages Content-Length. Core rejects missing or inconsistent lengths and reserves capacity before streaming to R2.

Each list page returns at most 50 entries. Pass the returned `next` cursor as `after` on the next call. Use the current entry version when deleting or restoring. Signed URLs expire in 60 seconds and must be treated as private. Deletion invalidates earlier URLs. Restoring requires requesting a fresh URL.

Defaults are 5,000,000,000 bytes per site and 50,000,000 per file. Deleted files count toward the site limit for the 30-day recovery window and until physical deletion succeeds. Exhausted capacity returns 429. A file above the hard limit returns 413. Preview cannot read or modify private files.
