/**
 * When a route intent the preview frame (or the toolbar) reported may still
 * complete the editor's address.
 *
 * The editor "completes" its address with the page a route intent names,
 * using a `replace` navigation: it is the same page, not a new history entry.
 * That completion is computed for the page that was on screen when the intent
 * arrived. If the editor's page has moved since (the author pressed Back, or
 * the page list switched), the completion would overwrite the entry the author
 * is looking at with the page the editor left: the frame on one page and the
 * address naming another's document.
 *
 * The recorded origin is the page's route path, not the raw URL: a canonical
 * template-id rewrite, a search-only replace or a trailing-slash normalization
 * change the URL without moving the editor to another page, and none of them
 * should drop a completion. A Back to a different page changes the route path,
 * which is what this is for. (Two history entries on the same route path are
 * indistinguishable here; that is accepted and noted.)
 *
 * Pure, so the decision can be stated as tests beside the shell that uses it.
 */

export type RouteIntentDecision =
  /** Nothing is pending. */
  | "idle"
  /** The address is already on that page, or a navigation to it is under way. */
  | "settled"
  /** The editor's page moved since the intent was recorded: drop it. */
  | "dropped"
  /** The route is not in the registry yet: wait. */
  | "waiting"
  /** Complete the address with that route's template. */
  | "complete";

export function routeIntentDecision(input: {
  pendingRoutePath: string | null;
  /** The editor's route path when the intent was recorded; null when unknown. */
  intentRoutePath: string | null;
  /** The editor's route path now. */
  currentRoutePath: string | undefined;
  searchRoutePath: string | undefined;
  navigatingRoutePath: string | null | undefined;
  /** Whether the route registry knows the intent's route. */
  hasRoute: boolean;
  /** Path equality the editor already uses for routes. */
  pathsMatch: (
    left: string | null | undefined,
    right: string | null | undefined,
  ) => boolean;
}): RouteIntentDecision {
  if (input.pendingRoutePath === null) return "idle";
  // Settled first: a replace to the intended destination updates the URL while
  // its route is still loading, and that must count as on its way there, not
  // as the page having moved.
  if (input.pathsMatch(input.pendingRoutePath, input.searchRoutePath)) {
    return "settled";
  }
  if (
    input.pathsMatch(
      input.pendingRoutePath,
      input.navigatingRoutePath ?? input.searchRoutePath,
    )
  ) {
    return "settled";
  }
  if (
    input.intentRoutePath !== null &&
    !input.pathsMatch(input.intentRoutePath, input.currentRoutePath)
  ) {
    // A history navigation (or any other page change) happened after the
    // intent was recorded. That page is what the author is looking at now.
    return "dropped";
  }
  if (!input.hasRoute) return "waiting";
  return "complete";
}
