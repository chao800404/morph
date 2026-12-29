import { themeWorkerScriptNameForStorefront } from "./theme-runtime.types";

/**
 * Which storefront's Theme Worker each service binding reaches.
 *
 * A binding does not say what it is bound to, so with no map every store's
 * requests went to `THEME_WORKER`, whichever store that Worker belongs to. The
 * deploy config does say: a storefront's Worker is named after it
 * (`themeWorkerScriptNameForStorefront`). The build writes those names into
 * this var (`vite.config.ts`), and the deploy guard recomputes it.
 */
export const THEME_WORKER_SERVICES_VAR = "MORPH_THEME_WORKER_SERVICES";

const STOREFRONT_WORKER = /^morph-theme-[a-z0-9-]{1,54}$/;

/** The var for `config`, or nothing when it binds no such Worker by name. */
export function themeWorkerServiceVars(config: unknown): Record<string, string> {
  const services = (config as { services?: unknown } | null | undefined)?.services;
  const named = (Array.isArray(services) ? services : []).flatMap(
    (entry: { binding?: unknown; service?: unknown } | null) =>
      typeof entry?.binding === "string" &&
      typeof entry.service === "string" &&
      STOREFRONT_WORKER.test(entry.service)
        ? [[entry.binding, entry.service] as const]
        : [],
  );
  return named.length > 0
    ? { [THEME_WORKER_SERVICES_VAR]: JSON.stringify(Object.fromEntries(named)) }
    : {};
}

/**
 * The binding that reaches `storefrontId`'s own Worker: null when none does or
 * the list cannot be read, undefined when this deployment carries no list.
 */
export function themeWorkerBindingFor(
  env: Record<string, unknown> | undefined,
  storefrontId: string,
): string | null | undefined {
  const raw = env?.[THEME_WORKER_SERVICES_VAR];
  if (raw === undefined) return undefined;
  try {
    const own = themeWorkerScriptNameForStorefront(storefrontId);
    const services = Object.entries(JSON.parse(String(raw)) as object);
    return services.find(([, service]) => service === own)?.[0] ?? null;
  } catch {
    return null;
  }
}
