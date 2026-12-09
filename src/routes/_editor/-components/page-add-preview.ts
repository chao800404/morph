import { previewStructureMatchesRoute } from "@/lib/storefront/editor/preview-structure-route";

/**
 * An added page whose preview has not shown it yet.
 *
 * The page is committed when this begins: the create call answered. What is
 * still owed is the preview showing it, and only the frame can say that. The
 * route tree being applied (`fixedPageApplied`) is not it: that arrives
 * before the editor even asks the frame to open the page. An iframe `load`, a
 * generic ready or a timer are not it either.
 *
 * It is shown when the frame on screen, in its current ready round, has both
 * answered a route request sent for this attempt with the page, and reported
 * its structure naming the page while that request was the latest one. Both
 * name only a route the frame's router matched, so a document whose route
 * tree lacks the page cannot give either.
 */
export type PageAddPreview = Readonly<{
  /** Counts attempts: a retry is a new one. */
  id: number;
  routePath: string;
  sourceGeneration: number | null;
  status: "preparing" | "failed";
  /**
   * The last route request id sent before this attempt began. A request at
   * or below it was sent for an earlier tree, frame or attempt, and its
   * answer proves nothing here.
   */
  requestFloor: number;
  /** When this attempt began, for its time bound. */
  startedAt: number;
  routeAnswered: PageAddPreviewProof | null;
  structureReported: PageAddPreviewProof | null;
}>;

/** One frame, ready round and route request a proof was given for. */
export type PageAddPreviewProof = Readonly<{
  key: string;
  round: number;
  requestId: number;
}>;

/** The editor's latest route request, as the shell records it. */
export type PageAddPreviewRouteRequest = Readonly<{
  key: string;
  round: number;
  id: number;
  routePath: string;
}>;

/** The frame and ready round on screen now. */
export type PageAddPreviewFrame = Readonly<{
  key: string | null;
  round: number;
}>;

function namesPage(reported: string | null | undefined, routePath: string) {
  return (
    typeof reported === "string" &&
    previewStructureMatchesRoute(reported, routePath)
  );
}

/**
 * The latest route request, when it counts for `preview`: sent for its page,
 * after it began, to the frame and ready round on screen.
 */
function countedRequest(
  preview: PageAddPreview,
  request: PageAddPreviewRouteRequest | null,
  frame: PageAddPreviewFrame,
): PageAddPreviewRouteRequest | null {
  if (
    request === null ||
    frame.key === null ||
    request.key !== frame.key ||
    request.round !== frame.round ||
    request.id <= preview.requestFloor ||
    !namesPage(request.routePath, preview.routePath)
  ) {
    return null;
  }
  return request;
}

/** Takes the frame's answer to a route request. */
export function withPageAddRouteAnswer(
  preview: PageAddPreview,
  request: PageAddPreviewRouteRequest | null,
  frame: PageAddPreviewFrame,
  answer: Readonly<{
    routeRequestId: number;
    routePath: string | null | undefined;
    superseded: boolean;
  }>,
): PageAddPreview {
  const counted = countedRequest(preview, request, frame);
  if (
    counted === null ||
    answer.superseded ||
    answer.routeRequestId !== counted.id ||
    !namesPage(answer.routePath, preview.routePath)
  ) {
    return preview;
  }
  return {
    ...preview,
    routeAnswered: { key: counted.key, round: counted.round, requestId: counted.id },
  };
}

/** Takes the frame's structure report. */
export function withPageAddStructureReport(
  preview: PageAddPreview,
  request: PageAddPreviewRouteRequest | null,
  frame: PageAddPreviewFrame,
  reportedRoutePath: string | null | undefined,
): PageAddPreview {
  const counted = countedRequest(preview, request, frame);
  if (counted === null || !namesPage(reportedRoutePath, preview.routePath)) {
    return preview;
  }
  return {
    ...preview,
    structureReported: {
      key: counted.key,
      round: counted.round,
      requestId: counted.id,
    },
  };
}

/** Whether the frame on screen has shown the page, by both proofs. */
export function pageAddPreviewShown(
  preview: PageAddPreview,
  frame: PageAddPreviewFrame,
): boolean {
  const answered = preview.routeAnswered;
  const reported = preview.structureReported;
  return (
    answered !== null &&
    reported !== null &&
    answered.key === frame.key &&
    answered.round === frame.round &&
    reported.key === answered.key &&
    reported.round === answered.round &&
    reported.requestId === answered.requestId
  );
}
