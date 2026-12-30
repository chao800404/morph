// @vitest-environment node
/**
 * Collection items in a site publish, on the real D1 engine (Miniflare) with
 * every migration applied (collections v1 design, B2; §5 steps 8 and 9).
 *
 * A build is sealed with `sealForThemeBuild`, recorded as `dependent` (it
 * read a collection), and published with `publishTemplate`: the same calls
 * the editor makes. A release counts as served once its deployment is
 * recorded, which is what carry-forward reads after a rollback.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { createD1ThemeRevisionStore } from "../storage/d1-theme-storage";
import { persistThemeSourceRevisionBlobs } from "../storage/theme-source-revision-manifest";
import type { ThemeSourceBlobStore } from "../storage/theme-storage.types";
import { withThemeStartBuildIdentity } from "../compiler/theme-morph-sdk";
import { withThemeWorkerGuardIdentity } from "../compiler/theme-worker-guard-version";
import { COLLECTIONS_DECLARATION_PATH } from "../collections/collection-declaration";
import { COLLECTION_PUBLISHED_ITEM_LIMIT } from "../collections/collection-projection";
import { normalizeCollectionSlug } from "../collections/collection-slug";
import { DEPLOYED_THEME_BUILD_METADATA_KEY } from "../service/theme-worker-deployment-state";
import { ThemeBuildService } from "../service/theme-build.service";
import { STARTER_THEME_CONTENT_MODULE_SOURCE } from "../starter-theme-v3-files";
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
import {
  storefrontCollectionItemDal as itemDal,
  type CollectionWriteBasis,
} from "./storefront-collection-item.dal";
import { storefrontContentPublicationDal as publicationDal } from "./storefront-content-publication.dal";
import { storefrontReleaseDal } from "./storefront-release.dal";
import { storefrontThemeBuildDal } from "./storefront-theme-build.dal";
import { storefrontThemeDal } from "./storefront-theme.dal";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const NOW = "2026-12-17T00:00:00.000Z";

beforeAll(async () => {
  harness = await openMigratedD1("storefront-collection-publish");
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
});

const run = (sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .run();
const first = <T>(sql: string, ...args: unknown[]) =>
  harness.d1
    .prepare(sql)
    .bind(...args)
    .first<T>();
const all = async <T>(sql: string, ...args: unknown[]) =>
  (
    await harness.d1
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;

const DECLARATION = `export const collections = {
  cases: {
    label: "案例",
    path: "/works/[slug]",
    fields: {
      title: { type: "text", label: "標題" },
      cover: { type: "image", label: "封面" },
    },
  },
};
`;
/** A later source: the same collection with one more field. */
const DECLARATION_WITH_SUMMARY = DECLARATION.replace(
  'cover: { type: "image", label: "封面" },',
  'cover: { type: "image", label: "封面" },\n      summary: { type: "textarea", label: "摘要" },',
);

const themeFiles = (declaration: string | null) => [
  {
    path: "src/routes/__root.tsx",
    content: `import { Outlet, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({ component: Root });
function Root() { return <Outlet />; }`,
  },
  {
    path: "src/morph/content.ts",
    content: STARTER_THEME_CONTENT_MODULE_SOURCE,
  },
  {
    path: "src/components/Hero.tsx",
    content: `export const contentFields = {
  heading: { type: "text", label: "Heading" },
} as const;
export default function Hero({ heading = "HERO-DEFAULT" }) { return <h1>{heading}</h1>; }`,
  },
  {
    path: "src/routes/index.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import Hero from "../components/Hero";
export const Route = createFileRoute("/")({ component: Home });
function Home() { return <main><Hero {...content("hero")} /></main>; }`,
  },
  ...(declaration === null
    ? []
    : [{ path: COLLECTIONS_DECLARATION_PATH, content: declaration }]),
];

type Site = {
  storefrontId: string;
  themeId: string;
  templateId: string;
  sourceRevisionId: string;
  basis: CollectionWriteBasis;
};

async function seedSite(): Promise<Site> {
  const storefrontId = randomUUID();
  const themeId = randomUUID();
  const templateId = randomUUID();
  const templateRevisionId = randomUUID();
  const sourceRevisionId = randomUUID();
  await run(
    `INSERT INTO storefronts (id, sales_channel_id, name, status, active_theme_id, created_at, updated_at)
     VALUES (?1, ?2, 'Store', 'active', ?3, ?4, ?4)`,
    storefrontId,
    `channel-${storefrontId}`,
    themeId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_themes (id, storefront_id, name, status, source_generation, release_generation, created_at, updated_at)
     VALUES (?1, ?2, 'Theme', 'draft', 1, 1, ?3, ?3)`,
    themeId,
    storefrontId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_theme_revisions (id, storefront_id, theme_id, revision_number, source_generation, message, source, snapshot, created_at, updated_at)
     VALUES (?1, ?2, ?3, 1, 1, 'Checkpoint', 'publish', '[]', ?4, ?4)`,
    sourceRevisionId,
    storefrontId,
    themeId,
    NOW,
  );
  const document = JSON.stringify({
    version: 1,
    sections: [
      {
        id: "hero",
        type: "hero",
        componentRef: "src/components/Hero.tsx",
        enabled: true,
        props: { heading: "Welcome" },
      },
    ],
  });
  await run(
    `INSERT INTO storefront_theme_templates (id, theme_id, type, name, route_path, document,
       draft_revision_id, published_revision_id, draft_generation, created_at, updated_at)
     VALUES (?1, ?2, 'index', 'Home', NULL, ?3, ?4, NULL, 1, ?5, ?5)`,
    templateId,
    themeId,
    document,
    templateRevisionId,
    NOW,
  );
  await run(
    `INSERT INTO storefront_theme_template_revisions (id, template_id, version, document, created_by, created_at, published_at)
     VALUES (?1, ?2, 1, ?3, 'author', ?4, NULL)`,
    templateRevisionId,
    templateId,
    document,
    NOW,
  );
  const collection = await itemDal.ensureCollection({
    storefrontId,
    themeId,
    key: "cases",
    schema: { key: "cases", label: "案例", fields: {} },
    expectedSourceGeneration: 1,
  });
  return {
    storefrontId,
    themeId,
    templateId,
    sourceRevisionId,
    basis: {
      storefrontId,
      themeId,
      expectedSourceGeneration: 1,
      collectionId: collection.id,
      expectedSchemaGeneration: collection.schemaGeneration,
    },
  };
}

let clock = 0;
/** A new item; each later than the one before, so the list order is known. */
async function createItem(
  site: Site,
  slug: string,
  options: { publish?: boolean; data?: Record<string, never> | object } = {},
) {
  const normalized = normalizeCollectionSlug(slug);
  if (!normalized.ok) throw new Error(`bad slug in test: ${slug}`);
  const id = randomUUID();
  await itemDal.createItem({
    id,
    basis: site.basis,
    slug: normalized.slug,
    slugKey: normalized.slugKey,
    data: (options.data ?? { title: `T-${slug}` }) as never,
    publish: options.publish ?? true,
    createdBy: "merchant",
  });
  clock += 1;
  await run(
    "UPDATE storefront_collection_items SET created_at = ?2 WHERE id = ?1",
    id,
    new Date(Date.parse(NOW) + clock * 1000).toISOString(),
  );
  return id;
}

async function draftVersion(site: Site, id: string) {
  return (await itemDal.findItem(id, site.storefrontId))!.version;
}

async function saveItem(
  site: Site,
  id: string,
  change: { slug?: string; data?: object; publish?: boolean },
) {
  const current = (await itemDal.findItem(id, site.storefrontId))!;
  const normalized = normalizeCollectionSlug(change.slug ?? current.slug);
  if (!normalized.ok) throw new Error("bad slug in test");
  return itemDal.saveItem({
    id,
    basis: site.basis,
    slug: normalized.slug,
    slugKey: normalized.slugKey,
    data: (change.data ?? current.data) as never,
    publish: change.publish ?? true,
    expectedDraftVersion: current.version,
    createdBy: "merchant",
  });
}

async function unpublishItem(site: Site, id: string, archive = false) {
  return itemDal.unpublishItem({
    id,
    basis: site.basis,
    archive,
    expectedDraftVersion: await draftVersion(site, id),
    createdBy: "merchant",
  });
}

async function templateState(site: Site) {
  const template = (await first<{ id: string; generation: number }>(
    "SELECT draft_revision_id AS id, draft_generation AS generation FROM storefront_theme_templates WHERE id = ?1",
    site.templateId,
  ))!;
  const theme = (await first<{ release: number }>(
    "SELECT release_generation AS release FROM storefront_themes WHERE id = ?1",
    site.themeId,
  ))!;
  return { template, releaseGeneration: theme.release };
}

/**
 * Seals the site's content for a build and records the build as one that
 * read it (`dependent`), as a build that read a collection is.
 */
async function sealBuild(site: Site, dependency = "dependent") {
  const { template, releaseGeneration } = await templateState(site);
  const publication = await publicationDal.sealForThemeBuild({
    storefrontId: site.storefrontId,
    themeId: site.themeId,
    sourceRevisionId: site.sourceRevisionId,
    templateId: site.templateId,
    expectedDraftRevisionId: template.id,
    expectedDraftGeneration: template.generation,
    expectedSourceGeneration: 1,
    expectedReleaseGeneration: releaseGeneration,
    createdBy: "merchant",
  });
  const buildId = randomUUID();
  await run(
    `INSERT INTO storefront_theme_builds (id, storefront_id, theme_id, source_revision_id, status, artifact_prefix, manifest_json, compiler_id, compiler_version, framework, input_hash_format, toolchain_id, content_publication_id, content_dependency, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'succeeded', ?5, '{}', 'tailwind-v4-build', ?6, 'tanstack-start', 2, ?7, ?8, ?9, ?10, ?10)`,
    buildId,
    site.storefrontId,
    site.themeId,
    site.sourceRevisionId,
    `themes/${site.themeId}/builds/${buildId}`,
    withThemeWorkerGuardIdentity(withThemeStartBuildIdentity("1.168.32")),
    themeToolchainForFramework("tanstack-start").id,
    publication.id,
    dependency,
    NOW,
  );
  return { buildId, publication };
}

/** Publishes `buildId`; the release it made is recorded as deployed. */
async function publish(
  site: Site,
  buildId: string,
  declaration: string | null = DECLARATION,
) {
  const { template, releaseGeneration } = await templateState(site);
  await storefrontThemeDal.publishTemplate({
    beforeSwitch: async () => {},
    storefrontId: site.storefrontId,
    themeId: site.themeId,
    templateId: site.templateId,
    sourceRevisionId: site.sourceRevisionId,
    themeBuildId: buildId,
    expectedDraftRevisionId: template.id,
    expectedDraftGeneration: template.generation,
    expectedReleaseGeneration: releaseGeneration,
    createdBy: "merchant",
    verifyProductionBuild: async () => {},
    deploymentPolicyRequired: true,
    verifySourceRevision: async () => {},
    readSourceRevisionFiles: async () => themeFiles(declaration),
    listMappedDomainRoutes: async () => [],
  });
  const live = (await first<{ releaseId: string; publicationId: string }>(
    `SELECT r.id AS releaseId, r.content_publication_id AS publicationId
       FROM storefronts s JOIN storefront_releases r ON r.id = s.active_release_id
      WHERE s.id = ?1`,
    site.storefrontId,
  ))!;
  await run(
    `UPDATE storefront_releases
        SET metadata = json_set(coalesce(metadata, '{}'), ?2, ?3)
      WHERE id = ?1`,
    live.releaseId,
    `$.${DEPLOYED_THEME_BUILD_METADATA_KEY}`,
    buildId,
  );
  return live;
}

/**
 * What a build reads of its sealed content, as `ThemeBuildService` reads it;
 * with `sealSourceGeneration`, as the seal itself does.
 */
async function sealedSnapshotOf(
  site: Site,
  buildId: string,
  options: {
    declaration?: string | null;
    sealSourceGeneration?: number | null;
  } = {},
) {
  const build = (await first<{ publicationId: string }>(
    "SELECT content_publication_id AS publicationId FROM storefront_theme_builds WHERE id = ?1",
    buildId,
  ))!;
  return storefrontThemeBuildDal.readBuildContentSnapshot({
    storefrontId: site.storefrontId,
    themeId: site.themeId,
    contentPublicationId: build.publicationId,
    collectionsDeclarationSource:
      options.declaration === undefined ? DECLARATION : options.declaration,
    ...("sealSourceGeneration" in options
      ? { sealSourceGeneration: options.sealSourceGeneration }
      : {}),
  });
}

/** Seal, build and publish in one step. */
async function buildAndPublish(site: Site, declaration = DECLARATION) {
  const { buildId } = await sealBuild(site);
  return { buildId, ...(await publish(site, buildId, declaration)) };
}

/** What the live site serves of the collection, as a Theme reads it. */
async function liveCases(site: Site, declaration = DECLARATION) {
  const live = (await first<{ publicationId: string }>(
    `SELECT r.content_publication_id AS publicationId
       FROM storefronts s JOIN storefront_releases r ON r.id = s.active_release_id
      WHERE s.id = ?1`,
    site.storefrontId,
  ))!;
  const snapshot = await storefrontThemeBuildDal.readBuildContentSnapshot({
    storefrontId: site.storefrontId,
    themeId: site.themeId,
    contentPublicationId: live.publicationId,
    collectionsDeclarationSource: declaration,
  });
  return snapshot!.collections!.cases;
}

const liveState = async (site: Site) => ({
  active: await first(
    "SELECT active_release_id FROM storefronts WHERE id = ?1",
    site.storefrontId,
  ),
  releases: await first(
    "SELECT COUNT(*) AS n FROM storefront_releases WHERE storefront_id = ?1",
    site.storefrontId,
  ),
  publications: await first(
    "SELECT COUNT(*) AS n FROM storefront_content_publications WHERE storefront_id = ?1",
    site.storefrontId,
  ),
});

const asset = (id: string) => ({
  source: "asset",
  mediaType: "image",
  assetId: id,
  url: `/assets/${id}.png`,
});

describe("a publication's collection items", () => {
  it("seals every published item, a tombstone for an unpublished one, and never a draft", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    const b = await createItem(site, "案例二");
    await createItem(site, "draft-only", { publish: false });
    await unpublishItem(site, b);
    // An edit after publishing stays a draft.
    await saveItem(site, a, {
      data: { title: "UNPUBLISHED-EDIT" },
      publish: false,
    });

    const { publication } = await sealBuild(site);
    const items = publication.items.filter(
      (item) => item.itemType === "collection_item",
    );
    expect(
      items
        .map((item) => ({ contentId: item.contentId, metadata: item.metadata }))
        .sort((x, y) => x.metadata!.slug!.localeCompare(y.metadata!.slug!)),
    ).toEqual(
      [
        { contentId: a, metadata: { collection: "cases", slug: "a" } },
        {
          contentId: b,
          metadata: { collection: "cases", slug: "案例二", removed: true },
        },
      ].sort((x, y) => x.metadata.slug.localeCompare(y.metadata.slug)),
    );

    // The item DTO read back from the database carries the same metadata.
    const stored = await publicationDal.getById(
      site.storefrontId,
      publication.id,
    );
    expect(
      stored!.items.find((item) => item.contentId === b)?.metadata,
    ).toEqual({ collection: "cases", slug: "案例二", removed: true });

    // Documents and collection entries are read by their own functions.
    const documents = await publicationDal.readDocumentsForDraft({
      themeId: site.themeId,
      publication,
    });
    expect(documents.map(({ item }) => item.itemType)).toEqual(["template"]);
    const entries = await publicationDal.readCollectionEntriesForDraft({
      publication,
    });
    expect(
      entries
        .map(({ slug, removed, data }) => ({ slug, removed, data }))
        .sort((x, y) => x.slug.localeCompare(y.slug)),
    ).toEqual(
      [
        { slug: "a", removed: false, data: { title: "T-a" } },
        { slug: "案例二", removed: true, data: {} },
      ].sort((x, y) => x.slug.localeCompare(y.slug)),
    );

    // What a Theme reads: published entries only, the published values.
    const snapshot = await storefrontThemeBuildDal.readBuildContentSnapshot({
      storefrontId: site.storefrontId,
      themeId: site.themeId,
      contentPublicationId: publication.id,
      collectionsDeclarationSource: DECLARATION,
    });
    expect(snapshot!.collections).toEqual({
      cases: [{ slug: "a", data: { title: "T-a" } }],
    });
    // Collection items never enter `documents`.
    expect(snapshot!.documents.map(({ item }) => item.itemType)).toEqual([
      "template",
    ]);
  });

  it("refuses a collection item that carries a template type", async () => {
    const site = await seedSite();
    await createItem(site, "a");
    const { publication } = await sealBuild(site);
    await run(
      `UPDATE storefront_content_publication_items
          SET metadata = json_set(metadata, '$.templateType', 'page')
        WHERE publication_id = ?1 AND item_type = 'collection_item'`,
      publication.id,
    );
    await expect(
      publicationDal.getById(site.storefrontId, publication.id),
    ).rejects.toThrow("CONTENT_PUBLICATION_INVALID");
  });

  it("keeps collection items out of the published documents and the publish check's documents", async () => {
    const site = await seedSite();
    await createItem(site, "a", { data: { title: "COLLECTION-ONLY-VALUE" } });
    const { publicationId } = await buildAndPublish(site);

    const published =
      await publicationDal.listPublishedDocuments(publicationId);
    expect(published).toHaveLength(1);
    expect(JSON.stringify(published)).not.toContain("COLLECTION-ONLY-VALUE");

    const forPublish = await publicationDal.listDocumentsForPublish({
      storefrontId: site.storefrontId,
      themeId: site.themeId,
      templateId: site.templateId,
    });
    expect(forPublish).toHaveLength(1);
    expect(JSON.stringify(forPublish)).not.toContain("COLLECTION-ONLY-VALUE");
  });

  it("does not hold a publish of collection items to a render policy", async () => {
    const site = await seedSite();
    await createItem(site, "a");
    await expect(buildAndPublish(site)).resolves.toMatchObject({
      releaseId: expect.any(String),
    });
  });

  it("validates a release with collection items, tombstones included, and refuses another storefront's item", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    await createItem(site, "b");
    await unpublishItem(site, a);
    const { publicationId } = await buildAndPublish(site);
    await expect(
      publicationDal.assertValidForRelease({
        storefrontId: site.storefrontId,
        publicationId,
      }),
    ).resolves.toBeUndefined();

    // A reference to an item of another storefront is not a valid release.
    const other = await seedSite();
    const foreign = await createItem(other, "foreign");
    const foreignRevision = (await first<{ id: string }>(
      "SELECT published_revision_id AS id FROM storefront_collection_items WHERE id = ?1",
      foreign,
    ))!;
    await run(
      `UPDATE storefront_content_publication_items
          SET content_id = ?2, revision_id = ?3
        WHERE publication_id = ?1 AND item_type = 'collection_item' AND content_id = ?4`,
      publicationId,
      foreign,
      foreignRevision.id,
      a,
    );
    await expect(
      publicationDal.assertValidForRelease({
        storefrontId: site.storefrontId,
        publicationId,
      }),
    ).rejects.toThrow("CONTENT_PUBLICATION_INVALID");
  });

  it("authorises a published entry's media for visitors, and nothing of a draft or a tombstone", async () => {
    const site = await seedSite();
    await createItem(site, "a", {
      data: { title: "A", cover: asset("asset-live") },
    });
    const gone = await createItem(site, "gone", {
      data: { title: "G", cover: asset("asset-unpublished") },
    });
    await unpublishItem(site, gone);
    await createItem(site, "draft", {
      publish: false,
      data: { title: "D", cover: asset("asset-draft") },
    });
    const { publicationId } = await buildAndPublish(site);

    const keys = await publicationDal.listPublishedAssetKeys(publicationId, {
      declarationSource: DECLARATION,
    });
    expect([...keys.keys()]).toEqual(["asset-live"]);
    expect([...keys.get("asset-live")!]).toEqual(["assets/asset-live.png"]);
    // And the entry a Theme reads names the storefront's own media path.
    expect((await liveCases(site))[0].data.cover).toBe(
      "/_storefront-media/asset-live?version=assets%2Fasset-live.png",
    );
  });

  it("authorises entry media by the same projection reads use: nothing of an undeclared collection or field, nor without the release's declaration", async () => {
    const site = await seedSite();
    await createItem(site, "a", {
      data: {
        title: "A",
        cover: asset("asset-cover"),
        // Written under a declaration that has this field.
        poster: asset("asset-poster"),
      },
    });
    const { publicationId } = await buildAndPublish(site);
    const authorised = async (declarationSource: string | null | undefined) => [
      ...(
        await publicationDal.listPublishedAssetKeys(
          publicationId,
          declarationSource === undefined ? undefined : { declarationSource },
        )
      ).keys(),
    ];

    // The release's source declares `cover` only: what its reads answer.
    expect(await authorised(DECLARATION)).toEqual(["asset-cover"]);
    expect(
      (
        await authorised(
          DECLARATION.replace(
            'cover: { type: "image", label: "封面" },',
            'cover: { type: "image", label: "封面" },\n      poster: { type: "image", label: "海報" },',
          ),
        )
      ).sort(),
    ).toEqual(["asset-cover", "asset-poster"]);
    // A source that does not declare the collection reads none of it.
    expect(await authorised(null)).toEqual([]);
    expect(
      await authorised(
        `export const collections = { other: { label: "Other", fields: { cover: { type: "image", label: "Cover" } } } };`,
      ),
    ).toEqual([]);
    // No declaration named: collection entries authorise nothing.
    expect(await authorised(undefined)).toEqual([]);
  });

  it("keeps an asset that a live or restorable release's entry uses from being deleted", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a", {
      data: { title: "A", cover: asset("asset-old") },
    });
    await buildAndPublish(site);
    // The next release replaces the image; the first can still be restored.
    await saveItem(site, a, {
      data: { title: "A", cover: asset("asset-new") },
    });
    await buildAndPublish(site);

    const referenced = await publicationDal.findPublishedAssetReferences([
      "asset-old",
      "asset-new",
      "asset-never",
    ]);
    expect([...referenced].sort()).toEqual(["asset-new", "asset-old"]);
  });

  it("names the drafts that use an asset, published or not", async () => {
    const site = await seedSite();
    await createItem(site, "a", {
      data: { title: "A", cover: asset("asset-entry") },
    });
    const trashed = await createItem(site, "gone", {
      data: { title: "Gone", cover: asset("asset-trash") },
    });
    await run(
      `UPDATE storefront_collection_items SET status = 'archived' WHERE id = ?1`,
      trashed,
    );
    await run(
      `UPDATE storefront_theme_templates SET document = ?2 WHERE id = ?1`,
      site.templateId,
      JSON.stringify({
        version: 1,
        sections: [
          {
            id: "hero",
            type: "hero",
            enabled: false,
            props: { rows: [{ image: asset("asset-page") }] },
          },
        ],
      }),
    );
    const [page, revision] = [randomUUID(), randomUUID()];
    await run(
      `INSERT INTO storefront_pages (id, storefront_id, title, handle, status, draft_revision_id, created_by, created_at, updated_at)
       VALUES (?1, ?2, 'About', 'about', 'draft', ?3, 'user', ?4, ?4)`,
      page,
      site.storefrontId,
      revision,
      NOW,
    );
    await run(
      `INSERT INTO storefront_page_revisions (id, page_id, version, document, created_by, created_at)
       VALUES (?1, ?2, 1, ?3, 'user', ?4)`,
      revision,
      page,
      JSON.stringify({ image: asset("asset-about") }),
      NOW,
    );

    const { name } = (await first<{ name: string }>(
      `SELECT COALESCE(route_path, name) AS name FROM storefront_theme_templates WHERE id = ?1`,
      site.templateId,
    ))!;
    const using = (...ids: string[]) => publicationDal.findDraftAssetUsage(ids);
    expect(await using("asset-page")).toEqual([name]);
    expect(await using("asset-entry")).toEqual(["cases/a"]);
    expect(await using("asset-about")).toEqual(["/pages/about"]);
    expect(await using("asset-trash", "asset-never")).toEqual([]);
    expect(await using()).toEqual([]);
    expect(
      (await using("asset-page", "asset-entry", "asset-about")).sort(),
    ).toEqual([name, "/pages/about", "cases/a"].sort());
  });

  it(`refuses a site publish with more than ${COLLECTION_PUBLISHED_ITEM_LIMIT} published items in a collection, publishing nothing`, async () => {
    const site = await seedSite();
    for (let index = 0; index < COLLECTION_PUBLISHED_ITEM_LIMIT; index += 1) {
      await createItem(site, `item-${index}`);
    }
    // At the limit a build is sealed and published.
    const atLimit = await sealBuild(site);
    await publish(site, atLimit.buildId);
    expect(await liveCases(site)).toHaveLength(COLLECTION_PUBLISHED_ITEM_LIMIT);

    await createItem(site, "one-too-many");
    // The seal of a build for it fails where the build reads its content,
    // projected by its own source.
    const overLimit = await sealBuild(site);
    const before = await liveState(site);
    await expect(sealedSnapshotOf(site, overLimit.buildId)).rejects.toThrow(
      "COLLECTION_PUBLISHED_LIMIT_EXCEEDED",
    );
    // The earlier build cannot carry it either: the publish itself refuses.
    await expect(publish(site, atLimit.buildId)).rejects.toThrow(
      "COLLECTION_PUBLISHED_LIMIT_EXCEEDED",
    );
    expect(await liveState(site)).toEqual(before);
    expect(await liveCases(site)).toHaveLength(COLLECTION_PUBLISHED_ITEM_LIMIT);
  }, 120_000);

  it("counts the limit after projection: a collection the source no longer declares never blocks a site publish", async () => {
    const site = await seedSite();
    for (let index = 0; index <= COLLECTION_PUBLISHED_ITEM_LIMIT; index += 1) {
      await createItem(site, `item-${index}`);
    }
    // The source being built and published declares no collection: all 101
    // items are projected out, and none of them is published.
    const build = await sealBuild(site);
    expect(
      (await sealedSnapshotOf(site, build.buildId, { declaration: null }))
        ?.collections,
    ).toEqual({});
    await publish(site, build.buildId, null);
    expect(await liveState(site)).toMatchObject({
      active: { active_release_id: expect.any(String) },
    });
    // A source that declares it is still held to the limit.
    await expect(sealedSnapshotOf(site, build.buildId)).rejects.toThrow(
      "COLLECTION_PUBLISHED_LIMIT_EXCEEDED",
    );
  }, 120_000);

  describe("the seal's schema check (B3)", () => {
    const TITLE_ONLY = `export const collections = {
  cases: { label: "案例", fields: { title: { type: "text", label: "標題" } } },
};
`;
    const TITLE_NUMBER = TITLE_ONLY.replace('type: "text"', 'type: "number"');
    /** The declaration the admin's writes last accepted, at a generation. */
    const accept = (site: Site, fields: object, generation: number) =>
      run(
        "UPDATE storefront_collections SET accepted_schema = ?2, accepted_source_generation = ?3 WHERE id = ?1",
        site.basis.collectionId,
        JSON.stringify({ key: "cases", label: "案例", fields }),
        generation,
      );
    const ACCEPTED = {
      title: { type: "text", label: "標題" },
      cover: { type: "image", label: "封面" },
    };

    it("fails the seal when the source changes a field's type, and when it removes a field in use", async () => {
      const site = await seedSite();
      await createItem(site, "a", {
        data: { title: "A", cover: asset("asset-a") },
      });
      await accept(site, ACCEPTED, 1);
      const build = await sealBuild(site);

      const typeChanged = sealedSnapshotOf(site, build.buildId, {
        declaration: TITLE_NUMBER.replace(
          "} } },",
          '}, cover: { type: "image", label: "封面" } } },',
        ),
        sealSourceGeneration: 1,
      });
      await expect(typeChanged).rejects.toThrow("COLLECTION_SCHEMA_BREAKING");
      await expect(typeChanged).rejects.toThrow(
        'Field "title" changed type from text to',
      );

      // `cover` holds a value in an item's current revisions.
      const removedInUse = sealedSnapshotOf(site, build.buildId, {
        declaration: TITLE_ONLY,
        sealSourceGeneration: 1,
      });
      await expect(removedInUse).rejects.toThrow("COLLECTION_SCHEMA_BREAKING");
      await expect(removedInUse).rejects.toThrow('Field "cover" was removed or renamed');
    });

    it("seals a source that removes a field nothing in use holds, or adds one", async () => {
      const site = await seedSite();
      await createItem(site, "a", { data: { title: "A" } });
      await accept(site, ACCEPTED, 1);
      const build = await sealBuild(site);
      expect(
        (
          await sealedSnapshotOf(site, build.buildId, {
            declaration: TITLE_ONLY,
            sealSourceGeneration: 1,
          })
        )?.collections,
      ).toEqual({ cases: [{ slug: "a", data: { title: "A" } }] });
      expect(
        (
          await sealedSnapshotOf(site, build.buildId, {
            declaration: DECLARATION_WITH_SUMMARY,
            sealSourceGeneration: 2,
          })
        )?.collections?.cases,
      ).toHaveLength(1);
    });

    it("counts an item in the trash as in use until it is purged: a restore would bring its values back", async () => {
      const site = await seedSite();
      await createItem(site, "kept", { data: { title: "Kept" } });
      const trashed = await createItem(site, "trashed", {
        data: { title: "T", cover: asset("asset-t") },
      });
      await accept(site, ACCEPTED, 1);
      await unpublishItem(site, trashed, true);
      const build = await sealBuild(site);
      const withoutCover = () =>
        sealedSnapshotOf(site, build.buildId, {
          declaration: TITLE_ONLY,
          sealSourceGeneration: 1,
        });

      // Only the trashed item's draft holds `cover`.
      await expect(withoutCover()).rejects.toThrow("COLLECTION_SCHEMA_BREAKING");
      await expect(withoutCover()).rejects.toThrow(
        'Field "cover" was removed or renamed',
      );

      await itemDal.purgeItem({
        id: trashed,
        basis: site.basis,
        expectedDraftVersion: await draftVersion(site, trashed),
      });
      expect((await withoutCover())?.collections).toBeDefined();
    });

    it("does not judge a revision older than the accepted declaration: its missing fields are projected out", async () => {
      const site = await seedSite();
      await createItem(site, "a", {
        data: { title: "A", cover: asset("asset-a") },
      });
      // Accepted at generation 5; the revision being built is from 3.
      await accept(site, ACCEPTED, 5);
      const build = await sealBuild(site);
      expect(
        (
          await sealedSnapshotOf(site, build.buildId, {
            declaration: TITLE_ONLY,
            sealSourceGeneration: 3,
          })
        )?.collections,
      ).toEqual({ cases: [{ slug: "a", data: { title: "A" } }] });
      // The same source at the accepted generation or later is judged.
      for (const sealSourceGeneration of [5, 6, null]) {
        await expect(
          sealedSnapshotOf(site, build.buildId, {
            declaration: TITLE_ONLY,
            sealSourceGeneration,
          }),
        ).rejects.toThrow("COLLECTION_SCHEMA_BREAKING");
      }
    });

    it("exempts an older revision in the build service itself, which reads the generation off the revision it materialised", async () => {
      const site = await seedSite();
      await createItem(site, "a", {
        data: { title: "A", cover: asset("asset-a") },
      });
      // The workspace's declaration was accepted at generation 5; the
      // revision's own source declares the title only.
      await accept(site, ACCEPTED, 5);
      const revisionAt = (generation: number) =>
        run(
          "UPDATE storefront_theme_revisions SET source_generation = ?2, snapshot = ?3 WHERE id = ?1",
          site.sourceRevisionId,
          generation,
          JSON.stringify([
            {
              path: COLLECTIONS_DECLARATION_PATH,
              content: TITLE_ONLY,
              mimeType: "text/typescript",
              isEntry: false,
            },
          ]),
        );
      // Stops at the step after the seal: reaching it is the seal passing.
      const service = new ThemeBuildService(
        storefrontThemeBuildDal,
        undefined,
        (() => {
          throw new Error("REACHED_MATERIALIZER");
        }) as never,
        undefined,
        createD1ThemeRevisionStore({}),
      );
      const built = async (generation: number) => {
        // Sealed against the workspace as the seed left it; the revision's
        // own generation is what the service then reads.
        await revisionAt(1);
        const build = await sealBuild(site);
        await revisionAt(generation);
        await run(
          "UPDATE storefront_theme_builds SET status = 'queued' WHERE id = ?1",
          build.buildId,
        );
        return (
          await service.executeBuildOrchestration({
            storefrontId: site.storefrontId,
            themeId: site.themeId,
            buildId: build.buildId,
            runner: {} as never,
          })
        ).errorMessage;
      };

      // Cut at generation 3, before the declaration was accepted: built.
      expect(await built(3)).toBe("REACHED_MATERIALIZER");
      // Cut at the accepted generation: judged.
      expect(await built(5)).toContain("COLLECTION_SCHEMA_BREAKING");
    });

    it("is the seal's alone: a read that is not a seal projects without judging", async () => {
      const site = await seedSite();
      await createItem(site, "a", {
        data: { title: "A", cover: asset("asset-a") },
      });
      await accept(site, ACCEPTED, 1);
      const build = await sealBuild(site);
      expect(
        (
          await sealedSnapshotOf(site, build.buildId, {
            declaration: TITLE_ONLY,
          })
        )?.collections,
      ).toEqual({ cases: [{ slug: "a", data: { title: "A" } }] });
    });
  });

  it("leaves out the items of a deleted collection, though the live release pins them", async () => {
    const site = await seedSite();
    await createItem(site, "a");
    await buildAndPublish(site);
    expect((await liveCases(site)).map((entry) => entry.slug)).toEqual(["a"]);

    // The Theme stopped declaring the collection and the merchant deleted
    // it: its items are soft-deleted, with no tombstone written.
    expect(
      await itemDal.softDeleteCollection({
        storefrontId: site.storefrontId,
        collectionId: site.basis.collectionId,
        expectedSchemaGeneration: site.basis.expectedSchemaGeneration,
        theme: { themeId: site.themeId, expectedSourceGeneration: 1 },
      }),
    ).toBe(true);

    const { publication } = await sealBuild(site);
    expect(
      publication.items.filter((item) => item.itemType === "collection_item"),
    ).toEqual([]);
    await publish(site, (await sealBuild(site)).buildId, null);
    expect(
      await all(
        `SELECT i.id FROM storefronts s
           JOIN storefront_releases r ON r.id = s.active_release_id
           JOIN storefront_content_publication_items i ON i.publication_id = r.content_publication_id
          WHERE s.id = ?1 AND i.item_type = 'collection_item'`,
        site.storefrontId,
      ),
    ).toEqual([]);
  });

  it("seals nothing readable of a collection the build's source does not declare", async () => {
    const site = await seedSite();
    await createItem(site, "a", {
      data: { title: "A", cover: asset("asset-a") },
    });
    const { publication } = await sealBuild(site);
    // The source revision has no declaration, or declares other collections.
    for (const source of [
      null,
      'export const collections = { posts: { label: "Posts", fields: { name: { type: "text", label: "Name" } } } };',
    ]) {
      const snapshot = await storefrontThemeBuildDal.readBuildContentSnapshot({
        storefrontId: site.storefrontId,
        themeId: site.themeId,
        contentPublicationId: publication.id,
        collectionsDeclarationSource: source,
      });
      expect(Object.hasOwn(snapshot!.collections!, "cases")).toBe(false);
      expect(JSON.stringify(snapshot!.collections)).not.toContain("asset-a");
    }
  });
});

describe("W8: a build sealed before a collection changed is not published", () => {
  type Change = (site: Site, ids: { a: string; b: string }) => Promise<unknown>;
  const changes: Array<[string, Change]> = [
    ["an item is added", (site) => createItem(site, "c")],
    ["an item is deleted", (site, { b }) => unpublishItem(site, b, true)],
    ["an item is unpublished", (site, { b }) => unpublishItem(site, b)],
    [
      "a slug is renamed",
      (site, { a }) => saveItem(site, a, { slug: "a-renamed" }),
    ],
    [
      "a field value changes",
      (site, { a }) => saveItem(site, a, { data: { title: "CHANGED" } }),
    ],
  ];

  for (const [name, change] of changes) {
    it(`refuses the old build after ${name}, and publishes a new one`, async () => {
      const site = await seedSite();
      const a = await createItem(site, "a");
      const b = await createItem(site, "案例二");
      await buildAndPublish(site);
      const stale = await sealBuild(site);

      await change(site, { a, b });

      const before = await liveState(site);
      const liveBefore = await liveCases(site);
      await expect(publish(site, stale.buildId)).rejects.toThrow(
        "PUBLISH_BUILD_CONTENT_MISMATCH",
      );
      expect(await liveState(site)).toEqual(before);
      expect(await liveCases(site)).toEqual(liveBefore);

      await buildAndPublish(site);
      expect(await liveCases(site)).not.toEqual(liveBefore);
    });
  }

  it("still publishes the old build after an edit that was only saved as a draft", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    const stale = await sealBuild(site);
    await saveItem(site, a, { data: { title: "DRAFT-ONLY" }, publish: false });
    await publish(site, stale.buildId);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "T-a" } },
    ]);
  });

  it("compares both sides projected by the build's own source declaration", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    // A build of the older source, which declares no `summary`.
    const old = await sealBuild(site);
    // The admin, reading a newer workspace declaration, fills the new field.
    await saveItem(site, a, { data: { title: "T-a", summary: "S1" } });
    await publish(site, old.buildId, DECLARATION);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "T-a" } },
    ]);

    // Only the new field changes: the same old build still matches.
    await saveItem(site, a, { data: { title: "T-a", summary: "S2" } });
    await expect(publish(site, old.buildId, DECLARATION)).resolves.toBeTruthy();

    // A field the old source declares changes: the old build is stale.
    await saveItem(site, a, { data: { title: "T-b", summary: "S2" } });
    await expect(publish(site, old.buildId, DECLARATION)).rejects.toThrow(
      "PUBLISH_BUILD_CONTENT_MISMATCH",
    );

    // A build of the newer source reads the new field.
    await buildAndPublish(site, DECLARATION_WITH_SUMMARY);
    expect(await liveCases(site, DECLARATION_WITH_SUMMARY)).toEqual([
      { slug: "a", data: { title: "T-b", summary: "S2" } },
    ]);
  });
});

describe("rollback and collection items", () => {
  const rollbackTo = async (site: Site, releaseId: string) => {
    const active = (await first<{ id: string }>(
      "SELECT active_release_id AS id FROM storefronts WHERE id = ?1",
      site.storefrontId,
    ))!;
    await storefrontReleaseDal.activateRelease({
      storefrontId: site.storefrontId,
      releaseId,
      expectedActiveReleaseId: active.id,
    });
  };
  const slugs = async (site: Site) =>
    (await liveCases(site)).map((entry) => entry.slug);
  const drafts = (site: Site) =>
    all(
      `SELECT i.id, i.slug, i.status, i.draft_revision_id, i.published_revision_id
         FROM storefront_collection_items i WHERE i.storefront_id = ?1 ORDER BY i.id`,
      site.storefrontId,
    );

  it("restores an unpublished item with the release, keeps it on the next publish, and takes it down when unpublished again", async () => {
    const site = await seedSite();
    await createItem(site, "a");
    const b = await createItem(site, "b");
    const releaseA = await buildAndPublish(site);
    const liveA = await liveCases(site);

    // Publish B: b unpublished, c added.
    await unpublishItem(site, b);
    await createItem(site, "c");
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual(["a", "c"]);

    // Roll back to A: the list and the content are A's again, and the
    // workspace rows are not touched.
    const workspace = await drafts(site);
    await rollbackTo(site, releaseA.releaseId);
    expect(await liveCases(site)).toEqual(liveA);
    expect(await drafts(site)).toEqual(workspace);

    // Publishing again with no change keeps b: the unpublish was rolled
    // away with release B. c, which B first served, stays rolled away too.
    await buildAndPublish(site);
    expect(await liveCases(site)).toEqual(liveA);

    // Unpublishing b once more takes it down with the next publish.
    await unpublishItem(site, b);
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual(["a"]);
  });

  it("publishes an edit made after a rollback, and a new item with its first site publish", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    const releaseA = await buildAndPublish(site);
    await saveItem(site, a, { data: { title: "SECOND" } });
    await buildAndPublish(site);
    await rollbackTo(site, releaseA.releaseId);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "T-a" } },
    ]);

    // An edit after the rollback is a revision no release served: it wins.
    await saveItem(site, a, { data: { title: "THIRD" } });
    // A never-published item goes live with the first site publish after it.
    await createItem(site, "new");
    await buildAndPublish(site);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "THIRD" } },
      { slug: "new", data: { title: "T-new" } },
    ]);
  });

  it("rolls back to a release whose items were since deleted", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    const releaseA = await buildAndPublish(site);
    await unpublishItem(site, a, true);
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual([]);
    await rollbackTo(site, releaseA.releaseId);
    expect(await slugs(site)).toEqual(["a"]);
  });

  const restoreItem = async (site: Site, id: string) =>
    itemDal.restoreItem({
      id,
      basis: site.basis,
      expectedDraftVersion: await draftVersion(site, id),
      createdBy: "merchant",
    });
  const purgeItem = async (site: Site, id: string) =>
    itemDal.purgeItem({
      id,
      basis: site.basis,
      expectedDraftVersion: await draftVersion(site, id),
    });

  it("takes a trashed item off the site with the next publish, and serves the item that took its slug", async () => {
    const site = await seedSite();
    const old = await createItem(site, "a");
    await buildAndPublish(site);
    const stale = await sealBuild(site);

    await unpublishItem(site, old, true);
    // The slug is free at once: a new item is published under it.
    await createItem(site, "a", { data: { title: "NEW" } });
    // The live site is untouched until the site is published, and a build
    // sealed before the change is not what gets published (W8).
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "T-a" } },
    ]);
    await expect(publish(site, stale.buildId)).rejects.toThrow(
      "PUBLISH_BUILD_CONTENT_MISMATCH",
    );

    const { publication } = await sealBuild(site);
    expect(
      publication.items
        .filter((item) => item.itemType === "collection_item")
        .map((item) => ({
          old: item.contentId === old,
          removed: item.metadata?.removed === true,
        }))
        .sort((left, right) => Number(left.old) - Number(right.old)),
    ).toEqual([
      { old: false, removed: false },
      { old: true, removed: true },
    ]);
    await buildAndPublish(site);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "NEW" } },
    ]);
  });

  it("does not put a restored item back on the site until it is published again", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    await buildAndPublish(site);
    await unpublishItem(site, a, true);
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual([]);

    await restoreItem(site, a);
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual([]);

    await saveItem(site, a, { publish: true });
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual(["a"]);
  });

  it("drops a purged item from the next publish, and still rolls back to a release that sealed it", async () => {
    const site = await seedSite();
    const a = await createItem(site, "a");
    await createItem(site, "b");
    const releaseA = await buildAndPublish(site);
    const liveA = await liveCases(site);
    const stale = await sealBuild(site);

    // Deleted and purged before any site publish shipped the delete.
    await unpublishItem(site, a, true);
    await purgeItem(site, a);
    expect(await liveCases(site)).toEqual(liveA);
    await expect(publish(site, stale.buildId)).rejects.toThrow(
      "PUBLISH_BUILD_CONTENT_MISMATCH",
    );
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual(["b"]);

    // The older release still validates and reads what it sealed: the
    // purged item's revision is stored, though the admin no longer has it.
    await rollbackTo(site, releaseA.releaseId);
    expect(await liveCases(site)).toEqual(liveA);
    expect(await itemDal.findItem(a, site.storefrontId)).toBeNull();

    // A rollback restores the site only. The next publish is made from the
    // admin's data, which no longer has the item.
    await buildAndPublish(site);
    expect(await slugs(site)).toEqual(["b"]);
  });

  describe("what the next site publish would change of the collections", () => {
    const state = (site: Site) =>
      publicationDal.readCollectionPublishState({
        storefrontId: site.storefrontId,
        themeId: site.themeId,
      });

    it("is nothing once published, nothing for a draft, and something for every change a visitor would get", async () => {
      const site = await seedSite();
      const a = await createItem(site, "a");
      const b = await createItem(site, "b");
      // Never published: the published items are all waiting.
      expect((await state(site)).pending).toBe(true);
      await buildAndPublish(site);
      // The publish side of the reading; the drafts have their own
      // fingerprint, which a draft save does move (below).
      const publishSide = async () => {
        const { pending, fingerprint } = await state(site);
        return { pending, fingerprint };
      };
      const settled = await publishSide();
      expect(settled.pending).toBe(false);

      // A draft, of a live item or of a new one, changes nothing live.
      await saveItem(site, a, { data: { title: "DRAFT" }, publish: false });
      const draftOnly = await createItem(site, "draft", { publish: false });
      expect(await publishSide()).toEqual(settled);
      // Nor does deleting an item the site never had.
      await unpublishItem(site, draftOnly, true);
      expect(await publishSide()).toEqual(settled);

      // A published edit.
      await saveItem(site, a, { data: { title: "EDITED" } });
      const edited = await publishSide();
      expect(edited.pending).toBe(true);
      expect(edited.fingerprint).not.toBe(settled.fingerprint);
      await buildAndPublish(site);
      expect(await publishSide()).toEqual({ ...edited, pending: false });

      // A new published item.
      const c = await createItem(site, "c");
      expect((await state(site)).pending).toBe(true);
      await buildAndPublish(site);
      expect((await state(site)).pending).toBe(false);

      // Unpublished, then put in the trash, then purged.
      await unpublishItem(site, b);
      expect((await state(site)).pending).toBe(true);
      await buildAndPublish(site);
      expect((await state(site)).pending).toBe(false);
      await unpublishItem(site, c, true);
      expect((await state(site)).pending).toBe(true);
      await purgeItem(site, c);
      expect((await state(site)).pending).toBe(true);
      await buildAndPublish(site);
      expect((await state(site)).pending).toBe(false);
      expect(await slugs(site)).toEqual(["a"]);
    });

    it("names the drafts too: every admin write moves the draft fingerprint, a site publish does not", async () => {
      const site = await seedSite();
      const a = await createItem(site, "a");
      let last: string | null = null;
      // Whether the reading differs from the one before it.
      const moved = async () => {
        const { draftFingerprint } = await state(site);
        // What a preview's start reads by itself is the same reading.
        expect(
          await publicationDal.readCollectionDraftFingerprint(
            site.storefrontId,
          ),
        ).toBe(draftFingerprint);
        const differs = draftFingerprint !== last;
        last = draftFingerprint;
        return differs;
      };
      expect(await moved()).toBe(true);
      expect(await moved()).toBe(false);
      await buildAndPublish(site);
      expect(await moved()).toBe(false);

      // A draft save, which the publish reading above does not count.
      await saveItem(site, a, { data: { title: "DRAFT" }, publish: false });
      expect(await moved()).toBe(true);
      await createItem(site, "b", { publish: false });
      expect(await moved()).toBe(true);
      await unpublishItem(site, a);
      expect(await moved()).toBe(true);
      await unpublishItem(site, a, true);
      expect(await moved()).toBe(true);
      await restoreItem(site, a);
      expect(await moved()).toBe(true);
      await unpublishItem(site, a, true);
      await moved();
      await purgeItem(site, a);
      expect(await moved()).toBe(true);
    });

    it("follows the live release after a rollback, as the publish itself does", async () => {
      const site = await seedSite();
      const a = await createItem(site, "a");
      const releaseA = await buildAndPublish(site);
      await saveItem(site, a, { data: { title: "SECOND" } });
      await buildAndPublish(site);
      await rollbackTo(site, releaseA.releaseId);
      // The rolled-away edit stays off: a publish now would change nothing.
      expect((await state(site)).pending).toBe(false);
      await saveItem(site, a, { data: { title: "THIRD" } });
      expect((await state(site)).pending).toBe(true);
    });

    it("counts the items of a deleted collection the site still serves", async () => {
      const site = await seedSite();
      await createItem(site, "a");
      await buildAndPublish(site);
      await run(
        "UPDATE storefront_collections SET deleted_at = ?2 WHERE storefront_id = ?1",
        site.storefrontId,
        NOW,
      );
      expect((await state(site)).pending).toBe(true);
    });
  });

  it("refuses a publish that would serve two items under one slug, which a rollback can bring about, and publishes once one is renamed", async () => {
    const site = await seedSite();
    const old = await createItem(site, "a");
    const releaseA = await buildAndPublish(site);
    // Deleted, the delete published, then rolled back: the site serves the
    // deleted item again, while the admin has it in the trash and its slug
    // free.
    await unpublishItem(site, old, true);
    await buildAndPublish(site);
    await rollbackTo(site, releaseA.releaseId);
    const taken = await createItem(site, "a", { data: { title: "NEW" } });
    const liveA = await liveCases(site);

    // The build's seal refuses it (Build Preview and publish builds alike)…
    const sealed = await sealBuild(site);
    const live = await liveState(site);
    await expect(
      sealedSnapshotOf(site, sealed.buildId, { sealSourceGeneration: 1 }),
    ).rejects.toThrow("COLLECTION_PUBLISH_SLUG_DUPLICATE");
    // …and so does the publish, with nothing written.
    await expect(publish(site, sealed.buildId)).rejects.toThrow(
      /COLLECTION_PUBLISH_SLUG_DUPLICATE: Collection "cases".*"a"/,
    );
    expect(await liveState(site)).toEqual(live);
    expect(await liveCases(site)).toEqual(liveA);

    // Renaming one of the two is the author's way out.
    await saveItem(site, taken, { slug: "a-new" });
    await buildAndPublish(site);
    expect(await liveCases(site)).toEqual([
      { slug: "a", data: { title: "T-a" } },
      { slug: "a-new", data: { title: "NEW" } },
    ]);
  });

  it("does not count trashed or purged items toward the published limit", async () => {
    const site = await seedSite();
    const ids: string[] = [];
    for (let index = 0; index <= COLLECTION_PUBLISHED_ITEM_LIMIT; index += 1) {
      ids.push(await createItem(site, `item-${index}`));
    }
    const overLimit = await sealBuild(site);
    await expect(publish(site, overLimit.buildId)).rejects.toThrow(
      "COLLECTION_PUBLISHED_LIMIT_EXCEEDED",
    );
    await unpublishItem(site, ids[0]!, true);
    await buildAndPublish(site);
    expect(await slugs(site)).toHaveLength(COLLECTION_PUBLISHED_ITEM_LIMIT);
    await purgeItem(site, ids[0]!);
    await buildAndPublish(site);
    expect(await slugs(site)).toHaveLength(COLLECTION_PUBLISHED_ITEM_LIMIT);
  }, 120_000);

  it("refuses to read one file of a revision whose manifest is corrupt, as materialising it does", async () => {
    const site = await seedSite();
    const bytes = new TextEncoder().encode(DECLARATION);
    const entry = {
      path: COLLECTIONS_DECLARATION_PATH,
      digest: "a".repeat(64),
      sizeBytes: bytes.byteLength,
      mimeType: "text/typescript",
      isEntry: false,
    };
    await run(
      "UPDATE storefront_theme_revisions SET snapshot = '[]', source_manifest = ?2 WHERE id = ?1",
      site.sourceRevisionId,
      // The same path twice: which blob is the file is not decidable.
      JSON.stringify({
        version: 1,
        algorithm: "sha256",
        files: [entry, entry],
      }),
    );
    const revisions = createD1ThemeRevisionStore({
      blobStore: {
        putImmutable: async () => {},
        getImmutable: async () => bytes,
      } as ThemeSourceBlobStore,
    });
    const scope = [
      site.storefrontId,
      site.themeId,
      site.sourceRevisionId,
    ] as const;
    await expect(revisions.materializeRevision(...scope)).rejects.toThrow(
      "CORRUPT_THEME_SOURCE_MANIFEST",
    );
    await expect(
      revisions.readRevisionTextFile(...scope, COLLECTIONS_DECLARATION_PATH),
    ).rejects.toThrow("CORRUPT_THEME_SOURCE_MANIFEST");
  });

  it("answers a release's collection reads from that release alone, by its own source's declaration", async () => {
    const site = await seedSite();
    // The revision as a publish makes it: its files are blobs its manifest
    // names, and its D1 row holds none (`snapshot` is `[]`).
    const blobs = new Map<string, Uint8Array>();
    const blobStore: ThemeSourceBlobStore = {
      async putImmutable(blob) {
        blobs.set(
          blob.digest,
          typeof blob.content === "string"
            ? new TextEncoder().encode(blob.content)
            : blob.content,
        );
      },
      getImmutable: async (digest) => blobs.get(digest) ?? null,
    };
    const manifest = await persistThemeSourceRevisionBlobs(
      [
        {
          path: COLLECTIONS_DECLARATION_PATH,
          content: DECLARATION,
          mimeType: "text/typescript",
          isEntry: false,
        } as never,
        {
          path: "src/pages/index.astro",
          content: "<h1>Home</h1>",
          mimeType: "text/plain",
          isEntry: true,
        } as never,
      ],
      blobStore,
    );
    await run(
      "UPDATE storefront_theme_revisions SET snapshot = '[]', source_manifest = ?2 WHERE id = ?1",
      site.sourceRevisionId,
      JSON.stringify(manifest),
    );
    const revisions = createD1ThemeRevisionStore({ blobStore });
    expect(
      (
        await revisions.getRevision(
          site.storefrontId,
          site.themeId,
          site.sourceRevisionId,
        )
      )?.snapshot,
    ).toEqual([]);
    expect(
      await revisions.readRevisionTextFile(
        site.storefrontId,
        site.themeId,
        site.sourceRevisionId,
        COLLECTIONS_DECLARATION_PATH,
      ),
    ).toBe(DECLARATION);
    expect(
      await revisions.readRevisionTextFile(
        site.storefrontId,
        site.themeId,
        site.sourceRevisionId,
        "src/morph/absent.ts",
      ),
    ).toBeNull();
    const withRevisions = (storefrontId: string) => ({
      readDeclarationSource: (source: {
        themeId: string;
        sourceRevisionId: string;
      }) =>
        revisions.readRevisionTextFile(
          storefrontId,
          source.themeId,
          source.sourceRevisionId,
          COLLECTIONS_DECLARATION_PATH,
        ),
    });
    const read = (release: { releaseId: string; publicationId: string }) =>
      storefrontThemeBuildDal.readReleaseCollections({
        storefrontId: site.storefrontId,
        releaseId: release.releaseId,
        publicationId: release.publicationId,
        ...withRevisions(site.storefrontId),
      });
    const a = await createItem(site, "a");
    await createItem(site, "draft-only", { publish: false });
    const releaseA = await buildAndPublish(site);
    expect(await read(releaseA)).toEqual({
      cases: [{ slug: "a", data: { title: "T-a" } }],
    });

    // A later draft, and a later release, change nothing of release A.
    await saveItem(site, a, { data: { title: "SECOND" } });
    await createItem(site, "b");
    const releaseB = await buildAndPublish(site);
    expect(await read(releaseB)).toEqual({
      cases: [
        { slug: "a", data: { title: "SECOND" } },
        { slug: "b", data: { title: "T-b" } },
      ],
    });
    expect(await read(releaseA)).toEqual({
      cases: [{ slug: "a", data: { title: "T-a" } }],
    });

    // A publish opens its pages before the release is written: the signed
    // context names the source. A written release is read as written.
    const unreleased = (releaseId: string, publicationId: string) =>
      storefrontThemeBuildDal.readReleaseCollections({
        storefrontId: site.storefrontId,
        releaseId,
        publicationId,
        unreleasedSource: {
          themeId: site.themeId,
          sourceRevisionId: site.sourceRevisionId,
        },
        ...withRevisions(site.storefrontId),
      });
    expect(await unreleased(randomUUID(), releaseB.publicationId)).toEqual(
      await read(releaseB),
    );
    expect(await unreleased(randomUUID(), randomUUID())).toBeNull();
    expect(
      await unreleased(releaseA.releaseId, releaseB.publicationId),
    ).toBeNull();

    // A Build Preview reads a publication by a build's own source revision.
    const buildCollections = (storefrontId: string, publicationId: string) =>
      storefrontThemeBuildDal.readBuildCollections({
        storefrontId,
        themeId: site.themeId,
        buildId: releaseA.buildId,
        publicationId,
        ...withRevisions(storefrontId),
      });
    expect(
      await buildCollections(site.storefrontId, releaseA.publicationId),
    ).toEqual({ cases: [{ slug: "a", data: { title: "T-a" } }] });
    expect(
      await buildCollections(site.storefrontId, releaseB.publicationId),
    ).toEqual(await read(releaseB));
    expect(
      await buildCollections(randomUUID(), releaseA.publicationId),
    ).toBeNull();

    // Not this release's publication, not this storefront's release.
    expect(
      await read({ ...releaseA, publicationId: releaseB.publicationId }),
    ).toBeNull();
    const other = await seedSite();
    expect(
      await storefrontThemeBuildDal.readReleaseCollections({
        storefrontId: other.storefrontId,
        releaseId: releaseA.releaseId,
        publicationId: releaseA.publicationId,
        ...withRevisions(other.storefrontId),
      }),
    ).toBeNull();
  });
});
