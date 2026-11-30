/**
 * When a route intent the preview frame reported may still complete the
 * editor's address.
 *
 * The frame reports the page it moved to by itself (a link, its own router).
 * The editor then "completes" its address with that page's template, using a
 * `replace` navigation — it is the same page, not a new history entry.
 *
 * That completion is computed for the address that was on screen when the
 * intent arrived. If the address has moved since — the author pressed Back,
 * or the page list switched — the completion would overwrite that new entry
 * with the page the editor left, which is exactly the state a Back must not
 * produce: the frame on one page and the address naming another page's
 * document. So a completion whose recorded address is no longer the current
 * one is dropped, never applied.
 *
 * Pure, so the decision can be stated as tests beside the shell that uses it.
 */

/** The address an intent was recorded at, as `pathname + search`. */
export type RouteIntentAddress = string;

export type RouteIntentDecision =
  /** Nothing is pending. */
  | "idle"
  /** The address is already on that page (or the frame follow moved it). */
  | "settled"
  /** The address moved since the intent was recorded: drop it. */
  | "dropped"
  /** The route is not in the registry yet: wait. */
  | "waiting"
  /** Complete the address with that route's template. */
  | "complete";

export function routeIntentDecision(input: {
  pendingRoutePath: string | null;
  /** The address when the intent was recorded; null when unknown. */
  intentAddress: RouteIntentAddress | null;
  /** The address now. */
  currentAddress: RouteIntentAddress;
  searchRoutePath: string | undefined;
  navigatingRoutePath: string | null | undefined;
  /** Whether the route registry knows the intent's route. */
  hasRoute: boolean;
  /** Path equality the editor already uses for routes. */
  pathsMatch: (left: string | null | undefined, right: string | null | undefined) => boolean;
}): RouteIntentDecision {
  if (input.pendingRoutePath === null) return "idle";
  if (
    input.intentAddress !== null &&
    input.intentAddress !== input.currentAddress
  ) {
    // A history navigation (or any other address change) happened after the
    // frame's report. That address is what the author is looking at now.
    return "dropped";
  }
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
  if (!input.hasRoute) return "waiting";
  return "complete";
}
