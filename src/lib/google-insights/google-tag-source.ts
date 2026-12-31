import {
  CLICK_EVENT_ATTRIBUTE,
  googleTagSettingsSchema,
  type GoogleTagSettings,
} from "./google-tag-settings";

/**
 * The file Morph writes into a Theme to measure its visitors: one module for
 * every framework, loaded by a line in the site's own document source. It is
 * the author's from then on; Morph reads its settings back from it.
 *
 * Nothing is asked of Google before the visitor agrees, and never in a
 * preview. Client-safe.
 */

/** The first line; a file without it is not one Morph wrote. */
export const GOOGLE_TAG_MARK = "// Written by Morph: Marketing > Google.";

const SETTINGS_LINE = /^const settings = (\{.*\});$/m;

/** The settings of a file as Morph writes it; null when it is not one. */
export function readGoogleTagSettings(
  source: string,
): GoogleTagSettings | null {
  if (!source.startsWith(GOOGLE_TAG_MARK)) return null;
  try {
    return googleTagSettingsSchema.parse(
      JSON.parse(SETTINGS_LINE.exec(source)![1]!),
    );
  } catch {
    return null;
  }
}

/** Whether it still is what Morph wrote, whatever its settings. */
export function isUnchangedGoogleTag(source: string): boolean {
  const settings = readGoogleTagSettings(source);
  return settings !== null && googleTagSource(settings) === source;
}

export function googleTagSource(settings: GoogleTagSettings): string {
  const { id, askFirst, ads, message, accept, decline } = settings;
  const written = JSON.stringify({
    id,
    askFirst,
    ads,
    message,
    accept,
    decline,
  });
  return `${GOOGLE_TAG_MARK}
// Change the settings there, or here: they are read back from this line.
// @ts-nocheck
const settings = ${written};

// Ads are measured only for a visitor who was asked about them here.
const forAds = settings.ads && settings.askFirst ? "granted" : "denied";
// An answer is for this ID alone, and for ads to the question that was read.
const CHOICE =
  "google-tag-consent:" +
  settings.id +
  (forAds === "granted" ? ":ads:" + settings.message : "");
const isManager = settings.id.startsWith("GTM-");
let running = false;

// Morph's own preview addresses, and a development server.
const isPreview = () =>
  import.meta.env.DEV ||
  /^(?:pv-[0-9a-f]{32}|bp-[0-9a-f]{40}|5173-[0-9a-f]{32}-[a-z0-9_]+)\\./.test(
    location.hostname,
  ) || /^(?:localhost|127\\.0\\.0\\.1|\\[::1\\])$/.test(location.hostname);

const readChoice = () => {
  try {
    return localStorage.getItem(CHOICE);
  } catch {
    return null;
  }
};

const keepChoice = (choice) => {
  try {
    localStorage.setItem(CHOICE, choice);
  } catch {
    // Asked again on the next page.
  }
};

function gtag() {
  window.dataLayer.push(arguments);
}

function run() {
  if (running) return;
  running = true;
  window.dataLayer = window.dataLayer || [];
  gtag("consent", "default", {
    analytics_storage: "granted",
    ad_storage: forAds,
    ad_user_data: forAds,
    ad_personalization: "denied",
  });
  if (isManager) {
    window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
  } else {
    gtag("js", new Date());
    gtag("config", settings.id);
  }
  const script = document.createElement("script");
  script.async = true;
  script.src =
    "https://www.googletagmanager.com/" +
    (isManager ? "gtm.js" : "gtag/js") +
    "?id=" +
    settings.id;
  document.head.append(script);
}

function ask() {
  if (document.getElementById("google-tag-consent")) return;
  const banner = document.createElement("div");
  banner.id = "google-tag-consent";
  banner.setAttribute("role", "region");
  banner.setAttribute("aria-label", settings.message);
  Object.assign(banner.style, {
    position: "fixed",
    inset: "auto 1rem 1rem",
    zIndex: "2147483000",
    maxWidth: "28rem",
    marginInline: "auto",
    padding: "1rem",
    display: "flex",
    flexWrap: "wrap",
    gap: ".75rem",
    borderRadius: ".5rem",
    background: "#fff",
    color: "#111",
    font: "14px/1.5 system-ui, sans-serif",
    boxShadow: "0 4px 24px rgb(0 0 0 / .25)",
  });
  const text = document.createElement("p");
  text.textContent = settings.message;
  Object.assign(text.style, { margin: "0", flex: "1 1 100%" });
  const button = (label, choice) => {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    Object.assign(element.style, {
      flex: "1",
      padding: ".5rem 1rem",
      border: "1px solid #111",
      borderRadius: ".375rem",
      background: "#fff",
      color: "#111",
      font: "inherit",
      cursor: "pointer",
    });
    element.addEventListener("click", () => {
      keepChoice(choice);
      banner.remove();
      if (choice === "granted") run();
      else if (running) stop();
    });
    return element;
  };
  banner.append(
    text,
    button(settings.decline, "denied"),
    button(settings.accept, "granted"),
  );
  document.body.append(banner);
}

// What Google kept is taken away, and the page starts again without it.
function stop() {
  const parts = location.hostname.split(".");
  for (const cookie of document.cookie.split("; ")) {
    const name = cookie.split("=")[0];
    if (!/^(?:_ga|_gcl|_gac)(?:_|$)/.test(name)) continue;
    document.cookie = name + "=; Max-Age=0; path=/";
    for (let at = 0; at < parts.length - 1; at += 1) {
      document.cookie =
        name + "=; Max-Age=0; path=/; domain=." + parts.slice(at).join(".");
    }
  }
  location.reload();
}

/** Sends an event, once the visitor has agreed. */
export function trackEvent(name, params = {}) {
  if (!running) return;
  if (isManager) window.dataLayer.push({ ...params, event: name });
  else gtag("event", name, params);
}

/** Called once by the site's document. */
export function startGoogleTag() {
  if (typeof window === "undefined" || window.__googleTagStarted) return;
  if (isPreview()) return;
  window.__googleTagStarted = true;
  const begin = () => {
    const choice = readChoice();
    if (!settings.askFirst || choice === "granted") run();
    else if (choice !== "denied") ask();
  };
  if (document.readyState === "complete") setTimeout(begin);
  else addEventListener("load", () => setTimeout(begin));
  // Astro's client router replaces the body, and the question with it.
  document.addEventListener("astro:page-load", () => {
    if (document.readyState === "complete") begin();
  });
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // A link such as "Cookie settings" asks again.
    if (target?.closest("[data-consent-settings]")) {
      event.preventDefault();
      ask();
      return;
    }
    const tracked = target?.closest("[${CLICK_EVENT_ATTRIBUTE}]");
    const name = tracked?.getAttribute("${CLICK_EVENT_ATTRIBUTE}");
    // Its text is not sent: it can name the visitor.
    if (name) trackEvent(name);
  });
  // Withdrawn in another tab.
  addEventListener("storage", (event) => {
    if (event.key === CHOICE && event.newValue !== "granted") {
      if (running && settings.askFirst) stop();
    }
  });
}
`;
}
