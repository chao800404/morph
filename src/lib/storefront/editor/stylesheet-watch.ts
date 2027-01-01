/** A stylesheet that never answers must not hold the editor up. */
const LONGEST_WAIT_MS = 3_000;

/**
 * Whether the page is between two looks: a stylesheet it links to is not in
 * yet. A development server answers a changed stylesheet with a new address,
 * and until that has loaded the page stands there without its styles: nothing
 * measured then is where, or how, the element is a moment later.
 */
export function watchStylesheets(onSettled: () => void) {
  const failed = new WeakSet<EventTarget>();
  /** Since when each one is waited for. */
  const since = new WeakMap<Element, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const isWaiting = () => {
    const links = document.querySelectorAll<HTMLLinkElement>(
      'link[rel~="stylesheet"]:not([rel~="alternate"])',
    );
    const now = Date.now();
    let left = 0;
    for (const link of links) {
      if (link.sheet || link.disabled || failed.has(link)) {
        since.delete(link);
        continue;
      }
      const from = since.get(link) ?? now;
      since.set(link, from);
      // One that never answers is waited for once, and others still are.
      left = Math.max(left, from + LONGEST_WAIT_MS - now);
    }
    if (left <= 0) {
      clearTimeout(timer);
      timer = undefined;
      return false;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      // Another one may have come since, and is waited for from then.
      if (!isWaiting()) onSettled();
    }, left);
    return true;
  };

  const settle = ({ type, target }: Event) => {
    if (!(target instanceof HTMLLinkElement)) return;
    if (!target.relList.contains("stylesheet")) return;
    if (type === "error") failed.add(target);
    else failed.delete(target);
    if (!isWaiting()) onSettled();
  };
  // Neither event bubbles.
  document.addEventListener("load", settle, true);
  document.addEventListener("error", settle, true);

  return {
    isWaiting,
    dispose() {
      clearTimeout(timer);
      document.removeEventListener("load", settle, true);
      document.removeEventListener("error", settle, true);
    },
  };
}
