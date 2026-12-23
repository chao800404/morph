import {
  acceptLivePreviewAccessBegin,
  isLivePreviewAccessFailure,
  isLivePreviewAccessReady,
  livePreviewAccessBeginUrl,
  livePreviewAccessCodeMessage,
  startLivePreviewAccessFlow,
  type LivePreviewAccessFlow,
} from "./live-preview-access";
import { previewSessionHash } from "./preview-channel-bootstrap";

/**
 * Signs the preview's frame in while the preview is still starting.
 *
 * The authorization flow (live-preview-access.ts) needs the preview's
 * address, which is known before anything runs there, and none of its steps
 * is answered by the preview itself. So it is run beside the start, in a
 * frame of its own that is never seen: the same begin page, binder, code and
 * checks, with `hold`, which stops it from opening the preview at the end.
 * The grant belongs to the browser, so the frame the author sees may then
 * open the preview directly.
 *
 * Whatever goes wrong here goes wrong quietly: nothing is handed over, and
 * the visible frame signs in by itself, as it does without this.
 */
export const EARLY_PREVIEW_SIGN_IN_MAX_AGE_MS = 5 * 60_000;

export type EarlyPreviewSignIn = Readonly<{
  /**
   * The flow the browser was signed in by, for a preview on that origin and
   * for that session; null when there is none. Handed over once.
   */
  take(preview: {
    origin: string;
    previewSession: string;
  }): LivePreviewAccessFlow | null;
  /** Ends what is unfinished. A sign-in that is complete can still be taken. */
  stop(): void;
}>;

export function startEarlyPreviewSignIn(args: {
  previewOrigin: string;
  editorOrigin: string;
  previewSession: string;
  sandbox: string;
  /** Asks Morph for the flow's code; null when it gives none. */
  issue(input: {
    flowId: string;
    binderHash: string;
    previewSessionHash: string;
  }): Promise<string | null>;
  now?: () => number;
}): EarlyPreviewSignIn {
  const now = args.now ?? Date.now;
  const flow = startLivePreviewAccessFlow(now());
  let issued = false;
  let stopped = false;
  let signedInAt: number | null = null;

  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", args.sandbox);
  frame.referrerPolicy = "same-origin";
  frame.src = livePreviewAccessBeginUrl({
    framedUrl: `${args.previewOrigin}/`,
    flowId: flow.flowId,
    editorOrigin: args.editorOrigin,
    hold: true,
  });

  const stop = () => {
    stopped = true;
    flow.ended = true;
    window.removeEventListener("message", onMessage);
    frame.remove();
  };

  function onMessage(event: MessageEvent) {
    const expected = {
      origin: args.previewOrigin,
      window: frame.contentWindow,
    };
    if (isLivePreviewAccessFailure(flow, event, expected)) {
      stop();
      return;
    }
    if (issued && isLivePreviewAccessReady(flow, event, expected)) {
      signedInAt = now();
      stop();
      return;
    }
    const binderHash = acceptLivePreviewAccessBegin(
      flow,
      event,
      expected,
      now(),
    );
    if (!binderHash) return;
    void previewSessionHash(args.previewSession)
      .then((sessionHash) =>
        args.issue({
          flowId: flow.flowId,
          binderHash,
          previewSessionHash: sessionHash,
        }),
      )
      .then(
        (code) => {
          if (stopped) return;
          if (code === null) {
            stop();
            return;
          }
          issued = true;
          frame.contentWindow?.postMessage(
            livePreviewAccessCodeMessage(flow, code),
            args.previewOrigin,
          );
        },
        () => stop(),
      );
  }

  window.addEventListener("message", onMessage);
  document.body.appendChild(frame);

  return {
    take(preview) {
      if (
        signedInAt === null ||
        now() - signedInAt >= EARLY_PREVIEW_SIGN_IN_MAX_AGE_MS ||
        preview.origin !== args.previewOrigin ||
        preview.previewSession !== args.previewSession
      ) {
        return null;
      }
      signedInAt = null;
      return flow;
    },
    stop,
  };
}
