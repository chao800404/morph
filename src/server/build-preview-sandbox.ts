import { reservePreviewTunnelSlots } from "./preview-tunnel";
import { Sandbox } from "@cloudflare/sandbox";
import { storefrontBuildPreviewCapabilityDal } from "@/lib/storefront/dal/storefront-build-preview-capability.dal";
import { storefrontContentPublicationDal } from "@/lib/storefront/dal/storefront-content-publication.dal";
import { buildPreviewCollectionPorts } from "./build-preview-collections";
import { answerBuildPreviewEgress } from "@/lib/storefront/service/build-preview/build-preview-egress";
import { buildPreviewSandboxName } from "@/lib/storefront/service/build-preview/cloudflare-sandbox-build-preview-server";

/**
 * The Durable Object class Build Preview containers run under.
 *
 * Its own class, as `PreviewSandbox` is the Live Preview's: same image, a
 * policy of its own. No internet from the first moment
 * (`enableInternet = false`), HTTPS intercepted so a request reaches the
 * policy rather than failing its handshake, and every request handed to
 * `answerBuildPreviewEgress`, which answers only this container's own content
 * and its own build's static files, and refuses everything else.
 */
export class BuildPreviewSandbox extends Sandbox {
  constructor(...args: ConstructorParameters<typeof Sandbox>) {
    // Reattaching to a running container does not call onStart.
    if (args[0]?.container?.running)
      reservePreviewTunnelSlots(args[0].container);
    super(...args);
  }

  override async onStart() {
    // Starting a container invalidates any previous port handles.
    reservePreviewTunnelSlots(this.ctx.container);
    await super.onStart();
  }

  enableInternet = false;
  interceptHttps = true;
}

type Namespace = { idFromName(name: string): { toString(): string } };

// Assigned, not declared as `static outbound = …`: see preview-sandbox.ts.
BuildPreviewSandbox.outbound = (request, env, ctx) => {
  const bindings = env as unknown as Record<string, unknown>;
  const namespace = bindings.BuildPreviewSandbox as Namespace;
  return answerBuildPreviewEgress(request, ctx.containerId, {
    env: bindings,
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
    // Loaded when a container asks: this class is part of the Worker's entry,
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
};
