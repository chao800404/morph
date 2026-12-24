import { reservePreviewTunnelSlots } from "./preview-tunnel";
import { Sandbox } from "@cloudflare/sandbox";
import { answerBuildPreviewContainer } from "./build-preview-container-egress";

/**
 * The Durable Object class Build Preview containers ran under before
 * `BuildPreviewContainer`; the way back (build-session.ts).
 *
 * Its own class, as `PreviewSandbox` is the Live Preview's: same image, a
 * policy of its own. No internet from the first moment
 * (`enableInternet = false`), HTTPS intercepted so a request reaches the
 * policy rather than failing its handshake, and every request handed to
 * `answerBuildPreviewContainer`, which answers only this container's own content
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

// Assigned, not declared as `static outbound = …`: see preview-sandbox.ts.
BuildPreviewSandbox.outbound = (request, env, ctx) => {
  const bindings = env as unknown as Record<string, unknown>;
  return answerBuildPreviewContainer(
    request,
    bindings,
    ctx.containerId,
    bindings.BuildPreviewSandbox as never,
  );
};
