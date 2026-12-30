import { env } from "cloudflare:workers";
import { storefrontBuildPreviewCapabilityDal } from "@/lib/storefront/dal/storefront-build-preview-capability.dal";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { buildPreviewCollectionPorts } from "./build-preview-collections";
import { storefrontThemeBuildDal } from "@/lib/storefront/dal/storefront-theme-build.dal";
import { handleBuildPreviewRequest } from "@/lib/storefront/service/build-preview/build-preview-request";
import { siteSecretEnvironment } from "@/lib/storefront/secrets/storefront-secrets.server";
import { openBuildPreviewStaticFile } from "@/lib/storefront/service/build-preview/build-preview-static";
import { morphFrameSources } from "@/lib/storefront/service/preview-access/preview-access-app-origin";
import { framableByMorph } from "@/lib/storefront/service/preview-framing";
import { createBuildPreviewServer } from "@/lib/storefront/service/build-preview/build-preview-server.factory";

/**
 * The Build Preview host's composition root: the handler with this Worker's
 * bindings and data access. Null when the request is not for one.
 */
export async function serveBuildPreviewRequest(
  request: Request,
): Promise<Response | null> {
  const bindings = env as unknown as Record<string, unknown>;
  const response = await handleBuildPreviewRequest(request, {
    env: bindings,
    capabilityDal: storefrontBuildPreviewCapabilityDal,
    readBuild: (buildId) => storefrontThemeBuildDal.getBuildById(buildId),
    r2Bucket: bindings.R2_BUCKET as never,
    contentPorts: {
      getPublishedDocument: (args) =>
        storefrontContentPublicationDal.getPublishedTemplateDocument(
          args,
        ) as never,
      getPublishedPageDocument: (args) =>
        storefrontContentPublicationDal.getPublishedPageDocument(args) as never,
      getPublishedRouteDocument: (args) =>
        storefrontContentPublicationDal.getPublishedRouteDocument(
          args,
        ) as never,
    },
    collectionPorts: buildPreviewCollectionPorts,
    server: () => createBuildPreviewServer(bindings),
    siteSecrets: (storefrontId) =>
      siteSecretEnvironment(storefrontId, { values: true }),
  });
  // The editor shows this host in a frame, whatever the site says of others.
  return (
    response &&
    framableByMorph(response, morphFrameSources(bindings, import.meta.env.DEV))
  );
}

/** One static file of a build, for that build's own container to serve. */
export function openBuildPreviewFile(
  bindings: Record<string, unknown>,
  buildId: string,
  path: string,
) {
  return openBuildPreviewStaticFile({
    buildId,
    path,
    readBuild: (id) => storefrontThemeBuildDal.getBuildById(id),
    r2Bucket: bindings.R2_BUCKET as never,
  });
}
