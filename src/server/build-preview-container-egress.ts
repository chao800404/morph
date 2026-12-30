import { storefrontBuildPreviewCapabilityDal } from "@/lib/storefront/dal/storefront-build-preview-capability.dal";
import type { ExternalHostAnswer } from "@/lib/storefront/external-hosts/external-host-policy";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { answerBuildPreviewEgress } from "@/lib/storefront/service/build-preview/build-preview-egress";
import { buildPreviewSandboxName } from "@/lib/storefront/service/build-preview/cloudflare-sandbox-build-preview-server";
import { buildPreviewCollectionPorts } from "./build-preview-collections";

type Namespace = { idFromName(name: string): { toString(): string } };

/**
 * Every request a Build Preview's container makes, whichever class runs it:
 * `answerBuildPreviewEgress` answers only this container's own content and
 * its own build's static files, the hosts an admin allowed for its site
 * where the class says whose it is, and refuses everything else.
 */
export function answerBuildPreviewContainer(
  request: Request,
  bindings: Record<string, unknown>,
  containerId: string,
  namespace: Namespace,
  /** Absent for `BuildPreviewSandbox`, where every other host is refused. */
  external?: (request: Request) => Promise<ExternalHostAnswer>,
): Promise<Response> {
  return answerBuildPreviewEgress(request, containerId, {
    env: bindings,
    external,
    capabilityDal: storefrontBuildPreviewCapabilityDal,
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
    // Loaded when a container asks: its class is part of the Worker's entry,
    // and what reads a build is not for every request to load. The preview
    // host's own module, so the build's chunks stay as they are.
    openFile: async (buildId, path) =>
      (await import("./build-preview-request")).openBuildPreviewFile(
        bindings,
        buildId,
        path,
      ),
    containerIdFor: (capabilityId) =>
      namespace.idFromName(buildPreviewSandboxName(capabilityId)).toString(),
  });
}
