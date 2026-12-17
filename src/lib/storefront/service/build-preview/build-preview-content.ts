import {
  resolveStorefrontContent,
  type ContentRuntimePorts,
} from "../storefront-content-runtime";
import {
  STOREFRONT_CONTENT_INVALID_READ,
  storefrontContentScopedBody,
  storefrontContentScopedRead,
} from "../storefront-content-read";
import {
  STOREFRONT_COLLECTION_INVALID_READ,
  answerCollectionRead,
  storefrontCollectionRead,
  type StorefrontCollectionsContent,
} from "../../collections/collection-read";
import type { VerifiedBuildPreviewCapability } from "./build-preview-capability";

/** Where a Build Preview's collection reads are answered from. */
export type BuildPreviewCollectionPorts = Readonly<{
  /**
   * The entries of the publication the preview shows, projected by the
   * build's own source revision; null when there are none to read.
   */
  getBuildCollections(input: {
    storefrontId: string;
    themeId: string;
    buildId: string;
    publicationId: string | null;
  }): Promise<StorefrontCollectionsContent | null>;
}>;

/**
 * `/_morph/content` for a Build Preview.
 *
 * Answers from the content snapshot the build was made with, and from nothing
 * else: not the drafts, not the live release. What the preview shows is then
 * what publishing this build would show, which is the point of previewing the
 * build rather than the source. Same shape and the same resolver as the
 * production endpoint (`StorefrontProductionService.serveContent`), scoped
 * reads included (`storefront-content-read.ts`); only the publication it
 * reads and the caching differ — a preview's answer is private to the user
 * holding the capability, and is never stored.
 *
 * A collection read (`collection-read.ts`) is answered from the same
 * publication, projected by the build's own source revision, as the build
 * itself read it and as Core answers a release's. It is never answered as a
 * page read: one this preview cannot answer is refused.
 */
export async function serveBuildPreviewContent(input: {
  request: Request;
  capability: VerifiedBuildPreviewCapability;
  ports: ContentRuntimePorts;
  collectionPorts?: BuildPreviewCollectionPorts;
}): Promise<Response> {
  const { request, capability, ports } = input;
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method not allowed." }), {
      status: 405,
      headers: { ...headers, Allow: "GET, HEAD" },
    });
  }
  const params = new URL(request.url).searchParams;
  const collectionRead = storefrontCollectionRead(params);
  if (collectionRead === "invalid") {
    return new Response(
      JSON.stringify({ error: STOREFRONT_COLLECTION_INVALID_READ }),
      { status: 400, headers },
    );
  }
  if (collectionRead) {
    const collections =
      (await input.collectionPorts?.getBuildCollections({
        storefrontId: capability.storefrontId,
        themeId: capability.themeId,
        buildId: capability.buildId,
        publicationId: capability.contentPublicationId,
      })) ?? undefined;
    const answer = answerCollectionRead({ collections }, collectionRead);
    const refused = "refused" in answer;
    return new Response(
      request.method === "HEAD"
        ? null
        : JSON.stringify(refused ? { refused: answer.refused } : answer.body),
      { status: refused ? 404 : 200, headers },
    );
  }
  const scoped = storefrontContentScopedRead(params);
  if (scoped === "invalid") {
    return new Response(
      JSON.stringify({ error: STOREFRONT_CONTENT_INVALID_READ }),
      { status: 400, headers },
    );
  }
  const requestedPath = scoped ? scoped.path : (params.get("path") ?? "/");
  if (requestedPath.length > 500 || !requestedPath.startsWith("/")) {
    return new Response(JSON.stringify({ error: "Invalid content path." }), {
      status: 400,
      headers,
    });
  }
  const content = await resolveStorefrontContent({
    publicationId: capability.contentPublicationId,
    pathname: requestedPath,
    ports,
    ...(scoped ? { scope: scoped.scope } : {}),
  });
  return new Response(
    request.method === "HEAD"
      ? null
      : JSON.stringify(
          scoped ? storefrontContentScopedBody(scoped, content) : content,
        ),
    { status: 200, headers },
  );
}
