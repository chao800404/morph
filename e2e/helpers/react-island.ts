import type { Frame, Page } from "@playwright/test";

/**
 * Whether the React island holding `selector` takes clicks.
 *
 * `astro-island` dropping its `ssr` attribute does not say so:
 * `@astrojs/react` only schedules the hydration (`startTransition` around
 * `hydrateRoot`), and the attribute goes as soon as that call returns. A
 * click before React commits is lost, on any Astro site, and on a busy
 * machine that takes several hundred milliseconds. The root's own state
 * says when React has committed.
 */
export function reactIslandHydrated(
  frame: Page | Frame,
  selector: string,
): Promise<boolean> {
  return frame.evaluate((target) => {
    const island = document.querySelector(target)?.closest("astro-island");
    if (!island || island.hasAttribute("ssr")) return false;
    const key = Object.keys(island).find((name) =>
      name.startsWith("__reactContainer$"),
    );
    if (!key) return false;
    const root = (
      island as unknown as Record<
        string,
        {
          stateNode?: {
            current?: { memoizedState?: { isDehydrated?: boolean } };
          };
        }
      >
    )[key];
    return root?.stateNode?.current?.memoizedState?.isDehydrated === false;
  }, selector);
}
