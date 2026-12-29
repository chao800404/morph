// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  previewHttpHmrPluginSource,
  REACT_OWNED_STYLESHEET_UPDATE_SOURCE,
} from "./theme-preview-dev-server";

type Payload = { type: string; updates?: Record<string, unknown>[] };

const apply = new Function(
  `${REACT_OWNED_STYLESHEET_UPDATE_SOURCE}; return morphApplyHmrPayload;`,
)() as (
  payload: Payload,
  handleMessage: (payload: Payload) => Promise<void>,
) => Promise<void>;

function stylesheet(href: string, reactOwned: boolean) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("href", href);
  if (reactOwned) Object.assign(link, { __reactFiber$abc: {} });
  document.head.appendChild(link);
  return link;
}

const css = { type: "css-update", path: "/src/site.css", timestamp: 42 };
const js = { type: "js-update", path: "/src/routes/__root.tsx", timestamp: 42 };

describe("a stylesheet update in the Live Preview", () => {
  afterEach(() => {
    document.head.replaceChildren();
  });

  it("keeps the link React rendered and gives it the new address", async () => {
    const link = stylesheet("/src/site.css", true);
    const handleMessage = vi.fn(async () => {});
    const applied = apply({ type: "update", updates: [css, js] }, handleMessage);
    expect(link.getAttribute("href")).toContain("/src/site.css?t=42");
    link.dispatchEvent(new Event("load"));
    await applied;

    expect(document.querySelectorAll("link")).toHaveLength(1);
    // What React does when the page's own update unmounts it.
    expect(() => document.head.removeChild(link)).not.toThrow();
    expect(handleMessage).toHaveBeenCalledExactlyOnceWith({
      type: "update",
      updates: [js],
    });
  });

  it("ends when React replaces the link before it has loaded", async () => {
    const link = stylesheet("/src/site.css?t=1", true);
    await apply({ type: "update", updates: [css] }, async () => {
      link.remove();
    });
    expect(link.isConnected).toBe(false);
  });

  it("leaves every other link and update to Vite", async () => {
    stylesheet("/src/site.css", false);
    stylesheet("/src/other-site.css", true);
    const handleMessage = vi.fn(async () => {});
    const payload = { type: "update", updates: [css, js] };
    await apply(payload, handleMessage);
    expect(handleMessage).toHaveBeenCalledExactlyOnceWith(payload);

    const reload = { type: "full-reload" };
    await apply(reload, handleMessage);
    expect(handleMessage).toHaveBeenLastCalledWith(reload);
  });

  it("is what the served Vite client applies payloads with", () => {
    const plugin = new Function(`return ${previewHttpHmrPluginSource()};`)() as {
      transform: { handler(code: string, id: string): { code: string } };
    };
    const { code } = plugin.transform.handler(
      [
        "transport.connect(createHMRHandler(handleMessage));",
        "warnFailedUpdate(err, path) {",
        "timer = setTimeout(() => {\n\t\t\tlocation.reload();",
      ].join("\n"),
      "/x/vite/dist/client/client.mjs",
    );
    expect(code).toContain(REACT_OWNED_STYLESHEET_UPDATE_SOURCE);
    expect(code).toContain("morphApplyHmrPayload(payload, handleMessage)");
  });
});
