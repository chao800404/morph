import { PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE } from "@/lib/storefront/editor/preview-empty-text-layout";
import {
  THEME_PREVIEW_BRIDGE_READY_EVENT,
  THEME_PREVIEW_BRIDGE_STARTED_EVENT,
} from "./theme-preview-diagnostic-script";
import {
  THEME_PREVIEW_HMR_FAILED_EVENT,
  THEME_PREVIEW_HMR_INVALIDATED_EVENT,
} from "./theme-preview-dev-server";

/**
 * The script a Live Preview page runs so the editor can find content in it.
 *
 * It travels into the container as source, alongside a copy of the protocol
 * it speaks, because the container holds no Morph code. What it does is
 * narrow on purpose: report that the page is ready, and answer the editor's
 * question about what is on it. Everything it says goes out through the
 * protocol's own `postPreviewToEditorMessage`, so the origin it posts to and
 * the session it stamps are decided by the code the editor was tested
 * against — not restated here.
 *
 * The page it runs in executes Theme JavaScript, so it is treated as the
 * untrusted side throughout: it reads the DOM and reports, and holds no
 * capability of its own beyond the preview URL it was loaded from.
 */
export const THEME_PREVIEW_BRIDGE_CAPABILITIES = [
  "viewport-frame",
  "layer-window-v1",
  "selection-field-section",
  "code-default-selection",
  "astro-identity-v2",
  "section-presentation-ack-v1",
] as const;

export function themePreviewBridgeEntrySource(): string {
  return `import {
  postPreviewToEditorMessage,
  documentPreviewRuntimeChannel,
  parseEditorToPreviewWindowEvent,
  documentPreviewIdentity,
  acceptedEditorCapabilities,
  PREVIEW_CAPABILITIES,
  type PreviewCapability,
  PREVIEW_SERVED_INSTANCE_TIMING,
  previewServedInstanceFromEntries,
  PREVIEW_SERVED_CONTENT_TIMING,
  previewServedContentFromEntries,
  PREVIEW_SERVED_WRITES_TIMING,
  previewServedWritesFromEntries,
  takeBootstrapNonce,
  astroBasisAckVerdict,
  previewBoundaryNonce,
  restoreAstroCopy,
  resolveAstroLayer,
  clearAstroLayerChoice,
  layerWindow,
  collectPreviewEditableNodes,
  createSelectionFieldRefusalLog,
  onDisabledControlPress,
  PREVIEW_SOURCE_SECTION_PREFIX,
  previewSectionSelector,
  previewSourceIdentityReport,
  selectionFieldRefusal,
  resolvePageStandIn,
  findPreviewSelectionRestoreElement,
  resolvePreviewSelectionRestoreElement,
  resolveSelectable,
  selectionForEditor,
  selectionKindOf,
  selectionMetadata,
  selectionStyleSnapshot,
  appliedStyleRules,
  markComponentUses,
  markComponentUsesAround,
  elementRenderPath,
  elementContents,
  elementLanguage,
  elementOwnText,
  createTypedTexts,
  iconChoices,
  startPreviewHeightReporter,
  startViewportFrame,
  createPreviewSelectionOverlays,
  isPreviewEditorUiMutation,
  createSelectionStylePreview,
  selectionStylePreviewNeedsOverlayUpdate,
  createInlineTextEditor,
  isInlineTextSelectionKind,
  soleTextOf,
  createSourceTextDraft,
  watchStylesheets,
  createSpacingOverlays,
  planServedPagePatch,
  getFieldPathValue,
  setFieldPathValue,
  isCompatibleReorderTarget,
  reorderCommitFor,
  reorderIdentity,
} from "./preview/preview-runtime";
import {
  previewSlotContent,
  previewSlotHidden,
  updatePreviewContent,
} from "./preview-content";

// No channel means this page was opened without an editor behind it — someone
// following the preview URL directly. It renders; it just says nothing.
/**
 * What this page's bridge itself implements. Deliberately local rather than
 * the shared PREVIEW_CAPABILITIES list: a page may only advertise a token
 * after its own code reads the editor message and applies the rule.
 */
const BRIDGE_CAPABILITIES: readonly PreviewCapability[] = ${JSON.stringify(THEME_PREVIEW_BRIDGE_CAPABILITIES, null, 2)};

const channel = documentPreviewRuntimeChannel();
// Set only on a document the editor's verified offer gave its channel to
// (preview-channel-bootstrap.ts): said once, in its first ready, and removed
// from the address so a reload of this document carries none.
let bootstrapNonce = channel ? takeBootstrapNonce(window as never) : null;
// A refused selection-field post is said here, in the page, and nowhere else.
const logSelectionFieldRefusal = createSelectionFieldRefusalLog();

// Updating the browser snapshot alone cannot update Start's hydrated route
// context. Re-run the existing router loaders, which read that same snapshot
// through the preview content endpoint. Coalesce a frame's section messages;
// never reload the document or introduce a second content provider.
const pendingPresentationTokens = new Map();
const postedAppliedPresentationAcks = new Map();

function postPresentationAck(token, status, reason, cause) {
  if (!channel || !token) return;
  tracePresentation(
    "answered",
    token,
    status === "applied"
      ? "status=applied"
      : "status=not-applied reason=" +
          (reason === "superseded" ? "superseded" : "section-missing") +
          (cause ? " cause=" + cause : ""),
  );
  if (status === "applied") {
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "applied",
      },
      channel,
    );
    return;
  }
  if (reason === "superseded") {
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-section-presentation-ack",
        operationId: token.operationId,
        token,
        status: "not-applied",
        reason: "superseded",
      },
      channel,
    );
    return;
  }
  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-section-presentation-ack",
      operationId: token.operationId,
      token,
      status: "not-applied",
      reason: "section-missing",
    },
    channel,
  );
}

/**
 * One \`[preview-presentation] frame ...\` line about a token: what the
 * frame did with it, read beside the editor's own lines by its operation id.
 * Identities only (operation, section, route pattern, the first 8 hex of
 * this document's id), never content or the session. At most
 * PRESENTATION_TRACE_LINES lines per 10 s, then one line saying the rest are
 * dropped, so typing cannot flood the console. Self-contained, as the
 * pieces of this script some tests run on their own are.
 */
function tracePresentation(verb, token, detail) {
  if (typeof console === "undefined" || typeof console.info !== "function") {
    return;
  }
  if (!token || typeof token.operationId !== "string") return;
  const PRESENTATION_TRACE_LINES = 64;
  const PRESENTATION_TRACE_WINDOW_MS = 10_000;
  const now = Date.now();
  let state = tracePresentation.state;
  if (!state || now - state.windowStart >= PRESENTATION_TRACE_WINDOW_MS) {
    state = { windowStart: now, spent: 0, suppressed: false };
    tracePresentation.state = state;
  }
  const doc =
    typeof documentPreviewIdentity === "function"
      ? String(documentPreviewIdentity()).slice(0, 8)
      : "none";
  if (state.spent >= PRESENTATION_TRACE_LINES) {
    if (!state.suppressed) {
      state.suppressed = true;
      console.info(
        "[preview-presentation] frame lines suppressed after " +
          PRESENTATION_TRACE_LINES +
          " in 10 s doc=" +
          doc,
      );
    }
    return;
  }
  state.spent += 1;
  console.info(
    "[preview-presentation] frame " +
      verb +
      " op=" +
      token.operationId +
      " section=" +
      String(token.sectionId) +
      " route=" +
      String(token.routePath) +
      (detail ? " " + detail : "") +
      " doc=" +
      doc,
  );
}

function queuePresentationToken(sectionId, enabled, token) {
  if (!token) return;
  const previous = pendingPresentationTokens.get(sectionId);
  if (previous && previous.token.operationId !== token.operationId) {
    postPresentationAck(previous.token, "not-applied", "superseded");
  }
  tracePresentation("queued", token, "");
  pendingPresentationTokens.set(sectionId, { sectionId, enabled, token });
}

function isSectionPresentationCommitted(sectionId, enabled) {
  const matches = document.querySelectorAll(previewSectionSelector(sectionId));
  // What Morph's section gates committed for this section (theme-section-
  // gate.ts): an entry per mounted gate, kept only while it is on screen.
  let hiddenGates = 0;
  let shownGates = 0;
  const commits =
    typeof window === "undefined" ? undefined : window.__morphSectionGateCommits;
  if (commits && typeof commits.forEach === "function") {
    commits.forEach((commit) => {
      if (!commit || commit.slot !== sectionId) return;
      if (commit.hidden === true) hiddenGates += 1;
      else shownGates += 1;
    });
  }
  // Whether a gate for this section has committed on this page path, kept
  // after it unmounts; a gate another route rendered before a client
  // navigation does not count here.
  const byPath =
    typeof window === "undefined" ? undefined : window.__morphSectionGateSlots;
  const slots =
    byPath && typeof byPath.get === "function"
      ? byPath.get(location.pathname)
      : undefined;
  const gated =
    hiddenGates + shownGates > 0 ||
    Boolean(slots && typeof slots.has === "function" && slots.has(sectionId));
  // Hidden means not rendered: Morph's compiled guard omits the section. An
  // element kept under a hidden or data-morph-section-hidden attribute still
  // rendered, with its values or its defaults, and the published site would
  // show it, so it never acknowledges a Hide. For a section whose gate this
  // document has rendered, absence alone does not either: the route may be
  // showing its error state, or a Suspense fallback may stand in for it, so
  // a gate must have committed it hidden, and none still show it. A section
  // with no gate here (a Theme Morph cannot hide, a gate in a branch never
  // taken) is hidden by being absent, as before the gate.
  if (enabled === false) {
    if (!gated) return matches.length === 0;
    if (matches.length !== 0 || shownGates > 0) return false;
    if (hiddenGates > 0) return true;
    // No gate for it is mounted now. A Suspense fallback may stand in for it:
    // a deferred <Await> suspends again each time a content refresh re-runs
    // its route's loader, and stays so while its value is held. Absence alone
    // proves nothing then, but what such a gate renders once it mounts does:
    // every gate reads the root route's hidden list as it renders, so a list
    // that names the section, on a page with no match in error, means it
    // renders nothing whenever it renders.
    return rootRouteHidesSection(sectionId);
  }
  if (matches.length !== 1 || hiddenGates > 0) return false;
  const element = matches[0];
  return (
    !element.hasAttribute("hidden") &&
    !element.hasAttribute("data-morph-section-hidden")
  );
}

/**
 * Read a property only if it is an own data property (never invoking getters
 * that might throw or cause side effects during a bridge token flush).
 */
function ownDataProperty(target, key) {
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || !("value" in desc)) return undefined;
    return desc.value;
  } catch {
    return undefined;
  }
}

/**
 * Whether a fiber subtree (specifically the hidden OffscreenComponent child of
 * a suspended SuspenseComponent) contains a mounted MorphSectionGate or
 * MorphPageSectionGate fiber for sectionId.
 */
function subtreeContainsGateForSection(startFiber, sectionId) {
  const stack = [startFiber];
  const visited = new Set();
  let steps = 0;
  while (stack.length > 0 && steps < 5000) {
    steps += 1;
    const fiber = stack.pop();
    if (!fiber || typeof fiber !== "object" || visited.has(fiber)) continue;
    visited.add(fiber);
    const fnName =
      typeof fiber.type === "function" ? fiber.type.name : undefined;
    if (
      (fnName === "MorphSectionGate" || fnName === "MorphPageSectionGate") &&
      fiber.memoizedProps &&
      ownDataProperty(fiber.memoizedProps, "slot") === sectionId
    ) {
      return true;
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  return false;
}

/**
 * Locate the committed React root fiber(s) mounted in the document and verify
 * that a suspended SuspenseComponent (React Fiber tag 13, memoizedState !== null)
 * on the committed root (HostRoot.stateNode.current, never a stale alternate)
 * owns a hidden OffscreenComponent (tag 22) subtree containing the mounted
 * MorphSectionGate/MorphPageSectionGate fiber for sectionId.
 * Fails closed (returns false) if no committed root can be inspected or if any
 * error occurs.
 */
function hasCommittedSuspendedGate(sectionId) {
  try {
    const candidates = [document, document.documentElement, document.body];
    if (document.body && document.body.children) {
      const children = document.body.children;
      for (let i = 0; i < children.length && i < 16; i += 1) {
        candidates.push(children[i]);
      }
    }
    const roots = [];
    const seenRoots = new Set();
    for (let i = 0; i < candidates.length; i += 1) {
      const node = candidates[i];
      if (!node || typeof node !== "object") continue;
      const keys = Object.keys(node);
      for (let k = 0; k < keys.length; k += 1) {
        const key = keys[k];
        if (key.startsWith("__reactContainer$") || key.startsWith("__reactFiber$")) {
          let fiber = node[key];
          if (fiber && typeof fiber === "object") {
            while (fiber.return) fiber = fiber.return;
            // Dereference HostRoot (tag 3) -> FiberRoot.current so we only
            // ever walk the currently committed tree, never a stale alternate.
            if (fiber.tag === 3 && fiber.stateNode && fiber.stateNode.current) {
              fiber = fiber.stateNode.current;
            }
            if (!seenRoots.has(fiber)) {
              seenRoots.add(fiber);
              roots.push(fiber);
            }
          }
        }
      }
    }
    if (roots.length === 0) return false;
    const stack = roots.slice();
    const visited = new Set();
    let steps = 0;
    while (stack.length > 0 && steps < 10000) {
      steps += 1;
      const fiber = stack.pop();
      if (!fiber || typeof fiber !== "object" || visited.has(fiber)) continue;
      visited.add(fiber);
      // Tag 13 = SuspenseComponent; non-null memoizedState means suspended.
      // Its child OffscreenComponent (tag 22) holds the suspended subtree.
      // If a CatchBoundary or CatchNotFound replaced the route, React unmounted
      // this SuspenseComponent and its gate, so it will not be found here.
      if (fiber.tag === 13 && fiber.memoizedState !== null) {
        let child = fiber.child;
        while (child) {
          if (
            child.tag === 22 &&
            child.child &&
            subtreeContainsGateForSection(child.child, sectionId)
          ) {
            return true;
          }
          child = child.sibling;
        }
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether the hidden list a section gate reads (the root route's
 * morphContent.hiddenSlots, its route context) names the section, while
 * every match of the page the router shows has loaded without error/notFound
 * AND the committed React tree has a suspended Suspense boundary whose hidden
 * Offscreen subtree owns the mounted MorphSectionGate for this section.
 * Note: React 19's <Await> uses React.use() directly on plain streamed
 * Promises (without tagging TSR_DEFERRED_PROMISE), so the committed Suspense
 * fiber check is the authoritative proof that this gate is suspended rather
 * than unmounted by an ErrorBoundary or notFound() screen.
 */
function rootRouteHidesSection(sectionId) {
  try {
    const router =
      typeof window === "undefined" ? undefined : window.__morphPreviewRouter;
    const matches = router && router.state && router.state.matches;
    if (!Array.isArray(matches) || matches.length === 0) return false;
    for (let i = 0; i < matches.length; i += 1) {
      const match = matches[i];
      if (
        !match ||
        match.status !== "success" ||
        match.error ||
        match._notFound === true
      ) {
        return false;
      }
    }
    if (!hasCommittedSuspendedGate(sectionId)) return false;
    const root = matches.find((match) => match && match.routeId === "__root__");
    const context = root && root.context;
    const morphContent =
      context && typeof context === "object" ? context.morphContent : null;
    const hiddenSlots =
      morphContent && typeof morphContent === "object"
        ? morphContent.hiddenSlots
        : null;
    if (
      !Array.isArray(hiddenSlots) ||
      !hiddenSlots.every((slot) => typeof slot === "string")
    ) {
      return false;
    }
    return hiddenSlots.includes(sectionId);
  } catch {
    return false;
  }
}

function flushPendingPresentationTokens() {
  if (pendingPresentationTokens.size === 0) return;
  // An arrival whose withdrawal is still due is settled first, so it cannot
  // take back an ack given below for the page now on screen.
  settleArrivalWithdrawal(false);
  const currentRoute = currentRoutePattern() ?? location.pathname;
  // The route of a page the router has committed and not rendered yet: what
  // is presented for it waits until it is on screen.
  const arriving = pendingArrivalWithdrawal?.pattern;
  const entries = Array.from(pendingPresentationTokens.entries());
  for (const [sectionId, entry] of entries) {
    const latest = pendingPresentationTokens.get(sectionId);
    if (!latest || latest.token.operationId !== entry.token.operationId) {
      continue;
    }
    if (arriving !== undefined && entry.token.routePath === arriving) {
      if (!entry.heldTraced) {
        entry.heldTraced = true;
        tracePresentation("held", entry.token, "cause=route-arriving");
      }
      continue;
    }
    pendingPresentationTokens.delete(sectionId);
    if (entry.token.routePath && entry.token.routePath !== currentRoute) {
      postPresentationAck(
        entry.token,
        "not-applied",
        "section-missing",
        "other-route",
      );
      continue;
    }
    if (isSectionPresentationCommitted(sectionId, entry.enabled)) {
      postedAppliedPresentationAcks.set(entry.token.operationId, entry.token);
      postPresentationAck(entry.token, "applied");
    } else {
      postPresentationAck(
        entry.token,
        "not-applied",
        "section-missing",
        "not-rendered",
      );
    }
  }
}

/**
 * Withdraws the acknowledgements given for the route the frame arrived at.
 * Null when that route cannot be told: then none of them is kept.
 */
function withdrawAppliedPresentationAcks(currentRoute) {
  if (postedAppliedPresentationAcks.size === 0) return;
  for (const [sectionId, token] of postedAppliedPresentationAcks.entries()) {
    if (
      currentRoute !== null &&
      token.routePath &&
      token.routePath !== currentRoute
    ) {
      continue;
    }
    postPresentationAck(token, "not-applied", "superseded", "withdrawn");
    postedAppliedPresentationAcks.delete(sectionId);
  }
}

/**
 * What waited for a committed page to be on screen is flushed on the next
 * frame once it is, unless a content refresh is under way: that refresh
 * flushes it when it is done.
 */
function flushArrivedPresentationTokens() {
  if (pendingPresentationTokens.size === 0) return;
  requestAnimationFrame(() => {
    if (isContentRefreshPending()) return;
    flushPendingPresentationTokens();
  });
}

function flushEarlyPresentationTokens() {
  const queue = window.__morphEarlyPresentationQueue;
  if (!Array.isArray(queue) || queue.length === 0) return;
  const items = queue.splice(0, queue.length);
  for (const item of items) {
    if (!item?.presentationToken) continue;
    if (item.superseded) {
      postPresentationAck(item.presentationToken, "not-applied", "superseded");
      continue;
    }
    queuePresentationToken(item.sectionId, item.enabled, item.presentationToken);
  }
  requestAnimationFrame(() => {
    flushPendingPresentationTokens();
  });
}

if (typeof window !== "undefined") {
  window.__morphFlushEarlyPresentation = flushEarlyPresentationTokens;
}

let contentRefreshScheduled = false;
let contentRefreshEpoch = 0;
let contentRefreshInFlightCount = 0;
let latestRefreshSucceededEpoch = 0;
let latestRefreshFailedEpoch = 0;
function isContentRefreshPending() {
  return contentRefreshScheduled || contentRefreshInFlightCount > 0;
}
function schedulePendingPresentationFlush(targetEpoch) {
  if (
    typeof pendingPresentationTokens === "undefined" ||
    pendingPresentationTokens.size === 0
  ) {
    return;
  }
  requestAnimationFrame(() => {
    if (targetEpoch !== contentRefreshEpoch || isContentRefreshPending()) return;
    flushPendingPresentationTokens();
  });
}
function refreshPreviewContent() {
  contentRefreshEpoch += 1;
  if (contentRefreshScheduled) return;
  contentRefreshScheduled = true;
  requestAnimationFrame(() => {
    contentRefreshScheduled = false;
    const refreshEpoch = contentRefreshEpoch;
    const router = window.__morphPreviewRouter;
    if (typeof router?.invalidate !== "function") {
      if (refreshEpoch > latestRefreshSucceededEpoch) {
        latestRefreshSucceededEpoch = refreshEpoch;
      }
      if (!isContentRefreshPending() && latestRefreshSucceededEpoch === contentRefreshEpoch) {
        schedulePendingPresentationFlush(contentRefreshEpoch);
      }
      return;
    }
    contentRefreshInFlightCount += 1;
    // Re-rendering the same location may run the router's scroll
    // restoration, which scrolls to the top. In a viewport frame that would
    // move the page on every Inspector keystroke; the frame puts it back
    // unless the user, the editor or a navigation moved it meanwhile.
    const releaseScroll =
      typeof viewportHoldScroll === "function" ? viewportHoldScroll() : () => {};
    void Promise.resolve()
      .then(() => router.invalidate({ sync: true }))
      .then(() => {
        releaseScroll();
        contentRefreshInFlightCount = Math.max(0, contentRefreshInFlightCount - 1);
        if (refreshEpoch > latestRefreshSucceededEpoch) {
          latestRefreshSucceededEpoch = refreshEpoch;
        }
        // The selected element is re-found, not widened to its section:
        // typing in the Inspector refreshes on every change, and the
        // selection must stay on the field being typed into.
        if (
          selectionEnabled &&
          lastRestoreTarget &&
          lastRestoreTarget.sectionId === selectedSectionId
        ) {
          restoreSelectedTarget(lastRestoreTarget);
        } else {
          restoreSelectedSection();
        }
        reportStructure();
        drawOverlays();
        if (!isContentRefreshPending() && latestRefreshSucceededEpoch === contentRefreshEpoch) {
          schedulePendingPresentationFlush(contentRefreshEpoch);
        }
      })
      .catch(() => {
        releaseScroll();
        contentRefreshInFlightCount = Math.max(0, contentRefreshInFlightCount - 1);
        if (refreshEpoch > latestRefreshFailedEpoch) {
          latestRefreshFailedEpoch = refreshEpoch;
        }
        if (!isContentRefreshPending() && typeof pendingPresentationTokens !== "undefined") {
          if (
            latestRefreshFailedEpoch === contentRefreshEpoch &&
            latestRefreshFailedEpoch > latestRefreshSucceededEpoch
          ) {
            for (const entry of pendingPresentationTokens.values()) {
              postPresentationAck(
                entry.token,
                "not-applied",
                "section-missing",
                "refresh-failed",
              );
            }
            pendingPresentationTokens.clear();
          } else if (latestRefreshSucceededEpoch === contentRefreshEpoch) {
            schedulePendingPresentationFlush(contentRefreshEpoch);
          }
        }
        console.warn("[morph-preview] content refresh failed; the previous render may still be visible.");
      });
  });
}

// Off until the editor asks for it, so a preview being merely watched behaves
// like the real storefront: links follow, menus open, carousels advance. In
// select mode the click belongs to the editor instead, which is the only way
// to reach an element inside a link without leaving the page.
let selectionEnabled = false;
let selectedItem = null;
let hoveredItem = null;
let lastRestoreTarget = null;
let selectedSectionId = null;
/**
 * The route the editor asked for, once this document has applied it and
 * answered. The only id a field outside every section is reported under
 * (\`resolvePageStandIn\`); never read from the page, and cleared while a
 * new request is on its way.
 */
let appliedRoutePath = null;

const selectionStylePreview = createSelectionStylePreview();
const overlays = channel
  ? createPreviewSelectionOverlays({ actions: true })
  : null;

const spacingOverlays = channel ? createSpacingOverlays() : null;
/** Whether a node was put on the page by the editor, not by the Theme. */
const isEditorNode = (node) =>
  Boolean(overlays?.owns(node) || (node && spacingOverlays?.owns(node)));

/** The editor's finish request being answered, while finish runs. */
let answeringFinishRequest = null;
/** Set only by this document's editor; a new ready clears it. */
let editorSupportsCodeDefault = false;
/** Likewise: whether this document's editor reads the v2 identity. */
let editorSupportsAstroIdentity = false;

const inlineEditor = createInlineTextEditor({
  onCommit: (commit) => {
    if (!channel) return;
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-commit-inline-text",
        ...commit,
        ...(answeringFinishRequest === null
          ? {}
          : { finishRequestId: answeringFinishRequest }),
      },
      channel,
    );
  },
  // Typed text lives only here until it is committed, so the editor is told
  // an edit is open: it counts as unsaved, and leaving asks first.
  onEditingChange: (editing) => {
    if (!channel) return;
    postPreviewToEditorMessage(
      { type: "morph:storefront-preview-inline-text-editing", editing },
      channel,
    );
  },
  // Typing changes how much room the text takes, so the rings follow it.
  onLayoutChanged: () => drawOverlays(),
  // What this page rendered the field from. The Theme's content() may change
  // a value on its way to the component; the text is then not the value.
  storedValue: (target) =>
    target.sectionId && target.fieldPath
      ? getFieldPathValue(previewSlotContent(target.sectionId), target.fieldPath)
      : undefined,
  onRefused: (target) => {
    if (!channel || !target.sectionId || !target.fieldPath) return;
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-inline-text-refused",
        sectionId: target.sectionId,
        fieldPath: target.fieldPath,
      },
      channel,
    );
  },
});

/** The newest text asked for, and how to put back what was typed over it. */
let sourceTextRequest = null;
let sourceTextRequestId = 0;
let restoreSourceText = null;

const isFieldItem = (item) =>
  Boolean(item.fieldKey || item.fieldPath || item.descendantFields.length);

/** Whether the bar offers typing: one text, of a field or of the source. */
const offersText = (item) =>
  soleTextOf(item.element) !== null &&
  (!isFieldItem(item) ||
    (item.descendantFields.length === 0 &&
      isInlineTextSelectionKind(selectionKindOf(item))));

/**
 * Typing over the selected text: a field's here, by what the page was
 * rendered from; any other's once the editor has found it in the source.
 */
function editSelectedText(item) {
  if (isFieldItem(item)) {
    return inlineEditor.begin(
      { ...item, kind: selectionKindOf(item) },
      { selectionEnabled },
    );
  }
  if (!channel) return false;
  const sole = soleTextOf(item.element);
  const holdsText = Array.from(item.element.childNodes).some(
    (node) => node.nodeType === 3 && node.data.trim(),
  );
  if (!sole && !holdsText) return false;
  const text = sole ? sole.data.trim() : null;
  sourceTextRequestId += 1;
  sourceTextRequest = {
    id: sourceTextRequestId,
    element: item.element,
    text,
  };
  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-request-source-text",
      requestId: sourceTextRequestId,
      text,
    },
    channel,
  );
  return true;
}

function beginSourceText(requestId) {
  const asked = sourceTextRequest;
  if (asked?.id !== requestId || !selectionEnabled || !asked.text) return;
  // Another selection since: the author has moved on.
  if (selectedItem?.element !== asked.element) return;
  inlineEditor.beginSourceText(asked.element, asked.text, (value, restore, shown) => {
    if (shown) typedTexts.put(shown.node, shown.before);
    if (!value) sourceTextDraft.hold(asked.element);
    restoreSourceText = {
      id: requestId,
      restore: () => {
        restore();
        sourceTextDraft.hold(null);
      },
    };
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-commit-source-text",
        requestId,
        value,
      },
      channel,
    );
  });
}

// A text being typed in the Content panel, shown where the page says it.
const sourceTextDraft = createSourceTextDraft(
  () => drawOverlays(),
  (node, before) => typedTexts.put(node, before),
);
/** What was typed on the page, until the page is known to draw it. */
const typedTexts = createTypedTexts();
const pageLanguage = (element: Element): { language?: string } => {
  const language = elementLanguage(element);
  return language ? { language } : {};
};
/** The elements of the contents last reported, by their ids. */
const contentPlaces = new Map<string, Element>();

const toOverlayItem = (item) =>
  item
    ? {
        element: item.element,
        label: item.label,
        tagName: item.tagName,
        kind: selectionKindOf(item),
      }
    : null;

/**
 * The handle only appears on something that can actually move, so its absence
 * is the answer to "why can I not drag this" rather than a drag that starts
 * and then quietly does nothing.
 */
function syncDragHandle() {
  const movable =
    selectionEnabled && selectedItem
      ? reorderIdentity(selectedItem.element)
      : null;
  overlays?.setDragHandle(
    Boolean(movable),
    movable ? \`Drag \${selectedItem.label} to reorder\` : undefined,
  );
}

/** The element the ring was last drawn around. */
let drawnElement = null;
/** The page between two looks is not measured; it is once it has its styles. */
const stylesheets = watchStylesheets(() => {
  drawOverlays();
  scheduleSelectedTargetReport();
});

function drawOverlays() {
  const element = selectedItem?.element ?? null;
  const selectedFrozen =
    element !== null && element === drawnElement && stylesheets.isWaiting();
  drawnElement = element;
  overlays?.position({
    enabled: selectionEnabled,
    selected: toOverlayItem(selectedItem),
    hovered: toOverlayItem(hoveredItem),
    selectedFrozen,
    inlineEditing: false,
    textEditable: Boolean(selectedItem && offersText(selectedItem)),
  });
  // Drawn when the page has its styles again.
  if (spacingOverlays && !stylesheets.isWaiting()) {
    spacingOverlays.position({
      selected: element,
      hovered: hoveredItem?.element ?? null,
    });
  }
}

let spacingFrame = null;
/** Marks on all elements follow the page also where none is selected. */
function scheduleSpacing() {
  if (!spacingOverlays?.marksAll() || spacingFrame !== null) return;
  spacingFrame = window.requestAnimationFrame(() => {
    spacingFrame = null;
    drawOverlays();
  });
}

/**
 * Whether this page navigates as documents (docs/astro-theme-plan.md 6.3,
 * D3): every page is its own document, so going to another one loads it.
 * The preview client says so before this script loads, from the framework
 * the Theme is recorded with (theme-preview-navigation.ts). Read once, and
 * never inferred from a missing router: without it, everything below is
 * exactly what it was.
 */
const documentNavigation = window.__morphPreviewNavigation === "document";
/**
 * How the load that made this document came about, read once as it loads
 * and then forgotten, so it describes that load and nothing older:
 *
 * - \`{ kind: "editor", target }\`: the document before this one was sent to
 *   \`target\` by the editor (\`applyDocumentRoute\`);
 * - \`{ kind: "frame" }\`: the author followed a link or sent a form inside
 *   the frame;
 * - null: anything else, the frame the editor loaded or a reload of it.
 */
const DOCUMENT_NAVIGATION_KEY =
  "morph:preview-document-navigation:" + (channel?.previewSession ?? "");
const DOCUMENT_NAVIGATION_LEFT_KEY = DOCUMENT_NAVIGATION_KEY + ":left";
let arrivedBy = null;
/** Set once this document sends the frame somewhere itself. */
let leavingForEditor = false;
/** When the author last clicked a link or sent a form here. */
let frameNavigationIntentAt = 0;
if (documentNavigation) {
  let leftBefore;
  try {
    const recorded = sessionStorage.getItem(DOCUMENT_NAVIGATION_KEY);
    sessionStorage.removeItem(DOCUMENT_NAVIGATION_KEY);
    // The page the frame showed before this one, said by that document as it
    // left: the page the editor's resync will still name.
    const left = sessionStorage.getItem(DOCUMENT_NAVIGATION_LEFT_KEY);
    sessionStorage.removeItem(DOCUMENT_NAVIGATION_LEFT_KEY);
    if (typeof left === "string" && left.startsWith("/")) leftBefore = left;
    if (recorded === "frame") arrivedBy = { kind: "frame" };
    else if (recorded === "history") {
      arrivedBy = { kind: "history", left: leftBefore };
    } else if (typeof recorded === "string" && recorded.startsWith("editor:")) {
      arrivedBy = { kind: "editor", target: recorded.slice("editor:".length) };
    }
  } catch {
    arrivedBy = null;
  }
  // Back and Forward are the frame's own moves too: a document the browser
  // loaded again for them (no cache) has no record from the one before it, and
  // the editor's first route request still names the page the author left.
  if (arrivedBy === null) {
    try {
      const navigation = performance.getEntriesByType("navigation")[0];
      if (navigation && navigation.type === "back_forward") {
        arrivedBy = { kind: "history", left: leftBefore };
      }
    } catch {
      // No navigation timing: nothing is known of how this document arrived.
    }
  }
  // Interact mode only: in select mode the click belongs to the editor and
  // no link is followed.
  document.addEventListener(
    "click",
    (event) => {
      if (selectionEnabled || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target?.closest?.("a[href]");
      if (!link || link.hasAttribute("download")) return;
      if (link.target && link.target !== "_self") return;
      frameNavigationIntentAt = Date.now();
    },
    { capture: true },
  );
  document.addEventListener(
    "submit",
    () => {
      if (!selectionEnabled) frameNavigationIntentAt = Date.now();
    },
    { capture: true },
  );
  // Said by the document that leaves, for the one that comes: only right
  // after the author's own click, never when the editor replaced the frame.
  window.addEventListener("pagehide", () => {
    if (leavingForEditor) return;
    // The page left, for the next document: kept when one is already there (a
    // document restored from the cache leaves again by reloading itself).
    try {
      if (sessionStorage.getItem(DOCUMENT_NAVIGATION_LEFT_KEY) === null) {
        sessionStorage.setItem(DOCUMENT_NAVIGATION_LEFT_KEY, location.pathname);
      }
    } catch {}
    if (Date.now() - frameNavigationIntentAt > 10000) return;
    try {
      // A restored document reloading itself leaves with the "history" record
      // the restore guard wrote for the document that loads next: a click it
      // took long ago must not turn that into a link arrival.
      if (sessionStorage.getItem(DOCUMENT_NAVIGATION_KEY) === "history") return;
      sessionStorage.setItem(DOCUMENT_NAVIGATION_KEY, "frame");
    } catch {}
  });
}

/** Whether two URL paths name the same page: a trailing slash or a
 * percent-encoding apart. */
function sameDocumentPath(left, right) {
  const normal = (path) => {
    let decoded = path;
    try {
      decoded = decodeURI(path);
    } catch {}
    return decoded.replace(/\\/+$/, "") || "/";
  };
  return normal(left) === normal(right);
}

/**
 * A route the editor named that is an address on this origin, not a
 * pattern: \`/blog/[slug]\` is a file name, and loading it would open no
 * page of the Theme's.
 */
function concreteDocumentUrl(routePath) {
  if (typeof routePath !== "string" || !routePath.startsWith("/")) return null;
  if (/\\[[^\\]]*\\]/.test(routePath)) return null;
  let next;
  try {
    next = new URL(routePath, location.href);
  } catch {
    return null;
  }
  // \`//host\` and \`/\\\\host\` are other origins to a URL parser.
  if (next.origin !== location.origin) return null;
  // The query is the editor's channel: session, viewport and whatever else
  // this frame was opened with. The new document needs all of it.
  next.search = location.search;
  next.hash = "";
  return next;
}

/**
 * Set-route on a page that navigates as documents.
 *
 * Already there: answered, naming where this document is. Elsewhere: the
 * other page is loaded in this frame, and nothing is answered. The document
 * that loads there comes up with its own bridge, says it is ready, is sent
 * the route again, and answers then; until that answer the editor takes
 * nothing from the frame.
 *
 * Except the first request after a load the editor did not ask for — a link
 * the author followed in the frame — or the request sent again after one it
 * did ask for that ended somewhere else (a redirect). That request is the
 * editor still naming the page it had; loading it again would undo the
 * author's click, or load the redirect again and again. It is answered with
 * where this document is, and the editor follows the frame there (or, on a
 * page it does not list, keeps its edits off). A route that is not an
 * address is never answered: the editor's wait runs out and says so.
 */
function applyDocumentRoute(message) {
  const target = message.routePath ?? "/";
  const next = concreteDocumentUrl(target);
  if (!next) {
    console.warn(
      "[morph-preview] not opened: " + target + " is not an address on this preview.",
    );
    return;
  }
  const arrival = arrivedBy;
  arrivedBy = null;
  if (sameDocumentPath(location.pathname, target)) {
    appliedRoutePath = target;
    reportStructure();
    answerRouteRequest(message.routeRequestId, location.pathname);
    return;
  }
  if (
    arrival !== null &&
    // A link or form the author followed: the first request is the editor
    // still naming the page it had, whatever page that is. Back and Forward
    // (history): the editor's resync names the page just left, and only that
    // request is swallowed; an explicit pick of any other page is the
    // editor's own move and is loaded. Without a page recorded as left, every
    // first request is taken as the resync.
    (arrival.kind === "frame" ||
      (arrival.kind === "history" &&
        (arrival.left === undefined || sameDocumentPath(arrival.left, target))) ||
      (arrival.kind === "editor" && sameDocumentPath(arrival.target, target)))
  ) {
    // Answered first, then reported: the report after the answer is the one
    // the editor follows.
    answerRouteRequest(message.routeRequestId, location.pathname);
    reportStructure();
    return;
  }
  try {
    sessionStorage.setItem(DOCUMENT_NAVIGATION_KEY, "editor:" + target);
  } catch {
    // Without the record a redirect would be loaded again and again.
    console.warn("[morph-preview] not opened: " + target + " (no session storage).");
    return;
  }
  leavingForEditor = true;
  inlineEditor.finish(true);
  selectedItem = null;
  hoveredItem = null;
  syncDragHandle();
  drawOverlays();
  location.assign(next.href);
}

/**
 * The route pattern the router has matched, or undefined without a router.
 * A page that navigates as documents names its own path.
 *
 * Named in every structure report so the editor can tell a report about the
 * page it asked for from one sent on the way there.
 */
function currentRoutePattern() {
  if (documentNavigation) return location.pathname;
  const matches = window.__morphPreviewRouter?.state?.matches;
  const leaf = Array.isArray(matches) ? matches[matches.length - 1] : null;
  const pattern = leaf?.fullPath ?? leaf?.routeId;
  return typeof pattern === "string" && pattern.startsWith("/")
    ? pattern
    : undefined;
}

/**
 * What the router's own route tree matches for a path (TanStack Router's
 * getMatchedRoutes): the route found and the params it matched, decoded.
 * The router (router-core 1.171.35) answers a tuple, [matchedRoutes,
 * rawParams, foundRoute]. Any other answer names no route. May throw as the
 * router does.
 */
function routeTreeMatch(router, pathname) {
  const answer = router.getMatchedRoutes(pathname);
  if (!Array.isArray(answer)) {
    return { foundRoute: undefined, routeParams: undefined };
  }
  return { foundRoute: answer[2], routeParams: answer[1] };
}

/**
 * The route pattern the router's own route tree matches for a path, for a
 * location it has committed before its matches follow. Undefined when the
 * router cannot say.
 */
function routeTreePattern(router, pathname) {
  if (documentNavigation || typeof router?.getMatchedRoutes !== "function") {
    return undefined;
  }
  let found;
  try {
    found = routeTreeMatch(router, pathname).foundRoute;
  } catch {
    return undefined;
  }
  const pattern = found?.fullPath ?? found?.id;
  return typeof pattern === "string" && pattern.startsWith("/")
    ? pattern
    : undefined;
}

/**
 * Whether the router's matches have reached a path it committed: the leaf it
 * shows is the match its route tree makes for that path.
 *
 * The committed path keeps the spelling it was given, the leaf the one the
 * router matched: its route tree trims a trailing slash before matching and
 * gives params back decoded, and the leaf puts them back encoded, so
 * /products/hat/ is shown as /products/hat and /products/a@b as
 * /products/a%40b. Where the spellings differ, the route tree is asked about
 * both, and they are one page only when it matches them to the leaf's route
 * with the same params. Neither path is rewritten here: an encoded slash
 * stays inside its param, and a path the tree matches only in part (a page
 * it does not have) keeps the rest it could not match as a param no leaf
 * has, so it is no arrival.
 *
 * Only whether the matches have arrived is decided here. Which navigation
 * they arrived for is the committed location's own key and epoch.
 */
function matchesReachedPath(router, pathname) {
  const matches = router?.state?.matches;
  const leaf = Array.isArray(matches) ? matches[matches.length - 1] : null;
  if (typeof leaf?.pathname !== "string") return false;
  if (leaf.pathname === pathname) return true;
  if (typeof router.getMatchedRoutes !== "function") return false;
  let shown;
  let committed;
  try {
    shown = routeTreeMatch(router, leaf.pathname);
    committed = routeTreeMatch(router, pathname);
  } catch {
    return false;
  }
  const routeId = committed?.foundRoute?.id;
  if (
    routeId === undefined ||
    routeId !== leaf.routeId ||
    shown?.foundRoute?.id !== routeId
  ) {
    return false;
  }
  const params = committed.routeParams ?? {};
  const shownParams = shown.routeParams ?? {};
  const names = Object.keys(params);
  return (
    names.length === Object.keys(shownParams).length &&
    names.every((name) => params[name] === shownParams[name])
  );
}

let frameNavigationEpoch = 0;
let viewportNavigation = () => {};
let viewportStructurePosted = () => {};
let viewportHoldScroll = () => () => {};
let viewportDocumentTop = null;
let lastCommittedRouteLocation =
  typeof location !== "undefined" ? location.pathname + location.search : "";
let subscribedEpochRouter = null;
/**
 * The withdrawal for a navigation whose matches had not yet reached the
 * location it committed. It belongs to that navigation alone: once the frame
 * has committed another location it is dropped, so matches arriving late for
 * a page already left never take back what the page on screen acknowledged.
 */
let pendingArrivalWithdrawal = null;

/**
 * Where the frame is, as its router committed it to its own history; the
 * page's address without a router. Under browser history (Full Start) the
 * two are the same. A Client-only preview runs the router on memory
 * history, where the page's address never moves whatever page is shown, so
 * only the router's history says a navigation happened.
 */
function committedFrameLocation(router) {
  const committed = documentNavigation ? undefined : router?.history?.location;
  if (committed && typeof committed.pathname === "string") {
    return {
      pathname: committed.pathname,
      key:
        committed.pathname +
        (typeof committed.search === "string" ? committed.search : ""),
    };
  }
  return {
    pathname: location.pathname,
    key: location.pathname + location.search,
  };
}

function syncFrameNavigationEpoch() {
  if (typeof location === "undefined") return frameNavigationEpoch;
  const router =
    typeof window !== "undefined" ? window.__morphPreviewRouter : undefined;
  if (router && router !== subscribedEpochRouter) {
    const firstRouter = subscribedEpochRouter === null;
    subscribedEpochRouter = router;
    if (typeof router.history?.subscribe === "function") {
      router.history.subscribe(() => {
        syncFrameNavigationEpoch();
      });
    }
    if (typeof router.subscribe === "function") {
      router.subscribe("onResolved", () => {
        syncFrameNavigationEpoch();
        settleArrivalWithdrawal(true);
      });
    }
    // Taking up the first router is not a navigation: the page is where its
    // history already is (a Client-only build is served from an address
    // that is no page of the Theme at all).
    if (firstRouter) {
      lastCommittedRouteLocation = committedFrameLocation(router).key;
    }
  }
  const committed = committedFrameLocation(router);
  if (committed.key !== lastCommittedRouteLocation) {
    lastCommittedRouteLocation = committed.key;
    frameNavigationEpoch += 1;
    viewportNavigation();
    // The route pattern only once the router's matches have reached the
    // committed location: the router takes up a new location before its
    // matches follow, and until then the leaf still names the page left.
    // The committed path is no stand-in for the pattern: on a dynamic route
    // (/products/$slug) it never equals the route the acks name.
    if (!documentNavigation && matchesReachedPath(router, committed.pathname)) {
      withdrawAppliedPresentationAcks(
        currentRoutePattern() ?? committed.pathname,
      );
    } else if (documentNavigation || !router) {
      withdrawAppliedPresentationAcks(committed.pathname);
    } else {
      // The route tree can name the page committed before its matches
      // arrive: what was acknowledged for that route proves nothing about it
      // from now, and what is presented for it waits until it is on screen.
      const arrival = routeTreePattern(router, committed.pathname);
      if (arrival !== undefined) withdrawAppliedPresentationAcks(arrival);
      pendingArrivalWithdrawal = {
        epoch: frameNavigationEpoch,
        key: committed.key,
        pathname: committed.pathname,
        pattern: arrival,
      };
      // A router that cannot say when it resolved leaves the arrival unknown.
      if (typeof router.subscribe !== "function") {
        settleArrivalWithdrawal(true);
      }
    }
  }
  settleArrivalWithdrawal(false);
  return frameNavigationEpoch;
}

/**
 * Withdraws for the pending arrival once the router's matches name it, with
 * the route pattern they matched. When the router has resolved without
 * naming it, the route arrived at cannot be told, and no ack is kept: that
 * only pauses writes until the section is presented and acknowledged again.
 */
function settleArrivalWithdrawal(routerResolved) {
  const pending = pendingArrivalWithdrawal;
  if (!pending) return;
  const router = window.__morphPreviewRouter;
  if (
    pending.epoch !== frameNavigationEpoch ||
    committedFrameLocation(router).key !== pending.key
  ) {
    pendingArrivalWithdrawal = null;
    if (pending.pattern !== undefined) flushArrivedPresentationTokens();
    return;
  }
  if (matchesReachedPath(router, pending.pathname)) {
    pendingArrivalWithdrawal = null;
    withdrawAppliedPresentationAcks(currentRoutePattern() ?? pending.pathname);
    if (pending.pattern !== undefined) flushArrivedPresentationTokens();
    return;
  }
  if (routerResolved) {
    pendingArrivalWithdrawal = null;
    withdrawAppliedPresentationAcks(null);
    if (pending.pattern !== undefined) flushArrivedPresentationTokens();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    syncFrameNavigationEpoch();
  });
}

/**
 * One \`[preview-frame] frame ...\` line about this document's life: bridge
 * start, each ready, each structure report whose summary changed. Read
 * beside the editor's \`[preview-frame]\` lines by the first 8 hex of this
 * document's id. Counts, route patterns and epochs only, never node labels,
 * content or the session. At most 32 lines per 10 s, then one line saying
 * the rest are dropped. Self-contained, as the pieces of this script some
 * tests run on their own are; callers check it exists.
 */
function traceFrame(text) {
  if (typeof console === "undefined" || typeof console.info !== "function") {
    return;
  }
  const FRAME_TRACE_LINES = 32;
  const FRAME_TRACE_WINDOW_MS = 10_000;
  const now = Date.now();
  let state = traceFrame.state;
  if (!state || now - state.windowStart >= FRAME_TRACE_WINDOW_MS) {
    state = { windowStart: now, spent: 0, suppressed: false };
    traceFrame.state = state;
  }
  const doc =
    typeof documentPreviewIdentity === "function"
      ? String(documentPreviewIdentity()).slice(0, 8)
      : "none";
  if (state.spent >= FRAME_TRACE_LINES) {
    if (!state.suppressed) {
      state.suppressed = true;
      console.info(
        "[preview-frame] frame lines suppressed after " +
          FRAME_TRACE_LINES +
          " in 10 s doc=" +
          doc,
      );
    }
    return;
  }
  state.spent += 1;
  console.info("[preview-frame] frame " + text + " doc=" + doc);
}

/**
 * A structure report found nothing to list while no route was applied: a page
 * without sections is listed under its route, so it is owed one more once the
 * route is.
 */
let pageStructureOwed = false;

/** The items of lists whose contents the last structure report left out. */
const unlistedCopies = new Set();

/** The places in the source that drew an element, without its row. */
function drawnByPath(element) {
  return elementRenderPath(element)
    .map((entry) => entry.slice(0, entry.lastIndexOf("@")))
    .join("|");
}

/** Lists the item of a list that is selected, where another one was. */
function listSelectedCopy(element) {
  if (typeof windowEnabled!=="undefined" && windowEnabled){reportStructure();return;}
  if (element?.dataset?.morphLoc && selectedItem?.sectionId?.startsWith("source:")) {
    reportStructure();
    return;
  }
  for (let around = element; around; around = around.parentElement) {
    if (!unlistedCopies.has(around)) continue;
    reportStructure();
    return;
  }
}

let windowEnabled=false;
let layerRevision="";
let layerRows=[];
let lastStartElements=new Map();
const layerPages=new Map();
// Only display preferences survive document navigation. No DOM or source
// data, channel credentials, write IDs or selection authority is persisted.
function layerState(){
 const path=location.pathname;
 if(!layerPages.has(path)){
   const open=new Map();
   const storageKey="morph-layer-view:"+path;
   try{
    const saved=sessionStorage.getItem(storageKey);
    if(saved && saved.length<=64000){
      for(const pair of JSON.parse(saved)){
        if(Array.isArray(pair)&&typeof pair[0]==="string"&&pair[0].length<=500&&typeof pair[1]==="boolean")open.set(pair[0],pair[1]);
      }
    }
   }catch{}
   layerPages.set(path,{open,storageKey,focus:undefined});
 }
 return layerPages.get(path);
}
function reportStructure() {
  if (!channel) return;
  const epoch = syncFrameNavigationEpoch();
  const routePath = currentRoutePattern();
  if (typeof markComponentUses === "function") markComponentUses();
  const paging=typeof layerWindow==="function" && windowEnabled;
  let currentId;
  const startElements=new Map();
  let unavailable=false;
  let nodes = collectPreviewEditableNodes(document, {
    ...(paging ? {
      layers:true,
      onUnrepresentable(){unavailable=true;},
      onLayer(id,element){startElements.set(id,element);if(element===selectedItem?.element)currentId=id;}
    }:{}),
    routePath: appliedRoutePath,
    ...(typeof drawnByPath === "function"
      ? {
          selected: selectedItem?.element,
          drawnBy: drawnByPath,
          unlisted: unlistedCopies,
        }
      : {}),
  });
  let layerView;
  if(paging && nodes.length){
    const state=layerState();
    const astro=!!nodes[0].astroLayer;
    if(astro)layerRevision=nodes[0].target.nodeId;
    else if(!layerRevision || startElements.size!==lastStartElements.size ||
            nodes.some(n=>lastStartElements.get(n.id)!==startElements.get(n.id)))layerRevision=crypto.randomUUID();
    lastStartElements=startElements;
    const selected=astro?nodes.find(n=>n.astroLayer?.selected)?.id:currentId;
    if(selected!==state.selected){state.selected=selected;state.focus=undefined;}
    layerRows=layerWindow(nodes,state.open,selected,state.focus).map(n=>({...n,branch:{...n.branch,revision:layerRevision}}));
    // Existing section metadata is also the editor's content/drag index.
    // Never allow collapsing a UI row to change that index.
    if(!astro && nodes.some(n=>!n.sectionId.startsWith("/"))){
      layerView=layerRows;
      nodes=nodes.slice(0,500);
    }else nodes=layerRows;
  }else if(paging){
    layerRows=[];layerRevision="";lastStartElements.clear();
  }
  pageStructureOwed = nodes.length === 0 && appliedRoutePath === null;
  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-structure",
      nodes,
      ...(layerView ? {layerView}:{}),
      ...(unavailable?{unavailable:true}:{}),
      ...(routePath ? { routePath } : {}),
      frameNavigationEpoch: epoch,
    },
    channel,
  );
  // The editor may hold a navigation's scroll sample until this structure
  // names its epoch; the viewport frame sends one more after it.
  if (typeof viewportStructurePosted === "function") {
    viewportStructurePosted(epoch);
  }
  if (typeof traceFrame === "function") {
    // Said when what the report says changes, not on every DOM commit: the
    // count of reports so far is on the line.
    const sections = new Set(
      (Array.isArray(nodes) ? nodes : []).map((node) => node?.sectionId),
    ).size;
    const summary =
      "sections=" +
      sections +
      " nodes=" +
      (Array.isArray(nodes) ? nodes.length : 0) +
      " route=" +
      (routePath ?? "none") +
      " epoch=" +
      epoch;
    const seen = reportStructure.traced ?? { summary: null, count: 0 };
    seen.count += 1;
    reportStructure.traced = seen;
    if (seen.summary !== summary) {
      seen.summary = summary;
      traceFrame("structure posted " + summary + " reports=" + seen.count);
    }
  }
}

/**
 * Answers the editor's set-route once this page is where it was sent.
 *
 * The editor holds content addressed to the route until this answer: posted
 * while the page is still on the one it booted on, it would be applied to
 * that page's content instead. A request without an id asks for no answer.
 */
function answerRouteRequest(routeRequestId, routePath, status, unmatched) {
  if (!channel || typeof routeRequestId !== "number") return;
  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-route-applied",
      routeRequestId,
      routePath,
      ...(status ? { status } : {}),
      ...(unmatched === true ? { routeMatched: false } : {}),
    },
    channel,
  );
  if (pageStructureOwed && appliedRoutePath !== null) scheduleStructureReport();
}

/**
 * Whether the router's own route tree has no route for a path the editor
 * asked for: a document built before the page was added. Decided as the
 * router decides a page is not found (router-core 1.171.35,
 * matchRoutesInternal): its tree finds no route, or finds one only for the
 * start of the path and keeps the rest it could not match ("**"), unless
 * that route is an index. A route whose loader says not found is still a
 * route of the tree.
 *
 * False when the router cannot be asked, throws, or answers something
 * else than its tuple: nothing is known then, and nothing is said.
 */
function routeTreeLacksPath(router, pathname) {
  if (typeof router?.getMatchedRoutes !== "function") return false;
  let match;
  try {
    match = routeTreeMatch(router, pathname);
  } catch {
    return false;
  }
  const params = match.routeParams;
  if (typeof params !== "object" || params === null) return false;
  const found = match.foundRoute;
  if (!found) return true;
  return found.path !== "/" && Boolean(params["**"]);
}

/**
 * Loads the location the router committed when nothing else will.
 *
 * TanStack Router loads a navigation from a history listener that its
 * Transitioner subscribes once the React tree has committed; only with no
 * history listener at all does its commitLocation load by itself. The
 * bridge's own epoch listener is one, so on a Full Start page still
 * hydrating (Start hydrates inside a transition, and the bridge can be up
 * first) a navigate moves the address and nothing loads it: the page it
 * booted on stays on screen and the navigate never settles. Transitioner's
 * listener starts its load synchronously when the location is pushed, so a
 * router that is not loading right after the push and has not taken the
 * location up has no one to load it. Once this load has run, Transitioner
 * finds its location already current when it mounts and commits nothing.
 *
 * Taken up means the whole location, not its path: the frame boots on the
 * editor's query, and a set-route to the page it booted on pushes the same
 * path without it.
 */
function loadUnloadedCommittedLocation(router) {
  if (typeof router?.load !== "function" || router.state?.isLoading) return;
  if (routerTookUpCommittedLocation(router)) return;
  // The startup path under investigation: said once per load it starts.
  // Paths only: the frame's query carries the editor's session parameters.
  if (typeof traceFrame === "function") {
    traceFrame(
      "router load for committed location committed=" +
        committedFrameLocation(router).pathname +
        " routerAt=" +
        (router.state?.location?.pathname ?? "none"),
    );
  }
  void Promise.resolve(router.load()).catch(() => {});
}

/**
 * Whether the location the router last took up is the one its history has
 * committed: path, search and hash.
 *
 * Both are read as the router reads them (its parseLocation is what its
 * load takes up), so a search spelled differently but parsed the same is
 * one location. Matches reached for the committed path under another
 * spelling count only once the search and hash are the committed ones too:
 * matches loaded for the same path under a stale search are not this
 * location.
 */
function routerTookUpCommittedLocation(router) {
  const taken = router.state?.location;
  if (!taken) return false;
  const committed = committedFrameLocation(router);
  const raw = router.history?.location;
  let parsed = null;
  if (raw && typeof router.parseLocation === "function") {
    try {
      parsed = router.parseLocation(raw);
    } catch {
      parsed = null;
    }
  }
  const sameSearchAndHash = parsed
    ? parsed.searchStr === taken.searchStr && parsed.hash === taken.hash
    : (raw?.search ?? "") === (taken.searchStr ?? "") &&
      (raw?.hash ?? "") === (taken.hash ? "#" + taken.hash : "");
  if (!sameSearchAndHash) return false;
  return (
    taken.pathname === (parsed ? parsed.pathname : committed.pathname) ||
    matchesReachedPath(router, committed.pathname)
  );
}

function applyEditorRoute(message) {
  const currentEpoch = syncFrameNavigationEpoch();
  const isFrameFollow = message.navigationIntent === "frame-follow";
  const hasValidFollowEpoch =
    typeof message.followEpoch === "number" &&
    Number.isSafeInteger(message.followEpoch) &&
    message.followEpoch >= 0;
  if (
    !documentNavigation &&
    isFrameFollow &&
    (!hasValidFollowEpoch || message.followEpoch !== currentEpoch)
  ) {
    answerRouteRequest(
      message.routeRequestId,
      currentRoutePattern() ?? null,
      "superseded",
    );
    reportStructure();
    return;
  }
  // A real Theme owns its router, so the entry Morph generates hands it
  // over. Without one there is nothing to navigate and the page simply
  // stays where it is, which is better than reloading it out from under
  // an edit in progress.
  if (documentNavigation) {
    setAppliedRouteMark(message);
    applyDocumentRoute(message);
    return;
  }
  const router = window.__morphPreviewRouter;
  if (router) {
    inlineEditor.finish(true);
    selectedItem = null;
    hoveredItem = null;
    syncDragHandle();
    drawOverlays();
    if (routeTreeLacksPath(router, message.routePath ?? "/")) {
      // A document built before the page was added: its router has no route
      // for it yet. Navigating there anyway would show the not-found page at
      // the new page's address, and the in-place apply of the page's route
      // tree refuses a frame whose address is the page being changed, so
      // the add would cost a full preview recovery. The frame stays where
      // it is and says so; the editor asks again once the tree is applied.
      //
      // Decided before the page stand-in and the mount's route mark are
      // moved: the page on screen is still the one they name.
      reportStructure();
      const routePath = currentRoutePattern();
      if (routePath) {
        syncFrameNavigationEpoch();
        answerRouteRequest(message.routeRequestId, routePath, "applied", true);
      }
      return;
    }
    setAppliedRouteMark(message);
    // Reported again once the router has arrived: a report sent before
    // then names the route it left, which the editor now sets aside, and
    // a destination whose DOM happens to match the old one would give the
    // observer no mutation to report on.
    //
    // replace: the editor's move is already in the editor's own address. In
    // Full Start the editor and the frame share one browser history, so a
    // pushed frame entry would make the author's next Back pop only the
    // frame, leaving the editor's address where it was.
    const navigation = Promise.resolve(
      router.navigate({ to: message.routePath ?? "/", replace: true }),
    );
    loadUnloadedCommittedLocation(router);
    void navigation
      .catch(() => {})
      .then(() => reportStructure())
      .then(() => {
        // Only a route the router shows is an answer; a page with a
        // router never says null, which means it has none. A router that
        // cannot say whether its tree has the route asked for was
        // navigated anyway, and shows its not-found page under the root,
        // which reads as "/": the answer says where the page is.
        const routePath = currentRoutePattern();
        if (routePath) {
          syncFrameNavigationEpoch();
          appliedRoutePath = message.routePath ?? "/";
          answerRouteRequest(message.routeRequestId, routePath, "applied");
        }
      });
    // The page it lands on is a different set of elements entirely.
    window.setTimeout(() => {
      // The section command can arrive before this route commit when the iframe
      // is first loaded or rebuilt. Re-run the existing selection restore
      // after navigation so a page-root target is not lost just because
      // the root marker did not exist in the previous route.
      restoreSelectedSection();
      reportStructure();
    }, 0);
  } else {
    setAppliedRouteMark(message);
    // No router: this is the one page it shows, and its content is kept by
    // its own address, so it is already where any route puts it.
    answerRouteRequest(message.routeRequestId, null, "applied");
  }
}

/**
 * Starts a route change the frame is going to make: no page stand-in is
 * named until the route is applied, and the mount is marked with the route
 * asked for so a page row can select the page root.
 */
function setAppliedRouteMark(message) {
  appliedRoutePath = null;
  document
    .getElementById("root")
    ?.setAttribute("data-morph-route-path", message.routePath ?? "/");
}

function clearSelectionAttributes() {
  if (selectedItem?.element) {
    selectedItem.element.removeAttribute("data-storefront-editor-selected");
  }
}

function sendSelectionReport(item, undrawnWrite, sharedWrite) {
  if (!channel || !item?.sectionId) return;
  // A bridge that has not heard code-default-selection reports a proven
  // component default as the section it sits in: the whole report comes from
  // the section, so no field, path or descendant field leaks through.
  item = selectionForEditor(item, editorSupportsCodeDefault);
  if (typeof listSelectedCopy === "function") listSelectedCopy(item.element);
  const styleOf = (element) =>
    element ? selectionStyleSnapshot(window.getComputedStyle(element)) : null;

  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-select-section",
      sectionId: item.sectionId,
      componentType: item.type,
      kind: selectionKindOf(item),
      sourceLocation: item.element.dataset.morphLoc ?? null,
      sourceVersion: item.element.dataset.morphLocV ?? null,
      locatedAt: item.locatedAt ?? null,
      // The v2 identity only to an editor that said it reads it; the format,
      // not trust: Core verifies every identity itself.
      ...previewSourceIdentityReport(item.element, editorSupportsAstroIdentity),
      nodeId:
        item.element.getAttribute("data-morph-node") ||
        item.element.dataset.morphNode ||
        undefined,
      elementKey: item.elementKey,
      fieldKey: item.fieldKey,
      // A container that holds editable children is selected as the
      // container, not as a field: offering both would let one edit write
      // over the other.
      field:
        item.descendantFields.length > 0
          ? null
          : (item.fieldKey ?? item.elementKey),
      descendantFields: item.descendantFields,
      itemId: item.itemId,
      contentUnavailable: item.contentUnavailable,
      bindingState: item.bindingState,
      ...selectionMetadata(item),
      styleRevision: latestBridgeStyleRevision || Number(
        document.documentElement.dataset.storefrontStyleRevision ?? 0,
      ),
      selectionRevision,
      className: item.element.getAttribute("class") ?? "",
      // What a text of its own may have come from: hints for the editor,
      // which reads the source itself.
      ...(typeof elementRenderPath === "function"
        ? {
            renderPath: elementRenderPath(item.element),
            ...pageLanguage(item.element),
            ownText: elementOwnText(item.element),
            ...(undrawnWrite === undefined ? {} : { undrawnWrite }),
            ...(sharedWrite ? { sharedWrite } : {}),
            contents: elementContents(item.element, contentPlaces),
          }
        : {}),
      isSection: item.element === item.section,
      inspectorOverride: item.element.dataset.morphInspector ?? null,
      computedStyle: styleOf(item.element),
      parentComputedStyle: styleOf(item.element.parentElement ?? item.element),
      sectionComputedStyle: styleOf(item.section ?? item.element),
      ...(/\\.(?:astro|[jt]sx):/.test(item.element.dataset.morphLoc ?? "")
        ? { styleRules: appliedStyleRules(item.element) }
        : {}),
      // Where it sits in this document, which only this side can measure: the
      // editor holds a cross-origin frame, rendered at full height inside a
      // canvas that pans by transform, so it has neither the element nor a
      // scroll position to read.
      documentRect: (() => {
        const rect = item.element.getBoundingClientRect();
        return {
          top: typeof viewportDocumentTop === "function"
            ? viewportDocumentTop(rect.top)
            : rect.top + window.scrollY,
          height: rect.height,
        };
      })(),
    },
    channel,
  );
}

function restoreSelectedSection() {
  clearSelectionAttributes();
  if (selectionEnabled && selectedSectionId) {
    const sectionEl = document.querySelector(
      previewSectionSelector(selectedSectionId),
    );
    if (sectionEl) {
      selectedItem = resolveSelectable(sectionEl);
      if (selectedItem?.element) {
        selectedItem.element.setAttribute(
          "data-storefront-editor-selected",
          "true",
        );
      }
    } else {
      selectedItem = null;
    }
  } else {
    selectedItem = null;
  }
  selectionStylePreview.clear();
  syncDragHandle();
  drawOverlays();
}

function restoreSelectedTarget(target) {
  const previousTarget = lastRestoreTarget;
  const targetChanged =
    !previousTarget ||
    previousTarget.sectionId !== target.sectionId ||
    previousTarget.sourceLocation !== target.sourceLocation ||
    previousTarget.nodeId !== target.nodeId ||
    previousTarget.fieldPath !== target.fieldPath ||
    previousTarget.elementKey !== target.elementKey ||
    previousTarget.fieldKey !== target.fieldKey ||
    previousTarget.isSection !== target.isSection;
  if (targetChanged) selectionStylePreview.clear();
  lastRestoreTarget = target;
  clearSelectionAttributes();
  selectedSectionId = target.sectionId;

  const section = document.querySelector(
    previewSectionSelector(target.sectionId),
  );
  if (
    !section &&
    target.sectionId === appliedRoutePath &&
    selectedItem?.sectionId === target.sectionId &&
    selectedItem.element?.isConnected &&
    // Everything on such a page has the route as its section: only the place
    // in the source, now or when it was selected, says it is the same element.
    (!target.sourceLocation ||
      selectedItem.sourceLocation === target.sourceLocation ||
      selectedItem.element.dataset.morphLoc === target.sourceLocation)
  ) {
    selectedItem.element.setAttribute("data-storefront-editor-selected", "true");
    syncDragHandle();
    drawOverlays();
    return;
  }
  if (!section && target.sectionId === appliedRoutePath) {
    const restoredPageElement = findPreviewSelectionRestoreElement(
      document.documentElement,
      target,
      selectedItem?.element,
    );
    const restoredPageItem = restoredPageElement
      ? resolvePageStandIn(restoredPageElement, {
          routePath: target.sectionId,
          owns: isEditorNode,
        })
      : null;
    if (restoredPageItem) {
      selectedItem = {
        ...restoredPageItem,
        fieldPath: target.fieldPath ?? restoredPageItem.fieldPath,
        fieldKey: target.fieldKey ?? restoredPageItem.fieldKey,
      };
      selectedItem.element.setAttribute(
        "data-storefront-editor-selected",
        "true",
      );
      syncDragHandle();
      drawOverlays();
      return;
    }
  }
  if (!section) {
    // An element of the Theme's own source is known by its place alone. One
    // drawn for each item of a list keeps the copy selected before, if it is
    // still here.
    const located =
      target.sectionId.startsWith(PREVIEW_SOURCE_SECTION_PREFIX) &&
      target.sourceLocation
        ? selectedItem?.element?.isConnected &&
          selectedItem.element.dataset.morphLoc === target.sourceLocation
          ? selectedItem.element
          : restoreAstroCopy(
              document.querySelectorAll('[data-morph-loc="' + CSS.escape(target.sourceLocation) + '"]'),
              selectedItem?.element,
            )
        : null;
    selectedItem = located ? resolveSelectable(located) : null;
    selectedItem?.element?.setAttribute(
      "data-storefront-editor-selected",
      "true",
    );
    syncDragHandle();
    drawOverlays();
    return;
  }

  const retainedElement = selectedItem?.element ?? null;
  const nextElement = resolvePreviewSelectionRestoreElement(
    section,
    target,
    retainedElement,
  );
  selectedItem = resolveSelectable(nextElement);
  if (selectedItem) {
    selectedItem = {
      ...selectedItem,
      fieldPath: target.fieldPath ?? selectedItem.fieldPath,
      fieldKey: target.fieldKey ?? selectedItem.fieldKey,
    };
    if (selectedItem.element) {
      selectedItem.element.setAttribute(
        "data-storefront-editor-selected",
        "true",
      );
    }
  }
  syncDragHandle();
  drawOverlays();
}

/**
 * What a click, a double click or the pointer is on: a section's element, or
 * else a field a Theme component renders outside every section, named for
 * the page (\`resolvePageStandIn\`). The editor decides what that may edit.
 */
function selectableAt(target) {
  // What a package's component drew stands where the Theme uses it.
  if (typeof markComponentUsesAround === "function") {
    markComponentUsesAround(target);
  }
  const item = resolveSelectable(target);
  if (item?.sectionId) return item;
  return resolvePageStandIn(target, {
    routePath: appliedRoutePath,
    owns: isEditorNode,
  });
}

function domElementMatchesTarget(element, targetKey, sourceLocation) {
  if (element.dataset.morphNode === targetKey) return true;
  if (element.dataset.morphElement === targetKey) return true;
  return Boolean(sourceLocation) && element.dataset.morphLoc === sourceLocation;
}

/**
 * Describes what was clicked, in the shape the editor's Inspector reads.
 *
 * Assembled from the same resolution the compatibility renderer uses, so a
 * click lands on the same element and offers the same fields whichever
 * preview the author happens to be looking at.
 */
function reportSelection(target) {
  if (!channel) return;
  const item = selectableAt(target);
  if (!item?.sectionId) return;
  // L1.5a (docs/astro-theme-plan.md 3.6.2.3): an island's own elements
  // carry no location, so a click inside one selects the located element
  // around it. Said on the canvas label and in the report, so it is never
  // taken for the element that was clicked.
  if (
    item.sectionId.startsWith(PREVIEW_SOURCE_SECTION_PREFIX) &&
    target instanceof Element &&
    target.closest("astro-island") &&
    !item.element.closest("astro-island")
  ) {
    item.locatedAt = "enclosing";
    item.label = \`\${item.label} · enclosing element (island not located)\`;
  }
  selectionRevision += 1;
  clearSelectionAttributes();
  selectionStylePreview.clear();
  selectedItem = item;
  selectedSectionId = item.sectionId;
  // Something may be edited now: what to compare its page with afterwards.
  if (typeof keepServedPage === "function") keepServedPage();
  lastRestoreTarget = {
    sectionId: item.sectionId,
    sourceLocation: item.element.dataset.morphLoc ?? undefined,
    nodeId: item.element.dataset.morphNode || undefined,
    elementKey: item.elementKey || undefined,
    fieldKey: item.fieldKey || undefined,
    fieldPath: item.fieldPath || undefined,
    itemId: item.itemId || undefined,
    isSection: item.element === item.section,
  };
  if (selectedItem.element) {
    selectedItem.element.setAttribute("data-storefront-editor-selected", "true");
  }
  syncDragHandle();
  drawOverlays();
  sendSelectionReport(selectedItem);
}

let gesture = null;

/**
 * The Theme source revision the editor is waiting to see rendered.
 *
 * Confirmed only once Vite says the page has actually taken the update, never
 * on receiving the message. Morph writes the files into the container and the
 * page updates itself; saying "applied" any earlier would be reporting
 * someone else's work as done.
 */
let pendingStyleRevision = null;
let latestBridgeStyleRevision = 0;
let previewHmrCursor = 0;
/**
 * The relay's count of written files, as of the last revision answered: those
 * no page uses, and those one may show.
 */
let previewHmrWrites = { unaffected: 0, affecting: 0 };
function previewHmrWritesOf(value) {
  return {
    unaffected: value?.unaffected ?? 0,
    affecting: value?.affecting ?? 0,
  };
}
/**
 * What a revision took but did not answer for, a newer one being asked for
 * by then: how far the relay's count was, and how many revisions did so.
 * Files saved one right after the other are all in the first one's read, and
 * the last one's then finds nothing left to take.
 */
let takenForNewerRevision = null;
function leaveToNewerRevision(writes) {
  takenForNewerRevision = {
    affecting: writes.affecting,
    revisions: (takenForNewerRevision?.revisions ?? 0) + 1,
  };
}
let previewHmrApplyQueue = Promise.resolve();
/**
 * Set once Vite's client reports a hot update it could not import. The page's
 * first script reloads the document on the same event, so from then on this
 * document confirms no revision as applied.
 */
let reloadingAfterFailedHotUpdate = false;
const prunedFixedPagePaths = new Set();
const previewHmrCursorReady = fetch(
  "/__morph-theme-preview__/_morph/hmr?cursor=1",
  { cache: "no-store" },
)
  .then((response) => (response.ok ? response.json() : null))
  .then((value) => {
    if (Number.isSafeInteger(value?.sequence) && value.sequence >= 0) {
      previewHmrCursor = value.sequence;
    }
    previewHmrWrites = previewHmrWritesOf(value);
  })
  .catch(() => {});

/**
 * Takes the updates of files written after the server was asked for this
 * document and before its script ran. Each was sent to the document that was
 * leaving, and the editor's first sync finds the files as written and has
 * nothing to send, so the page would go on showing the source before them.
 * Only for pages that navigate as documents: a client page loads its modules
 * after its HTML, as they are by then.
 */
async function applyWritesSinceServed(served) {
  await previewHmrCursorReady;
  if (!served || previewHmrWrites.affecting <= served.affecting) return;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await fetch(
      "/__morph-theme-preview__/_morph/hmr?cursor=1&after=" + served.sequence,
      { cache: "no-store" },
    );
    const value = response.ok ? await response.json() : null;
    const entries = Array.isArray(value?.entries) ? value.entries : [];
    const applyPayload = globalThis.__morphApplyViteHmrPayload;
    if (entries.length > 0 && typeof applyPayload === "function") {
      console.info("[preview-hmr] outcome=written-while-loading entries=" + entries.length);
      for (const entry of entries) {
        previewHmrCursor = Math.max(previewHmrCursor, entry.sequence);
        await applyPayload(entry.payload);
      }
      previewHmrWrites = previewHmrWritesOf(value);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function fixedPageHmrPayload(payload, routeFile, prunedPaths) {
  if (payload.type === "full-reload") return payload.path === "*";
  const routeTree = "/src/routeTree.gen.ts";
  const allowed = (path) =>
    path === routeFile ||
    path === routeFile + "?tsr-split=component" ||
    path === routeTree;
  if (payload.type === "prune") {
    return (
      Array.isArray(payload.paths) &&
      payload.paths.every((path) => allowed(path) || Boolean(prunedPaths?.has(path)))
    );
  }
  return payload.type === "update" && Array.isArray(payload.updates) &&
    payload.updates.every((update) =>
      (update.type === "js-update" || update.type === "css-update") &&
      ((allowed(update.path) && allowed(update.acceptedPath)) ||
        (update.path === "/src/styles/global.css" &&
          update.acceptedPath === "/src/styles/global.css") ||
        (update.path === "/src/morph/preview-content.ts" &&
          update.acceptedPath === "/src/morph/preview-content-snapshot.ts"))
    );
}

async function applyFixedPageRouteTree(fixedPage, styleRevision) {
  const router = window.__morphPreviewRouter;
  if (
    documentNavigation ||
    !router ||
    typeof router.update !== "function" ||
    !router.routesByPath ||
    inlineEditor.editingElement() ||
    location.pathname === fixedPage.routePath
  ) {
    throw new Error("PREVIEW_ROUTE_TREE_UNAVAILABLE");
  }
  const before = Object.keys(router.routesByPath).sort();
  const exists = before.includes(fixedPage.routePath);
  if (exists === fixedPage.added) throw new Error("PREVIEW_ROUTE_TREE_ALREADY_CHANGED");
  const expected = fixedPage.added
    ? [...before, fixedPage.routePath].sort()
    : before.filter((path) => path !== fixedPage.routePath);
  const path = "/src/routeTree.gen.ts?t=" + Date.now();
  const { routeTree } = await import(/* @vite-ignore */ path);
  if (pendingStyleRevision !== styleRevision || !routeTree) {
    throw new Error("PREVIEW_ROUTE_TREE_SUPERSEDED");
  }
  router.update({ routeTree });
  const actual = Object.keys(router.routesByPath).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error("PREVIEW_ROUTE_TREE_MISMATCH");
  }
}

function fixedPageHmrRefusal(entries, fixedPage, styleRevision) {
  if (pendingStyleRevision !== styleRevision) return "superseded-revision";
  const routeFile = "/src/routes" + fixedPage.routePath + ".tsx";
  for (const [index, entry] of entries.entries()) {
    if (entry?.sequence !== previewHmrCursor + index + 1) return "sequence-gap";
    if (!entry.payload || !fixedPageHmrPayload(entry.payload, routeFile, prunedFixedPagePaths)) {
      return "unrecognised-payload";
    }
  }
  return entries.some((entry) => entry.payload.type === "full-reload")
    ? null
    : "no-reload-marker";
}

function fixedPageModuleUpdates(entries) {
  const cssPath = "/src/styles/global.css";
  const contentPath = "/src/morph/preview-content.ts";
  const snapshotPath = "/src/morph/preview-content-snapshot.ts";
  const prunePayloads = entries
    .filter(({ payload }) => payload.type === "prune")
    .map(({ payload }) => payload);
  const payloads = entries.filter(({ payload }) => payload.type === "update");
  const css = payloads.flatMap(({ payload }) =>
    payload.updates.filter((update) => update.path === cssPath),
  );
  const content = payloads.flatMap(({ payload }) =>
    payload.updates.filter((update) => update.path === contentPath),
  );
  // A generated CSS module or content snapshot replaces the entire module.
  // Earlier versions in this verified route batch add only round trips.
  // Preserve unusual Vite update modes and combine standard updates when safe.
  const canCoalesceCss = css.every((update) =>
    update.type === "js-update" &&
    update.acceptedPath === cssPath &&
    !update.explicitImportRequired &&
    !update.isWithinCircularImport
  );
  const canCoalesceContent = content.every((update) =>
    update.type === "js-update" &&
    update.acceptedPath === snapshotPath &&
    !update.explicitImportRequired &&
    !update.isWithinCircularImport
  );
  const finalCss = canCoalesceCss ? css.at(-1) : null;
  const finalContent = canCoalesceContent ? content.at(-1) : null;
  if (canCoalesceCss && canCoalesceContent) {
    const updates = [
      ...(finalContent ? [finalContent] : []),
      ...(finalCss ? [finalCss] : []),
    ];
    return {
      prunePayloads,
      updatePayloads: updates.length ? [{ type: "update", updates }] : [],
    };
  }
  const updatePayloads = payloads.flatMap(({ payload }) => {
    const updates = payload.updates.filter((update) =>
      (update.path === contentPath && (!canCoalesceContent || update === finalContent)) ||
      (update.path === cssPath && (!canCoalesceCss || update === finalCss))
    );
    return updates.length ? [{ ...payload, updates }] : [];
  });
  return { prunePayloads, updatePayloads };
}

/**
 * An apply's error for a log line: its name and message on one line of
 * printable ASCII, at most 200 characters. An address in it keeps only its
 * path from /src/ on, without host, served path, query or fragment: those
 * can carry the preview's session.
 */
function describePreviewApplyError(err) {
  const name = typeof err?.name === "string" && err.name ? err.name : "Error";
  const message = typeof err?.message === "string" ? err.message : String(err);
  const text = (name + ": " + message)
    .replace(/https?:[/][/][^ '")]+/g, (address) => {
      const source = address.indexOf("/src/");
      return "<url>" + (source < 0 ? "" : address.slice(source).split(/[?#]/)[0]);
    })
    .replace(/[?][^ '")]*/g, "")
    .replace(/[^ -~]+/g, " ");
  return text.length > 200 ? text.slice(0, 200) + "..." : text;
}

/**
 * Updates what imports a module that took an update but cannot show it, as
 * Vite's server answers it. In turn with the written files' updates, which
 * the module's own came with.
 */
async function updateImportersOf(invalidation) {
  const response = await fetch("/__morph-theme-preview__/_morph/hmr", {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(invalidation),
  });
  if (!response.ok) throw new Error("PREVIEW_HMR_INVALIDATE_FAILED status=" + response.status);
  const value = await response.json();
  const payloads = Array.isArray(value?.payloads) ? value.payloads : [];
  const applyPayload = globalThis.__morphApplyViteHmrPayload;
  if (typeof applyPayload !== "function") return;
  for (const payload of payloads) {
    if (payload?.type === "full-reload" && documentNavigation && (await patchServedPage([payload]))) {
      continue;
    }
    await applyPayload(payload);
  }
}

function applyWrittenThemeRevision(styleRevision, fixedPage) {
  let stage = "read-hmr";
  previewHmrApplyQueue = previewHmrApplyQueue.then(async () => {
    await previewHmrCursorReady;
    const applyStartedAt = performance.now();
    let response = null;
    let fetchFailure = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await fetch(
          "/__morph-theme-preview__/_morph/hmr?after=" + previewHmrCursor,
          { cache: "no-store" },
        );
        if (response.ok) break;
        fetchFailure = "status=" + response.status;
      } catch (err) {
        fetchFailure = "cause=" + describePreviewApplyError(err);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!response || !response.ok) {
      throw new Error("PREVIEW_HMR_FETCH_FAILED " + fetchFailure);
    }
    const value = await response.json();
    const hmrFetchMs = Math.round(performance.now() - applyStartedAt);
    const entries = Array.isArray(value?.entries) ? value.entries : [];
    const writes = previewHmrWritesOf(value);
    // Vite saw the write and no page uses the file (a README, a migration):
    // it has nothing to send, and what the page shows is current. Not so when
    // a file a page may show was written too and nothing came for it.
    const onlyUnusedFiles =
      entries.length === 0 &&
      writes.unaffected > previewHmrWrites.unaffected &&
      writes.affecting === previewHmrWrites.affecting;
    // Everything written was taken with an earlier revision, which left the
    // answer to this one. Each of them wrote a file, so were there not one
    // more than they are, this one's was not seen.
    const takenEarlier =
      entries.length === 0 &&
      takenForNewerRevision !== null &&
      writes.affecting === takenForNewerRevision.affecting &&
      writes.affecting + writes.unaffected -
        previewHmrWrites.affecting - previewHmrWrites.unaffected >
        takenForNewerRevision.revisions;
    if ((onlyUnusedFiles || takenEarlier) && !fixedPage) {
      // Superseded: its files are left for the newer revision to answer for.
      if (pendingStyleRevision === styleRevision) {
        previewHmrWrites = writes;
        takenForNewerRevision = null;
        acknowledgePendingStyleRevision();
      }
      return;
    }
    const applyPayload = globalThis.__morphApplyViteHmrPayload;
    if (typeof applyPayload !== "function" || entries.length === 0) {
      throw new Error(
        "PREVIEW_HMR_PAYLOAD_MISSING entries=" + entries.length +
        " handler=" + typeof applyPayload,
      );
    }
    const refusal = fixedPage && fixedPageHmrRefusal(entries, fixedPage, styleRevision);
    if (fixedPage && !refusal) {
      const { prunePayloads, updatePayloads } = fixedPageModuleUpdates(entries);
      stage = "apply-modules";
      for (const payload of prunePayloads) {
        await applyPayload(payload);
      }
      // The editor can ask for a newer revision while a prune is awaited.
      // This one's route tree is then no longer wanted; the newer revision
      // reads the same journal entries again and decides for itself.
      if (pendingStyleRevision !== styleRevision) {
        stage = "superseded";
        throw new Error("PREVIEW_ROUTE_TREE_SUPERSEDED");
      }
      stage = "apply-route-tree";
      let routeTreeMs = 0;
      let moduleUpdatesMs = 0;
      await Promise.all([
        (async () => {
          const startedAt = performance.now();
          await applyFixedPageRouteTree(fixedPage, styleRevision);
          routeTreeMs = Math.round(performance.now() - startedAt);
        })(),
        (async () => {
          const startedAt = performance.now();
          for (const payload of updatePayloads) {
            await applyPayload(payload);
          }
          moduleUpdatesMs = Math.round(performance.now() - startedAt);
        })().catch((err) => {
          stage = "apply-modules";
          throw err;
        }),
      ]);
      const prunedHere = new Set();
      for (const payload of prunePayloads) {
        for (const path of payload.paths) {
          prunedFixedPagePaths.delete(path);
          prunedHere.add(path);
        }
      }
      const ownRouteFile = "/src/routes" + fixedPage.routePath + ".tsx";
      for (const path of [ownRouteFile, ownRouteFile + "?tsr-split=component"]) {
        // A deleted page's module is pruned when Vite builds the tree
        // without it, which can already be in this batch. One taken here is
        // not owed again; the other is still let through once, later.
        if (fixedPage.added || prunedHere.has(path)) {
          prunedFixedPagePaths.delete(path);
        } else {
          prunedFixedPagePaths.add(path);
        }
      }
      previewHmrCursor = entries.at(-1).sequence;
      // The tree and the modules are in, so the journal position moves on.
      // But the acknowledgement below answers for whichever revision is
      // pending: one that arrived while the module updates were awaited has
      // its own apply queued, and is not answered from here.
      if (pendingStyleRevision !== styleRevision) {
        console.info(
          "[preview-fixed-route] outcome=superseded revision=" + styleRevision +
          " stage=acknowledge",
        );
        leaveToNewerRevision(writes);
        return;
      }
      previewHmrWrites = writes;
      takenForNewerRevision = null;
      // After a failed module import nothing was applied: the acknowledgement
      // logs that outcome instead.
      if (!reloadingAfterFailedHotUpdate) {
        const totalApplyMs = Math.round(performance.now() - applyStartedAt);
        console.info(
          "[preview-fixed-route] outcome=applied revision=" + styleRevision +
          " hmrFetchMs=" + hmrFetchMs +
          " routeTreeMs=" + routeTreeMs +
          " moduleUpdatesMs=" + moduleUpdatesMs +
          " totalApplyMs=" + totalApplyMs +
          // Trace point: the frame's router has the new tree and can navigate.
          " appliedAt=" + Date.now(),
        );
      }
      acknowledgePendingStyleRevision(true);
      return;
    }
    if (refusal) {
      console.info(
        "[preview-fixed-route] outcome=fallback revision=" + styleRevision +
        " reason=" + refusal + " entries=" + entries.length,
      );
    }
    stage = "apply-native-hmr";
    const reloads = [];
    for (const entry of entries) {
      if (
        !Number.isSafeInteger(entry?.sequence) ||
        entry.sequence <= previewHmrCursor ||
        !entry.payload ||
        typeof entry.payload !== "object"
      ) {
        continue;
      }
      previewHmrCursor = entry.sequence;
      if (entry.payload.type === "prune" && Array.isArray(entry.payload.paths)) {
        for (const path of entry.payload.paths) prunedFixedPagePaths.delete(path);
      }
      if (entry.payload.type === "full-reload" && documentNavigation) {
        reloads.push(entry.payload);
        continue;
      }
      await applyPayload(entry.payload);
    }
    if (reloads.length > 0 && !(await patchServedPage(reloads))) {
      await applyPayload(reloads.at(-1));
    }
    if (pendingStyleRevision === styleRevision) {
      previewHmrWrites = writes;
      takenForNewerRevision = null;
      acknowledgePendingStyleRevision();
    } else {
      leaveToNewerRevision(writes);
    }
  }).catch((err) => {
    if (fixedPage) {
      // The first error of the apply, beside the stage it stopped at. What
      // the editor is told, and how it recovers, is unchanged.
      console.info(
        "[preview-fixed-route] outcome=failed revision=" + styleRevision +
        " stage=" + stage +
        " error=" + describePreviewApplyError(err),
      );
    }
    if (pendingStyleRevision !== styleRevision || !channel) return;
    pendingStyleRevision = null;
    postPreviewToEditorMessage(
      { type: "morph:storefront-preview-theme-files-failed", styleRevision },
      channel,
    );
  });
}

function acknowledgePendingStyleRevision(fixedPageApplied = false) {
  if (pendingStyleRevision === null || !channel) return;
  // A module of this update failed to import: Vite gave up on it but still
  // finished the update, and the page is reloading. Nothing here was applied;
  // the document that loads next answers through its own handshake.
  if (reloadingAfterFailedHotUpdate) {
    console.info(
      "[preview-hmr] outcome=failed-hot-import revision=" + pendingStyleRevision,
    );
    return;
  }
  const styleRevision = pendingStyleRevision;
  pendingStyleRevision = null;
  postPreviewToEditorMessage(
    {
      type: "morph:storefront-preview-theme-files-applied",
      styleRevision,
      ...(fixedPageApplied === true ? { fixedPageApplied: true } : {}),
    },
    channel,
  );
  reportStructure();
  if (lastRestoreTarget) {
    restoreSelectedTarget(lastRestoreTarget);
    if (selectedItem?.element && selectionStylePreview.hasPending()) {
      selectionStylePreview.carryTo(selectedItem.element);
    }
    scheduleSelectedTargetReport();
  }
}

/** Coalesces a React commit into one structure snapshot on the next frame. */
let structureReportFrame = null;

function scheduleStructureReport() {
  if (!channel || structureReportFrame !== null) return;
  structureReportFrame = window.requestAnimationFrame(() => {
    structureReportFrame = null;
    reportStructure();
  });
}

/**
 * Re-resolves the selected DOM node after React commits a Fast Refresh update.
 *
 * Vite's afterUpdate signal means the module update was accepted; React may
 * commit its class/text changes immediately afterward. Reading the selection
 * only in the acknowledgement handler can therefore send the Inspector the
 * previous className and computed style forever. A frame plus the DOM observer
 * below makes the rendered React tree the point at which the fresh descriptor
 * is reported.
 */
let selectionReportFrame = null;

function scheduleSelectedTargetReport() {
  if (
    !channel ||
    !selectionEnabled ||
    !lastRestoreTarget ||
    selectionReportFrame !== null
  ) {
    return;
  }
  selectionReportFrame = window.requestAnimationFrame(() => {
    selectionReportFrame = null;
    if (!selectionEnabled || !lastRestoreTarget) return;
    restoreSelectedTarget(lastRestoreTarget);
    // Reported once the page has its styles again.
    if (stylesheets.isWaiting()) return;
    if (selectedItem?.sectionId) sendSelectionReport(selectedItem);
  });
}

/**
 * How many times selection has moved, counting both sides.
 *
 * The editor discards an answer older than the request it last made, so an
 * answer that carries nothing is read as the oldest possible and thrown away.
 * Enabling the tool is itself a request, which is why a click that followed it
 * selected nothing at all until this was echoed back.
 */
let selectionRevision = 0;

// Fired synchronously from the patched Vite client's warnFailedUpdate, before
// Vite resolves the update it gave up on, for circular and ordinary imports
// alike (theme-preview-dev-server). The page's first script reloads on it.
window.addEventListener("${THEME_PREVIEW_HMR_INVALIDATED_EVENT}", (event) => {
  previewHmrApplyQueue = previewHmrApplyQueue
    .then(() => updateImportersOf(event.detail))
    .catch((err) => {
      console.info("[preview-hmr] outcome=importers-not-updated error=" + describePreviewApplyError(err));
    });
});
window.addEventListener("${THEME_PREVIEW_HMR_FAILED_EVENT}", () => {
  reloadingAfterFailedHotUpdate = true;
});

/**
 * The answer to the editor's liveness ping. While this document is waiting
 * on the reload a failed hot import began, it says so: the document still
 * answers but confirms nothing, and if the reload never commits only the
 * editor can tell, by how long the mark lasts. Otherwise the answer is what
 * it always was, with no field added.
 */
function previewPong(heartbeatId) {
  return reloadingAfterFailedHotUpdate
    ? { type: "morph:storefront-preview-pong", heartbeatId, reloading: true }
    : { type: "morph:storefront-preview-pong", heartbeatId };
}

if (import.meta.hot) {
  // afterUpdate names one Vite payload, not the whole written revision. A
  // CSS-only payload can finish while its following component is importing.
  // The HTTP application queue above acknowledges only after every payload
  // in its response has completed, and only for the still-pending revision.
  import.meta.hot.on("vite:beforeFullReload", () => {
    if (pendingStyleRevision !== null) {
      console.info("[preview-hmr] outcome=native-reload revision=" + pendingStyleRevision);
    }
  });
  import.meta.hot.on("vite:error", () => {
    if (pendingStyleRevision === null || !channel) return;
    const styleRevision = pendingStyleRevision;
    pendingStyleRevision = null;
    postPreviewToEditorMessage(
      { type: "morph:storefront-preview-theme-files-failed", styleRevision },
      channel,
    );
  });
}

/** The sibling of the dragged element that a pointer is currently over. */
function dropTargetUnder(target) {
  if (!gesture || !(target instanceof HTMLElement)) return null;
  let candidate = target;
  while (candidate && candidate.parentElement !== gesture.parent) {
    candidate = candidate.parentElement;
  }
  if (!candidate || candidate === gesture.dragged) return null;
  const identity = reorderIdentity(candidate);
  if (!identity || !isCompatibleReorderTarget(identity, gesture)) return null;
  return { element: candidate, identity };
}

function endGesture() {
  gesture = null;
  document.documentElement.removeAttribute(
    "data-storefront-editor-reordering",
  );
  drawOverlays();
}

// Which dev server served this page, from the page's own responses: the one
// that answered its document and module requests, not whichever answers the
// next request. The editor compares it with the server its syncs reach.
function servedInstanceReport() {
  try {
    const timings = [
      ...performance.getEntriesByType("navigation"),
      ...performance.getEntriesByType("resource"),
    ].map((entry) => ({
      kind:
        entry.entryType === "navigation"
          ? "navigation"
          : entry.initiatorType === "script"
            ? "script"
            : "other",
      sameOrigin: entry.name.startsWith(location.origin + "/"),
      transferSize: Number(entry.transferSize) || 0,
      instance:
        (entry.serverTiming || []).find(
          (timing) => timing.name === PREVIEW_SERVED_INSTANCE_TIMING,
        )?.description || null,
    }));
    return previewServedInstanceFromEntries(timings);
  } catch {
    return null;
  }
}

// How far the update relay was when the server was asked for this document.
function servedWritesReport() {
  try {
    return previewServedWritesFromEntries(
      performance.getEntriesByType("navigation").map((entry) => ({
        kind: "navigation",
        writes:
          (entry.serverTiming || []).find(
            (timing) => timing.name === PREVIEW_SERVED_WRITES_TIMING,
          )?.description || null,
      })),
    );
  } catch {
    return null;
  }
}

if (documentNavigation) {
  previewHmrApplyQueue = applyWritesSinceServed(servedWritesReport()).catch(() => {});
}

/**
 * This page as the server last sent it: what the page it sends after a write
 * is compared with (\`planServedPagePatch\`), so a server-rendered page is
 * brought up to date instead of loaded again. Read once something is
 * selected, and thrown away unless it is surely the page that is shown.
 */
let servedPage = null;
let servedPageRead = null;
/** The content stamp of the page patched in; undefined until one was. */
let patchedContentStamp;
const ASTRO_SCRIPT = /[?&]astro&type=script/;

async function readServedPage(withScripts) {
  const response = await fetch(location.href, {
    cache: "no-store",
    headers: { accept: "text/html" },
  });
  if (
    !response.ok ||
    response.redirected ||
    !(response.headers.get("content-type") || "").includes("text/html")
  ) {
    return null;
  }
  const timing = response.headers.get("server-timing") || "";
  const stamp = (name) =>
    new RegExp("(?:^|,) *" + name + ';desc="?([^",;]+)').exec(timing)?.[1] ?? null;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const scripts = withScripts ? await readAstroScripts(page) : null;
  return {
    page,
    scripts,
    instance: stamp(PREVIEW_SERVED_INSTANCE_TIMING),
    content: stamp(PREVIEW_SERVED_CONTENT_TIMING),
  };
}

/** What the page's own scripts say. Their address stays when they change. */
async function readAstroScripts(page) {
  const addresses = [...page.querySelectorAll("script[src]")]
    .map((script) => script.getAttribute("src"))
    .filter((address) => ASTRO_SCRIPT.test(address));
  const texts = await Promise.all(
    addresses.map(async (address) => {
      const response = await fetch(address, { cache: "no-store" });
      return response.ok
        ? (await response.text()).replace(/\\/\\/# sourceMappingURL=.*/g, "")
        : "";
    }),
  );
  return JSON.stringify([addresses, texts]);
}

function keepServedPage() {
  if (!documentNavigation || servedPage || servedPageRead) return;
  servedPageRead = (async () => {
    await previewHmrApplyQueue;
    const shown = previewHmrWrites.affecting;
    const read = await readServedPage(true);
    const response = await fetch(
      "/__morph-theme-preview__/_morph/hmr?cursor=1",
      { cache: "no-store" },
    );
    // Written to meanwhile: it may say what this page does not show yet.
    const now = response.ok ? previewHmrWritesOf(await response.json()) : null;
    if (
      read &&
      now?.affecting === shown &&
      previewHmrWrites.affecting === shown
    ) {
      servedPage = read;
    }
  })()
    .catch(() => {})
    .finally(() => {
      servedPageRead = null;
    });
}

/**
 * Brings this document up to date with what was written. False when that is
 * not possible, and the document is then loaded again, as Vite asked.
 */
async function patchServedPage(reloads) {
  try {
    await servedPageRead;
    const before = servedPage;
    if (!before) return false;
    // Code the browser runs changed: only loading it again runs it.
    const triggers = reloads.flatMap(({ triggeredBy }) =>
      triggeredBy ? [triggeredBy] : [],
    );
    if (triggers.some((file) => !/\\.(?:astro|mdx?|html)$/.test(file))) {
      return false;
    }
    const after = await readServedPage(true);
    if (
      !after ||
      after.instance !== before.instance ||
      after.scripts !== before.scripts
    ) {
      return false;
    }
    const apply = planServedPagePatch(before.page, after.page, document);
    if (!apply) return false;
    apply();
    servedPage = after;
    typedTexts.served(after.page);
    patchedContentStamp = after.content;
    console.info("[preview-hmr] outcome=patched-in-place");
    return true;
  } catch (err) {
    console.info(
      "[preview-hmr] outcome=patch-failed error=" + describePreviewApplyError(err),
    );
    return false;
  }
}

// Which content snapshot this document was rendered from (option B): the
// \`morph-content\` stamp of its own navigation response, which the Astro
// preview's Worker fixes before the page renders. Read, never trusted: the
// editor accepts a basis ack only when it equals what Core confirmed.
function servedContentReport() {
  try {
    if (typeof patchedContentStamp !== "undefined") {
      return previewServedContentFromEntries([
        { kind: "navigation", content: patchedContentStamp },
      ]);
    }
    return previewServedContentFromEntries(
      performance.getEntriesByType("navigation").map((entry) => ({
        kind: "navigation",
        content:
          (entry.serverTiming || []).find(
            (timing) => timing.name === PREVIEW_SERVED_CONTENT_TIMING,
          )?.description || null,
      })),
    );
  } catch {
    return null;
  }
}

/**
 * What a ready names (option B): a page that navigates as documents also
 * answers basis tokens (\`confirm-section-basis\`). Every other page names
 * exactly BRIDGE_CAPABILITIES, as before. A function, declared outside the
 * routing code that tests run on its own.
 */
function readyCapabilities() {
  return documentNavigation
    ? [...BRIDGE_CAPABILITIES, "astro-basis-ack-v1"]
    : BRIDGE_CAPABILITIES;
}

/** The stamp a ready names: only from a page that navigates as documents. */
function readyServedContent() {
  return documentNavigation ? servedContentReport() : null;
}

/**
 * D3 Hide: the nonce this page's boundary and hidden-section markers carry,
 * so the editor can name a stored section's basis from Core's instance.
 * Only from a page that navigates as documents; null everywhere else.
 */
function readyBoundaryNonce() {
  return documentNavigation ? previewBoundaryNonce() : null;
}

// When this document began loading: its navigation start on the wall clock
// (performance.timeOrigin, epoch ms). The editor compares it with the moment
// it launched a document in this frame, to tell a document that began after
// from one that was already loading. Null where the page has no such clock.
function readyDocumentStartedAt() {
  const started =
    typeof performance === "object" && performance !== null
      ? performance.timeOrigin
      : null;
  return typeof started === "number" && Number.isFinite(started) && started > 0
    ? started
    : null;
}

function reportReady() {
  if (!channel) return;
  // A capability belongs to the ready that carried it: a new document starts
  // without it until its editor names one again.
  if(typeof windowEnabled!=="undefined")windowEnabled=false;
  editorSupportsCodeDefault = false;
  editorSupportsAstroIdentity = false;
  const servedInstance = servedInstanceReport();
  // Guarded, so this function also runs where it is cut out on its own;
  // there, and on every Start page, a ready is exactly what it was.
  const capabilities =
    typeof readyCapabilities === "function"
      ? readyCapabilities()
      : BRIDGE_CAPABILITIES;
  const servedContent =
    typeof readyServedContent === "function" ? readyServedContent() : null;
  const boundaryNonce =
    typeof readyBoundaryNonce === "function" ? readyBoundaryNonce() : null;
  const documentStartedAt =
    typeof readyDocumentStartedAt === "function"
      ? readyDocumentStartedAt()
      : null;
  const readyNonce = bootstrapNonce;
  bootstrapNonce = null;
  // The capabilities say what this bridge reads: an editor posts a
  // selection field only to a page that says it reads the section it names.
  postPreviewToEditorMessage(
    servedInstance
      ? {
          type: "morph:storefront-preview-ready",
          servedInstance,
          capabilities: [...capabilities],
          ...(servedContent ? { servedContent } : {}),
          ...(boundaryNonce ? { boundaryNonce } : {}),
          ...(readyNonce ? { bootstrapNonce: readyNonce } : {}),
          ...(documentStartedAt !== null ? { documentStartedAt } : {}),
        }
      : {
          type: "morph:storefront-preview-ready",
          capabilities: [...capabilities],
          ...(servedContent ? { servedContent } : {}),
          ...(boundaryNonce ? { boundaryNonce } : {}),
          ...(readyNonce ? { bootstrapNonce: readyNonce } : {}),
          ...(documentStartedAt !== null ? { documentStartedAt } : {}),
        },
    channel,
  );
  if (typeof traceFrame === "function") {
    traceFrame(
      "ready posted readyState=" +
        document.readyState +
        " served=" +
        (servedInstance ? "named" : "unnamed") +
        " capabilities=" +
        capabilities.join("+"),
    );
  }
  reportStructure();
  window.dispatchEvent(new Event("${THEME_PREVIEW_BRIDGE_READY_EVENT}"));
}

if (channel) {
  // For the page's first script, which reports load progress to the editor
  // and cannot import anything from this graph.
  window.dispatchEvent(new Event("${THEME_PREVIEW_BRIDGE_STARTED_EVENT}"));
  traceFrame(
    "bridge started readyState=" +
      document.readyState +
      " router=" +
      (window.__morphPreviewRouter ? "yes" : "no") +
      " navigation=" +
      (documentNavigation ? "document" : "client"),
  );

  const ensurePreviewRoot = () => {
    // A marked element that React has since replaced is not the page any
    // more, so it cannot go on answering for it.
    const marked = document.querySelector("[data-storefront-preview-root]");
    if (marked && !marked.isConnected) {
      marked.removeAttribute("data-storefront-preview-root");
    }
    const rootEl = document.getElementById("root") ?? document.body;
    if (rootEl && !rootEl.hasAttribute("data-storefront-preview-root")) {
      rootEl.setAttribute("data-storefront-preview-root", "true");
    }
  };
  ensurePreviewRoot();

  const initialViewportHeight = new URL(window.location.href).searchParams.get(
    "viewportHeight",
  );
  if (initialViewportHeight) {
    document.documentElement.style.setProperty(
      "--storefront-preview-viewport-height",
      \`\${Number(initialViewportHeight)}px\`,
    );
  }

  // A Theme mounts itself; there is no Morph wrapper to measure. The mount
  // point is the whole page, and body is the fallback for a Theme that
  // renders somewhere else entirely.
  const disposeHeight = startPreviewHeightReporter({
    resolveRoot: () => {
      ensurePreviewRoot();
      return document.getElementById("root") ?? document.body;
    },
  });

  const viewportFrame = startViewportFrame({
    identity: documentPreviewIdentity,
    epoch: syncFrameNavigationEpoch,
    post: (message) => postPreviewToEditorMessage(message, channel),
    disposeLegacy: () => {
      disposeHeight?.();
      document.documentElement.style.removeProperty("--storefront-preview-viewport-height");
      document.querySelector("[data-storefront-preview-root]")?.style.removeProperty("--storefront-preview-viewport-height");
    },
  });
  viewportNavigation = viewportFrame.navigation;
  viewportStructurePosted = viewportFrame.structurePosted;
  viewportHoldScroll = viewportFrame.holdScroll;
  viewportDocumentTop = viewportFrame.documentTop;

  // The bridge and the Theme are sibling module scripts. React may commit
  // after the bridge's load callback, so the first structure snapshots can
  // truthfully be empty even though the page appears a moment later. Watch
  // the DOM React owns and report once after each structural commit. Editor
  // selection attributes are deliberately absent from the filter, avoiding
  // a feedback loop when a selected element is highlighted.
  const resolveStructureRoot = () => {
    ensurePreviewRoot();
    return (
      document.querySelector("[data-storefront-preview-root]") ?? document.body
    );
  };
  let previewStructureRoot = resolveStructureRoot();
  const structureAttributes = new Set([
    "data-storefront-section-id",
    "data-storefront-field",
    "data-storefront-field-path",
    "data-storefront-item-id",
    "data-storefront-component",
    "data-morph-loc",
    "data-morph-node",
    "data-morph-element",
  ]);
  // The editor's own overlays are appended to <body>; a Theme that owns the
  // whole document is observed from there. See isPreviewEditorUiMutation.
  const structureObserver = new MutationObserver((allMutations) => {
    // A render that replaced the element being edited ends the edit, unsaved.
    if (inlineEditor.editingElement()?.isConnected === false) {
      inlineEditor.finish(false);
    }
    const mutations = overlays
      ? allMutations.filter(
          (mutation) => !isPreviewEditorUiMutation(mutation, isEditorNode),
        )
      : allMutations;
    // Nor is a text still being typed: reporting it would have the editor look
    // in the source for words that are not there yet.
    const typedIn = inlineEditor.editingElement();
    if (
      mutations.every(
        (mutation) =>
          sourceTextDraft.owns(mutation) || typedIn?.contains(mutation.target),
      )
    ) {
      return;
    }
    sourceTextDraft.hold(null);
    if (
      mutations.some(
        (mutation) =>
          mutation.type === "childList" ||
          (mutation.type === "attributes" &&
            structureAttributes.has(mutation.attributeName ?? "")),
      )
    ) {
      scheduleStructureReport();
    }
    // Class-only and text-only React commits do not change the editable tree,
    // but they do change the values the Inspector must show. The style
    // attribute stays out
    // of the filter so live slider previews cannot create a report loop.
    scheduleSelectedTargetReport();
    scheduleSpacing();
  });
  const observeStructureRoot = (target: Element) => {
    structureObserver.observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...structureAttributes, "class"],
    });
  };
  observeStructureRoot(previewStructureRoot);

  // A Theme that owns its document shell is mounted on \`document\`. React may
  // replace \`<html>\` on its first commit, or keep \`<html>\` and \`<body>\` and
  // replace what is in the body, which takes the served \`<div id="root">\`
  // with it. Either way the node being watched is then detached: still a
  // perfectly good element, observed forever, reporting nothing, while the
  // page the author sees, and every later route change on it, is somewhere
  // else entirely. So the root is re-resolved whenever the one in hand has
  // left the document, at whatever depth it was removed from.
  const reattachStructureRootIfDetached = () => {
    if (previewStructureRoot.isConnected) return;
    previewStructureRoot = resolveStructureRoot();
    structureObserver.disconnect();
    observeStructureRoot(previewStructureRoot);
    scheduleStructureReport();
  };
  const documentObserver = new MutationObserver(
    reattachStructureRootIfDetached,
  );
  documentObserver.observe(document, { childList: true, subtree: true });

  scheduleStructureReport();


  // Capture, so a Theme that stops its own clicks cannot make an element
  // unselectable. Selecting is the editor's, not the Theme's, to decide.
  // A double click on selected text edits it in place. Checked before the
  // click handler takes the event away, since editing needs the caret the
  // browser is about to place.
  window.addEventListener(
    "dblclick",
    (event) => {
      if (!selectionEnabled) return;
      const item = selectableAt(event.target);
      if (!item?.sectionId) return;
      if (overlays?.owns(event.target)) return;
      if (inlineEditor.editingElement()?.contains(event.target)) return;
      if (editSelectedText(item)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true },
  );

  const takeClick = (event) => {
    if (!selectionEnabled) return;
    // A click inside the text being edited is the caret moving, not a new
    // selection: taking it would end the edit on the first click.
    const editing = inlineEditor.editingElement();
    if (
      editing &&
      event.target instanceof Node &&
      editing.contains(event.target)
    ) {
      return;
    }
    inlineEditor.finish(true);
    // Capture and stop, so a Theme's own link or handler cannot make an
    // element unselectable. What a click means is the editor's to decide.
    event.preventDefault();
    event.stopPropagation();
    const action = overlays?.actionAt(event.target);
    if (action === "text") {
      if (selectedItem?.element.isConnected) editSelectedText(selectedItem);
      return;
    }
    if (action) {
      const element = selectedItem?.element;
      if (!element?.isConnected || !channel) return;
      const { left, top, width, height } = element.getBoundingClientRect();
      const inside = (at, size) => Math.min(size - 1, Math.max(0, at));
      postPreviewToEditorMessage(
        {
          type: "morph:storefront-preview-selection-action",
          action,
          x: inside(left + width / 2, window.innerWidth),
          y: inside(top + height / 2, window.innerHeight),
        },
        channel,
      );
      return;
    }
    // The rest of the bar only names the selection.
    if (overlays?.owns(event.target)) return;
    if(typeof clearAstroLayerChoice==="function")clearAstroLayerChoice();
    reportSelection(event.target);
  };
  window.addEventListener("click", takeClick, { capture: true });
  // A page that loads again under an edit still hands over what was typed.
  window.addEventListener("beforeunload", () => inlineEditor.finish(true));
  // Browsers send none for a disabled control, which is selected all the same.
  onDisabledControlPress(window, takeClick);

  // Pointer rather than mouse, so a pen or touch highlights the same way.
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!selectionEnabled) return;
      const item = selectableAt(event.target);
      // Redraw only when the answer changed: this runs on every pixel of
      // movement, and the geometry it would otherwise recompute is the
      // expensive part.
      if (item?.element === hoveredItem?.element) return;
      hoveredItem = item?.sectionId ? item : null;
      drawOverlays();
    },
    { capture: true, passive: true },
  );

  // The editor's own cursors and the layout an empty line needs to stay
  // clickable. Carried here rather than in the Theme, because it describes
  // what the editor is doing to the page and must not survive into a build.
  const editorStyle = document.createElement("style");
  editorStyle.dataset.storefrontEditorSelection = "true";
  editorStyle.textContent = \`
    /* What the site shows as not clickable can be selected all the same. */
    html[data-storefront-editor-selection-enabled] :disabled,
    html[data-storefront-editor-selection-enabled] :disabled *,
    html[data-storefront-editor-selection-enabled] [aria-disabled="true"],
    html[data-storefront-editor-selection-enabled] [aria-disabled="true"] *,
    html[data-storefront-editor-selection-enabled] [data-storefront-section-id],
    html[data-storefront-editor-selection-enabled] [data-storefront-component] {
      cursor: pointer !important;
    }
    /* Hiding a section sets the hidden attribute on its wrapper, whose inline
       display: contents beats the browser's own [hidden] rule. Tailwind's
       preflight happens to override that; a Theme without it kept showing
       the section the author had just hidden. */
    [data-storefront-section-id][hidden] {
      display: none !important;
    }
    [data-storefront-editor-drag-handle="true"] {
      cursor: grab !important;
    }
    html[data-storefront-editor-reordering="true"] [data-storefront-editor-drag-handle="true"] {
      cursor: grabbing !important;
    }
    html[data-storefront-editor-pan-enabled],
    html[data-storefront-editor-pan-enabled] body,
    html[data-storefront-editor-pan-enabled] body * {
      cursor: grab !important;
      user-select: none !important;
    }
    html[data-storefront-editor-panning="true"],
    html[data-storefront-editor-panning="true"] body,
    html[data-storefront-editor-panning="true"] body * {
      cursor: grabbing !important;
    }
    [${PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE}]::before {
      content: "\\\\00a0";
    }
    [${PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE}]:not([${PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE}=""])::before {
      content: attr(${PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE});
    }
    [data-storefront-editor-inline-editing="true"]:empty::before {
      content: "\\\\200b";
    }
    [${PREVIEW_EMPTY_TEXT_LINE_ATTRIBUTE}][data-storefront-editor-inline-editing="true"]::before {
      content: none;
    }
    [data-storefront-editor-inline-editing="true"] {
      cursor: text !important;
      user-select: text !important;
      /* The editor already draws its own ring and badge around this element,
         so the browser's focus outline is a second border on top of it — and
         it follows the Theme's own border-radius, which is why it showed up
         as a stray rounded line around a heading with rounded corners.
         Focus stays visible; it is the editor drawing it rather than the UA. */
      outline: none !important;
      box-shadow: none !important;
    }
  \`;
  document.head.appendChild(editorStyle);

  window.addEventListener("pointerleave", () => {
    if (!hoveredItem) return;
    hoveredItem = null;
    drawOverlays();
  });

  // The preview fills the canvas, so once the pointer is over it the editor
  // stops seeing wheel events at all: scrolling the storefront and zooming the
  // canvas both have to be forwarded from in here. The editor owns the canvas
  // transform and is the only side that knows where its visible region sits,
  // so this reports the gesture and decides nothing.
  let pendingWheel: {
    deltaY: number;
    deltaMode: number;
    ctrlKey: boolean;
    clientX: number;
    clientY: number;
  } | null = null;
  let wheelPostFrame = 0;

  const publishPendingWheel = () => {
    wheelPostFrame = 0;
    const wheel = pendingWheel;
    pendingWheel = null;
    if (!wheel || !channel) return;
    if (viewportFrame.active && !wheel.ctrlKey) return;
    postPreviewToEditorMessage(
      { type: "morph:storefront-preview-wheel", ...wheel },
      channel,
    );
  };

  window.addEventListener(
    "wheel",
    (event) => {
      if (viewportFrame.active && !event.ctrlKey) return;
      // Ctrl+wheel is the browser's own page zoom, and a bare wheel would
      // scroll this document inside a frame the editor has sized to the whole
      // page. Both have to be taken before the canvas can act on them.
      event.preventDefault();

      // A high-resolution trackpad emits wheel events far faster than the
      // display refreshes, and the editor moves the canvas once per frame
      // regardless. Sum the deltas and send one message per frame — but never
      // across a change of modifier or unit, which would fold a zoom and a
      // scroll into a single gesture.
      if (
        pendingWheel &&
        (pendingWheel.ctrlKey !== event.ctrlKey ||
          pendingWheel.deltaMode !== event.deltaMode)
      ) {
        publishPendingWheel();
      }

      pendingWheel = {
        deltaY: (pendingWheel?.deltaY ?? 0) + event.deltaY,
        deltaMode: event.deltaMode,
        ctrlKey: event.ctrlKey,
        // Zoom anchors on where the pointer is now; scrolling ignores these.
        clientX: event.clientX,
        clientY: event.clientY,
      };
      if (wheelPostFrame === 0) {
        wheelPostFrame = requestAnimationFrame(publishPendingWheel);
      }
    },
    // Explicitly not passive: a wheel listener on window defaults to passive,
    // and a passive listener cannot preventDefault, which would leave the
    // browser zooming the preview document underneath the canvas.
    { passive: false },
  );

  // The rings are drawn in viewport coordinates, so anything that moves the
  // page moves what they should be around.
  for (const moved of ["scroll", "resize"]) {
    window.addEventListener(moved, (event) => {
      if (viewportFrame.active || event.target === window || event.target === document) drawOverlays();
    }, { passive: true, capture: moved === "scroll" });
  }

  // Dragging starts from the handle on the selection ring and nowhere else,
  // so a Theme's own draggable content still behaves as it does on the real
  // storefront.
  document.addEventListener(
    "dragstart",
    (event) => {
      if (!selectionEnabled || !selectedItem || inlineEditor.editingElement()) {
        return;
      }
      const fromHandle =
        event.target instanceof Element &&
        event.target.closest('[data-storefront-editor-drag-handle="true"]');
      const identity = fromHandle
        ? reorderIdentity(selectedItem.element)
        : null;
      if (!identity) return;

      gesture = {
        kind: identity.kind,
        dragged: identity.element,
        parent: identity.parent,
        sectionId: identity.sectionId,
        sourceFilePath: identity.sourceFilePath,
        arrayPath: identity.arrayPath,
        draggedNodeId: identity.nodeId,
        draggedFieldPath: identity.fieldPath,
      };
      document.documentElement.setAttribute(
        "data-storefront-editor-reordering",
        "true",
      );
      hoveredItem = null;
      drawOverlays();
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(
          "text/plain",
          identity.fieldPath ?? identity.nodeId ?? "",
        );
      }
    },
    { capture: true },
  );

  document.addEventListener("dragover", (event) => {
    if (!gesture) return;
    // Only a compatible sibling is a drop target, and the browser cancels the
    // drop unless the default is prevented over one.
    if (!dropTargetUnder(event.target)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  });

  document.addEventListener("drop", (event) => {
    if (!gesture) return;
    event.preventDefault();
    const held = gesture;
    const target = dropTargetUnder(event.target);
    endGesture();
    if (!target || !channel) return;

    // Swap the two nodes so the page shows the new order at once. The editor
    // is told separately, and its own re-render is what makes it durable.
    const marker = document.createComment("morph-reorder");
    held.dragged.replaceWith(marker);
    target.element.replaceWith(held.dragged);
    marker.replaceWith(target.element);
    if (held.kind === "array" && held.draggedFieldPath && target.identity.fieldPath) {
      held.dragged.dataset.storefrontFieldPath = target.identity.fieldPath;
      target.element.dataset.storefrontFieldPath = held.draggedFieldPath;
    }
    selectedItem = resolveSelectable(held.dragged);
    syncDragHandle();
    drawOverlays();

    const commit = reorderCommitFor(held, target.identity);
    if (commit) postPreviewToEditorMessage(commit, channel);
  });

  document.addEventListener("dragend", () => {
    if (gesture) endGesture();
  });

  // Report trusted human interaction inside the iframe to the editor's idle
  // guard (mirrors PREVIEW_IDLE_ACTIVITY_THROTTLE_MS). Animations,
  // programmatic scroll, HMR, polling, and heartbeats are never reported.
  const USER_ACTIVITY_THROTTLE_MS = 10_000;
  let lastUserActivitySentAt = 0;
  const reportUserActivity = (event: Event) => {
    if (!event.isTrusted) return;
    const now = Date.now();
    if (
      lastUserActivitySentAt !== 0 &&
      now - lastUserActivitySentAt < USER_ACTIVITY_THROTTLE_MS
    ) {
      return;
    }
    lastUserActivitySentAt = now;
    postPreviewToEditorMessage(
      { type: "morph:storefront-preview-user-activity" },
      channel,
    );
  };
  for (const eventName of ["pointerdown", "keydown", "touchstart", "wheel"]) {
    window.addEventListener(eventName, reportUserActivity, {
      capture: true,
      passive: true,
    });
  }

  window.addEventListener("keydown", (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") {
      return;
    }
    const target = event.target;
    if (target && target.isContentEditable === true) return;
    event.preventDefault();
    postPreviewToEditorMessage(
      {
        type: "morph:storefront-preview-history-shortcut",
        direction: event.shiftKey ? "redo" : "undo",
      },
      channel,
    );
  });

  window.addEventListener("message", (event) => {
    // Origin, source, session and schema are all checked in here. Anything
    // that fails any of them is not a message as far as this page cares.
    const message = parseEditorToPreviewWindowEvent(event);
    if (viewportFrame.handle(message)) return;
    if (message?.type === "morph:storefront-preview-ping") {
      postPreviewToEditorMessage(previewPong(message.heartbeatId), channel);
      return;
    }
    if (message?.type === "morph:storefront-preview-request-structure") {
      reportStructure();
    }
    if (message?.type === "morph:storefront-preview-editor-capabilities") {
      const accepted = acceptedEditorCapabilities(
        message,
        documentPreviewIdentity(),
      );
      editorSupportsCodeDefault = accepted.includes("code-default-selection");
      editorSupportsAstroIdentity = accepted.includes("astro-identity-v2");
      if(accepted.includes("layer-window-v1") && typeof layerWindow==="function" && !windowEnabled){
        windowEnabled=true;
        reportStructure();
      }
    }
    if(message?.type==="morph:storefront-preview-layers"){
      const row=layerRows.find(n=>n.id===message.id);
      if(windowEnabled && row && message.revision===layerRevision){
        const state=layerState();
        if(message.action==="more")state.focus=row.branch.next;
        else {
          state.open.set(row.id,message.action==="expand");
          state.focus=undefined;
          try{sessionStorage.setItem(state.storageKey,JSON.stringify([...state.open].slice(-500)))}catch{}
        }
      }
      reportStructure();
      return;
    }
    if (message?.type === "morph:storefront-preview-finish-inline-text") {
      // The author chose, in the editor, what happens to the open edit. The
      // commit this produces names the request; any other does not.
      answeringFinishRequest = message.requestId;
      try {
        inlineEditor.finish(message.commit);
      } finally {
        answeringFinishRequest = null;
      }
    }
    if (message?.type === "morph:storefront-preview-begin-source-text") {
      beginSourceText(message.requestId);
    }
    if (message?.type === "morph:storefront-preview-draft-source-text") {
      sourceTextDraft.show(
        selectedItem?.element ?? null,
        message.text,
        message.value,
        (message.places ?? []).flatMap((id) => {
          const element = contentPlaces.get(id);
          return element?.isConnected ? [element] : [];
        }),
      );
      return;
    }
    if (message?.type === "morph:storefront-preview-restore-source-text") {
      if (restoreSourceText?.id === message.requestId) {
        restoreSourceText.restore();
        restoreSourceText = null;
      }
    }
    if (message?.type === "morph:storefront-preview-update-theme-files") {
      // The files themselves are not taken from here: Morph writes them into
      // the container, which is what Vite is watching. This only records the
      // revision to confirm once the page has taken them.
      pendingStyleRevision = message.styleRevision;
      latestBridgeStyleRevision = Number(message.styleRevision);
      document.documentElement.dataset.storefrontStyleRevision = String(
        message.styleRevision,
      );
    }
    if (message?.type === "morph:storefront-preview-theme-files-written") {
      applyWrittenThemeRevision(message.styleRevision, message.fixedPage);
    }
    if (message?.type === "morph:storefront-preview-set-route") {
      applyEditorRoute(message);
    }
    if (message?.type === "morph:storefront-preview-refresh-content") {
      // The preview's server confirmed it now reads the author's saved
      // content. Loaders that read it there run again through the same
      // coalesced refresh an edit uses; the editor holds this back while
      // text is being typed on the page, so it never ends that edit.
      refreshPreviewContent();
      return;
    }
    if (message?.type === "morph:storefront-preview-confirm-section-basis") {
      // Option B: whether this document shows the basis the token names.
      // Nothing is applied and nothing refreshed: an Astro page shows saved
      // content only, in a new document. A page that does not navigate as
      // documents (Start) is answered not-applied by the verdict itself.
      const verdict = astroBasisAckVerdict({
        token: message.presentationToken,
        documentNavigation,
        nonce: previewBoundaryNonce(),
        root: document,
        servedContent: servedContentReport(),
      });
      if (verdict.applied) {
        postPresentationAck(message.presentationToken, "applied");
      } else {
        postPresentationAck(
          message.presentationToken,
          "not-applied",
          "section-missing",
          verdict.cause,
        );
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-update-section-props") {
      queuePresentationToken(
        message.sectionId,
        message.enabled,
        message.presentationToken,
      );
      const changed = updatePreviewContent(
        message.sectionId,
        message.props,
        message.enabled,
        message.resetKeys,
      );
      if (changed) {
        refreshPreviewContent();
        const section = document.querySelector(
          previewSectionSelector(message.sectionId),
        );
        if (section && typeof message.enabled === "boolean") {
          section.toggleAttribute("hidden", !message.enabled);
        }
        reportStructure();
        drawOverlays();
      } else if (pendingPresentationTokens.size > 0 && !isContentRefreshPending()) {
        requestAnimationFrame(() => {
          if (isContentRefreshPending()) return;
          flushPendingPresentationTokens();
        });
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-set-section-order") {
      const ordered = message.sectionIds
        .map((sectionId) =>
          document.querySelector(previewSectionSelector(sectionId)),
        )
        .filter(Boolean);
      const parent = ordered[0]?.parentElement;
      if (parent && ordered.every((section) => section.parentElement === parent)) {
        for (const section of ordered) parent.appendChild(section);
        reportStructure();
        drawOverlays();
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-set-spacing-overlay") {
      spacingOverlays?.setMode(message.mode);
      drawOverlays();
      return;
    }
    if (message?.type === "morph:storefront-preview-set-viewport-height") {
      if (viewportFrame.active) return;
      const h = message.height;
      if (typeof h === "number" && h >= 320 && h <= 2160) {
        const heightValue = Math.round(h) + "px";
        document.documentElement.style.setProperty(
          "--storefront-preview-viewport-height",
          heightValue,
        );
        const rootEl = document.querySelector("[data-storefront-preview-root]");
        if (rootEl) {
          rootEl.style.setProperty(
            "--storefront-preview-viewport-height",
            heightValue,
          );
        }
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-set-selection-mode") {
      if(message.layerRevision!==undefined && message.layerRevision!==layerRevision){
        reportStructure();
        return;
      }
      // Taken forward, never back: the editor and this page each move the
      // count, and the higher of the two is the one both have seen.
      if (message.selectionRevision !== undefined) {
        selectionRevision = Math.max(
          selectionRevision,
          message.selectionRevision,
        );
      }
      if (!message.enabled) {
        inlineEditor.finish(false);
        selectionStylePreview.clear();
        clearSelectionAttributes();
      }
      selectionEnabled = message.enabled;
      // What the pointer is for, said on the document so CSS can answer it.
      // Selecting and panning are the two things a wheel-less pointer does
      // here, and they are mutually exclusive.
      document.documentElement.toggleAttribute(
        "data-storefront-editor-selection-enabled",
        selectionEnabled,
      );
      document.documentElement.toggleAttribute(
        "data-storefront-editor-pan-enabled",
        !selectionEnabled,
      );
      // Leaving select mode drops the highlight with it: a ring left behind
      // would point at something the author can no longer click.
      if (!selectionEnabled) {
        hoveredItem = null;
        selectedItem = null;
      }
      syncDragHandle();
      drawOverlays();
      if (message.restoreTarget) {
        restoreSelectedTarget(message.restoreTarget);
      } else if (selectionEnabled) {
        restoreSelectedSection();
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-set-section") {
      if (message.selectionRevision !== undefined) {
        selectionRevision = Math.max(
          selectionRevision,
          message.selectionRevision,
        );
      }
      if (message.restoreTarget?.sectionId === "source:astro-tree") {
        const [id, index] = (message.restoreTarget.nodeId || "").split(":");
        const element = resolveAstroLayer(id, Number(index), selectionEnabled);
        if (element?.isConnected && selectionEnabled) {
          element.scrollIntoView({block:"center",inline:"nearest"});
          reportSelection(element);
        } else reportStructure();
        return;
      }
      lastRestoreTarget = message.restoreTarget ?? null;
      selectedSectionId = message.sectionId;
      if (selectionEnabled && message.restoreTarget) {
        restoreSelectedTarget(message.restoreTarget);
      } else if (selectionEnabled) {
        restoreSelectedSection();
      }
      return;
    }
    if (
      message?.type ===
      "morph:storefront-preview-reset-selection-style-preview"
    ) {
      // A history reversal is about to render the source's previous value.
      // Carrying the current computed value across that render would pin the
      // value being undone and make the canvas appear unchanged. Clear both
      // the inline declaration and its carry-over record before the HMR pass.
      selectionStylePreview.clear();
      return;
    }
    if (
      message?.type === "morph:storefront-preview-update-selection-style" &&
      selectedItem?.element
    ) {
      const targetKey = message.targetElement;
      const scope = selectedItem.section ?? document;
      const selectedElementMatchesTarget =
        selectedItem.elementKey === targetKey ||
        domElementMatchesTarget(
          selectedItem.element,
          targetKey,
          message.sourceLocation,
        );
      const selectors = [
        '[data-morph-node="' + CSS.escape(targetKey) + '"]',
        '[data-morph-element="' + CSS.escape(targetKey) + '"]',
        '[data-storefront-field="' + CSS.escape(targetKey) + '"]',
      ];
      if (message.sourceLocation) {
        selectors.push('[data-morph-loc="' + CSS.escape(message.sourceLocation) + '"]');
      }
      const previewTarget =
        targetKey === "section" || targetKey === "root"
          ? (selectedItem.section ?? selectedItem.element)
          : selectedElementMatchesTarget
            ? selectedItem.element
            : scope.querySelector(selectors.join(","));
      if (!previewTarget) return;
      const previewStyles = message.styles;
      selectionStylePreview.apply(previewTarget, previewStyles);
      if (selectionStylePreviewNeedsOverlayUpdate(previewStyles)) {
        drawOverlays();
      }
      return;
    }
    if (message?.type === "morph:storefront-preview-request-icons") {
      const { requestId, file, module, name, query } = message;
      const base = import.meta.env?.BASE_URL;
      void iconChoices({ file, module, name, query, base })
        .catch(() => null)
        .then((icons) =>
          postPreviewToEditorMessage(
            { type: "morph:storefront-preview-icons", requestId, icons },
            channel,
          ),
        );
      return;
    }
    if (message?.type === "morph:storefront-preview-request-selection-style") {
      if (selectedItem?.sectionId) {
        const { written } = message;
        const places = written ? typedTexts.changedWith(written) : 0;
        sendSelectionReport(
          selectedItem,
          written && typedTexts.isUndrawn(written, selectedItem.element)
            ? written.id
            : undefined,
          places > 0 ? { id: written.id, places } : undefined,
        );
      }
      return;
    }
    if (
      message?.type === "morph:storefront-preview-set-selection-field-path" &&
      selectedItem?.sectionId === message.sectionId
    ) {
      selectedItem = {
        ...selectedItem,
        fieldPath: message.fieldPath,
      };
      return;
    }
    if (message?.type === "morph:storefront-preview-update-selection-field") {
      // Applied only to the section the post names, while it is the one
      // selected here and still on this page, and never to a hidden one: the
      // attributes written below bypass the content object, so the hidden
      // check asks the same list it does (\`selectionFieldRefusal\`).
      const refusal = selectionFieldRefusal(
        message,
        selectedItem,
        document,
        previewSlotHidden,
      );
      if (refusal) {
        logSelectionFieldRefusal(refusal, message.sectionId);
        return;
      }
      const scope = selectedItem.section ?? document;
      const fieldPath = message.fieldPath;
      const groupedImagePath =
        message.fieldKey === "image" && fieldPath?.endsWith(".alt")
          ? fieldPath.slice(0, -4)
          : null;
      const target =
        (fieldPath
          ? scope.querySelector(
              '[data-storefront-field-path="' + CSS.escape(fieldPath) + '"]',
            )
          : null) ??
        (groupedImagePath
          ? scope.querySelector(
              '[data-storefront-field-path="' + CSS.escape(groupedImagePath) + '"]',
            )
          : null) ??
        scope.querySelector(
          '[data-storefront-field="' + CSS.escape(message.fieldKey) + '"]',
        ) ??
        (selectedItem.fieldKey === message.fieldKey
          ? selectedItem.element
          : null);
      if (!target) return;
      const mediaTarget =
        message.fieldKey === "image" ||
        message.fieldKey === "imageSrc" ||
        message.fieldKey === "imageAlt"
          ? target.matches("img,video,audio")
            ? target
            : (target.querySelector("img,video,audio") ?? target)
          : target;
      if (message.fieldKey === "image" && groupedImagePath) {
        mediaTarget.setAttribute("alt", message.value);
      } else if (message.fieldKey === "image") {
        mediaTarget.setAttribute("src", message.value);
      } else if (message.fieldKey === "imageSrc") {
        mediaTarget.setAttribute("src", message.value);
      } else if (message.fieldKey === "imageAlt") {
        mediaTarget.setAttribute("alt", message.value);
      } else if (message.fieldKey === "actionHref") {
        target.setAttribute("href", message.value);
      } else {
        // Text reaches the page through the Theme's content(), which may
        // change it on the way. Writing the typed value into the element
        // would show it unchanged, and would take the element from React,
        // which then keeps updating a node that is no longer on the page. The
        // value goes where the page reads its content, and the page renders.
        const sectionId = message.sectionId;
        updatePreviewContent(
          sectionId,
          setFieldPathValue(
            previewSlotContent(sectionId) || {},
            fieldPath || message.fieldKey,
            message.value,
          ),
        );
        refreshPreviewContent();
        return;
      }
      drawOverlays();
      return;
    }
  });

  // The Astro client imports this bridge after parsing the server-rendered
  // page and loading its content snapshot. An outstanding image need not hold
  // the editor handshake. Islands still report structural changes above.
  if (documentNavigation && document.readyState === "interactive") {
    // Late resources can move a selected element without a DOM mutation.
    // Coalesce their layout reads and release the capture listeners at load.
    let pending = false;
    const redraw = () => {
      if (pending || (!selectedItem && !hoveredItem)) return;
      pending = true;
      window.requestAnimationFrame(() => {
        pending = false;
        drawOverlays();
      });
    };
    document.addEventListener("load", redraw, { capture: true });
    document.addEventListener("error", redraw, { capture: true });
    window.addEventListener("load", () => {
      document.removeEventListener("load", redraw, { capture: true });
      document.removeEventListener("error", redraw, { capture: true });
      redraw();
    }, { once: true });
    document.fonts?.ready.then(redraw);
    queueMicrotask(reportReady);
  } else if (
    document.readyState === "complete" ||
    // Start imports the bridge after shell hydration even while streaming.
    (window.__morphPreviewRouter && window.$_TSR?.hydrated === true)
  ) {
    queueMicrotask(reportReady);
  } else {
    window.addEventListener("load", reportReady, { once: true });
  }
}
`;
}

/** Where the bridge is written, relative to the workspace root. */
export const THEME_PREVIEW_BRIDGE_PATH = "src/morph/preview-bridge.ts";
