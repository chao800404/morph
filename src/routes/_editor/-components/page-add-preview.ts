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
 *
 * A document whose tree is older than the page can still have a route at the
 * page's URL: a page deleted and added again, in a frame that was kept. So
 * the proofs are taken only once the attempt is armed (`armed`): the frame is
 * known to have a tree at least as new as the page
 * (`withPageAddPreviewArmed`). That is known of one document: another
 * frame, or another document of the same frame, has to give its own
 * evidence.
 */
export type PageAddPreview = Readonly<{
  /** Counts attempts: a retry is a new one. */
  id: number;
  /**
   * The add this is owed for, the same through its retries and a reload:
   * the receipt the add was sent with.
   */
  opId: string;
  routePath: string;
  sourceGeneration: number | null;
  status: "preparing" | "failed";
  /**
   * The frame document (frame key and ready round) known to have a route
   * tree at least as new as the page; null while none is. A route answer or
   * structure report is taken only from that document.
   */
  armed: PageAddPreviewArmedFor | null;
  /**
   * The last route request id sent before this attempt began, or before it
   * was armed if that was later. A request at or below it was sent for an
   * earlier tree, frame or attempt, and its answer proves nothing here.
   */
  requestFloor: number;
  /** When this attempt began, for its time bound. */
  startedAt: number;
  routeAnswered: PageAddPreviewProof | null;
  structureReported: PageAddPreviewProof | null;
}>;

/** The frame and ready round an attempt was armed in. */
export type PageAddPreviewArmedFor = Readonly<{ key: string; round: number }>;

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

/**
 * What says the frame has a route tree at a known source generation.
 *
 * `tree-applied`: the frame on screen acknowledged applying the route tree
 * written at `sourceGeneration` (the latch-guarded `theme-files-applied`
 * with `fixedPageApplied`, accepted for the write it was sent for).
 *
 * `start`: the document on screen began loading after the editor launched
 * one in its frame (`pageAddLaunchCredits`) from a preview start that served
 * `sourceGeneration` (null when the start stated none), answered at
 * `answeredAt`.
 */
export type PageAddPreviewArming =
  | Readonly<{ kind: "tree-applied"; sourceGeneration: number }>
  | Readonly<{
      kind: "start";
      sourceGeneration: number | null;
      answeredAt: number;
    }>;

function armingCounts(
  preview: PageAddPreview,
  signal: PageAddPreviewArming,
): boolean {
  if (preview.sourceGeneration === null) {
    // A page added at no stated generation has none to compare: only a
    // start answered after the attempt began read the source after the add.
    return signal.kind === "start" && signal.answeredAt > preview.startedAt;
  }
  return (
    typeof signal.sourceGeneration === "number" &&
    Number.isInteger(signal.sourceGeneration) &&
    signal.sourceGeneration >= preview.sourceGeneration
  );
}

/**
 * How far below the editor's launch time a document's reported start may
 * fall and still be taken as after it. The launch is stamped with
 * `Date.now()` before the navigation begins, so a document it caused starts
 * later on the same machine's clock; the only way its reported start reads
 * earlier is rounding: `Date.now()` is whole milliseconds and browsers
 * coarsen `performance.timeOrigin` to at most a millisecond by default. One
 * millisecond for each side.
 */
export const PAGE_ADD_LAUNCH_CLOCK_SLACK_MS = 2;

/**
 * Whether the document a ready announced is credited with the start the
 * editor launched from: it is in the frame the editor launched in, and says
 * it began loading at or after the launch. A document that was already
 * loading then, or says nothing of when it began, is not.
 */
export function pageAddLaunchCredits(
  launch: Readonly<{ key: string | null; at: number }> | null,
  ready: Readonly<{ key: string | null; documentStartedAt: number | null }>,
): boolean {
  return (
    launch !== null &&
    launch.key !== null &&
    launch.key === ready.key &&
    typeof ready.documentStartedAt === "number" &&
    ready.documentStartedAt >= launch.at - PAGE_ADD_LAUNCH_CLOCK_SLACK_MS
  );
}

/** Whether `preview` is armed for the frame document on screen. */
export function pageAddPreviewArmedFor(
  preview: PageAddPreview,
  frame: PageAddPreviewFrame,
): boolean {
  return (
    preview.armed !== null &&
    preview.armed.key === frame.key &&
    preview.armed.round === frame.round
  );
}

/**
 * Arms `preview` for `frame` when `signal`, given by that frame's document
 * on screen, says it has a tree at least as new as the page.
 * `lastRequestId` is the last route request sent so far: a request sent
 * before arming went to a tree that may not have had the page, and never
 * counts, whenever its answer arrives.
 *
 * Returns `preview` itself when there is no frame, the signal does not arm
 * it, or it is armed for this document already.
 */
export function withPageAddPreviewArmed(
  preview: PageAddPreview,
  signal: PageAddPreviewArming,
  frame: PageAddPreviewFrame,
  lastRequestId: number,
): PageAddPreview {
  if (
    frame.key === null ||
    pageAddPreviewArmedFor(preview, frame) ||
    !armingCounts(preview, signal)
  ) {
    return preview;
  }
  return {
    ...preview,
    armed: { key: frame.key, round: frame.round },
    requestFloor: Math.max(preview.requestFloor, lastRequestId),
    routeAnswered: null,
    structureReported: null,
  };
}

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
 * after it began and was armed, to the frame and ready round on screen, that
 * document being the one it was armed for.
 */
function countedRequest(
  preview: PageAddPreview,
  request: PageAddPreviewRouteRequest | null,
  frame: PageAddPreviewFrame,
): PageAddPreviewRouteRequest | null {
  if (
    !pageAddPreviewArmedFor(preview, frame) ||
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

/**
 * The trace line for the moment an added page's shield lifts: which attempt,
 * for which generation and request, and when (absolute ms, so it lines up
 * with the server's and the frame's stamps). The add is named by its id,
 * not by the page's path, which is the author's text.
 */
export function pageAddShieldLiftTiming(preview: PageAddPreview, now: number) {
  return {
    op: "add" as const,
    phase: "shield-lifted" as const,
    opId: preview.opId,
    attempt: preview.id,
    sourceGeneration: preview.sourceGeneration,
    requestId: preview.routeAnswered?.requestId ?? null,
    at: now,
    startedToLiftedMs: now - preview.startedAt,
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

/**
 * Whether the answer to a preview sync (`syncAddedPagePreview`) is one to
 * act on for the page owed now.
 *
 * The sync is asked for after the add has answered, so its answer can arrive
 * when something else is owed: a newer add, a retry of this one, or nothing.
 * It counts only when the request was sent by the attempt still owed
 * (`asked`), and the answer itself names that add and attempt and a
 * generation no older than the one the page was added at. Anything else is
 * treated as an answer that never arrived.
 *
 * Counting is not showing: the shield lifts on the frame's own proofs only
 * (`pageAddPreviewShown`).
 */
export function pageAddSyncAnswerCounts(
  preview: PageAddPreview | null,
  asked: Readonly<{ opId: string; attempt: number }>,
  answer: Readonly<{
    opId?: unknown;
    attempt?: unknown;
    sourceGeneration?: unknown;
  }>,
): boolean {
  return (
    preview !== null &&
    preview.opId === asked.opId &&
    preview.id === asked.attempt &&
    answer.opId === preview.opId &&
    answer.attempt === preview.id &&
    preview.sourceGeneration !== null &&
    typeof answer.sourceGeneration === "number" &&
    answer.sourceGeneration >= preview.sourceGeneration
  );
}

/**
 * Whether a preview start that read the source at `startGeneration` read it
 * before the page existed: it states an older generation than the page was
 * added at, or none. No document framed from such a start can arm the
 * page's attempt (`withPageAddPreviewArmed`), so waiting on it shows nothing.
 */
export function pageAddStartPredatesPage(
  startGeneration: unknown,
  pageGeneration: number,
): boolean {
  return (
    typeof startGeneration !== "number" || startGeneration < pageGeneration
  );
}

/**
 * An added page committed while no preview could take it (a start was still
 * out, or its frame was not up yet): what a preview sync of the page would
 * be asked with, held until that start has answered. `startAnsweredAt` is
 * when the start answer the editor held at the add arrived (0 for none): an
 * answer stamped the same was given before the add.
 *
 * The page is named by its add (`opId`), path and the generation it was
 * added at. A page deleted and added again at the same path is another add
 * at a later generation, and the sync is refused by the server for any
 * generation but the Theme's own, so the file's id would add nothing here.
 */
export type PageAddStartSync = Readonly<{
  opId: string;
  attempt: number;
  routePath: string;
  sourcePath: string;
  sourceGeneration: number;
  startAnsweredAt: number;
}>;

/**
 * What to do about `waiting` now, given the preview start as the editor
 * holds it:
 *
 * - `wait`: the start has not answered since the add, answered with a
 *   failure, or the author is not on the page. Asked again on the next
 *   change.
 * - `drop`: nothing is owed to that attempt any more (another attempt, a
 *   delete, the page shown, or its preview already called failed), or the
 *   start read the source with the page in it: the ordinary arming opens it.
 * - `sync`: the start answered from before the page, the attempt is still
 *   being prepared and the author is on the page. The saved page is synced
 *   to the preview that start gave, once: the caller drops `waiting` as it
 *   sends, so no later answer or ready sends another.
 */
export function pageAddStartSyncDecision(
  preview: PageAddPreview | null,
  waiting: PageAddStartSync,
  start: Readonly<{
    fetching: boolean;
    answeredAt: number;
    /** Whether the answer held is a successful start. */
    succeeded: boolean;
    /** The generation that answer states, if any. */
    sourceGeneration: unknown;
  }>,
  authorOnPage: boolean,
): "wait" | "drop" | "sync" {
  if (
    preview === null ||
    preview.opId !== waiting.opId ||
    preview.id !== waiting.attempt ||
    preview.status !== "preparing"
  ) {
    return "drop";
  }
  if (
    start.fetching ||
    !start.succeeded ||
    start.answeredAt === waiting.startAnsweredAt
  ) {
    return "wait";
  }
  if (!pageAddStartPredatesPage(start.sourceGeneration, waiting.sourceGeneration)) {
    return "drop";
  }
  return authorOnPage ? "sync" : "wait";
}

/**
 * What is kept of an owed preview for the tab (`sessionStorage`), so an
 * editor reloaded before the preview showed the page still knows it owes
 * one. The page itself is in storage and is listed from there; this is never
 * a reason to add it again.
 */
export type StoredPageAddPreview = Readonly<{
  opId: string;
  routePath: string;
  sourceGeneration: number;
}>;

/** Where a Theme's owed preview is kept for the tab. */
export function pageAddPreviewStorageKey(
  storefrontId: string,
  themeId: string,
): string {
  return `morph:page-add-preview:${storefrontId}:${themeId}`;
}

/** The record to keep for `preview`, or null when it cannot be restored. */
export function storedPageAddPreview(
  preview: PageAddPreview,
  now: number,
): string | null {
  if (preview.sourceGeneration === null) return null;
  return JSON.stringify({
    opId: preview.opId,
    routePath: preview.routePath,
    sourceGeneration: preview.sourceGeneration,
    at: now,
  });
}

/**
 * Reads a kept record. Null for anything that is not one, and for one kept
 * longer ago than an attempt may run (`maxAgeMs`): that attempt has ended
 * one way or the other, and is not started again by a later visit.
 */
export function parseStoredPageAddPreview(
  raw: string | null,
  now: number,
  maxAgeMs: number,
): StoredPageAddPreview | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.opId !== "string" ||
    record.opId.length === 0 ||
    typeof record.routePath !== "string" ||
    !record.routePath.startsWith("/") ||
    typeof record.sourceGeneration !== "number" ||
    !Number.isInteger(record.sourceGeneration) ||
    typeof record.at !== "number" ||
    !(now - record.at <= maxAgeMs)
  ) {
    return null;
  }
  return {
    opId: record.opId,
    routePath: record.routePath,
    sourceGeneration: record.sourceGeneration,
  };
}
