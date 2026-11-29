/**
 * The editor's layout preferences, read from the request's cookies so SSR
 * renders the panels as the browser last left them.
 *
 * Its own module, not part of the Theme server function file: that file is
 * replaced by RPC stubs in the client bundle only while every export is a
 * server function.
 */

/**
 * A cookie name or value, percent-decoded, or null when it is not validly
 * encoded. The `Cookie` header is not the editor's alone: any host of the
 * same site can set a cookie for the whole domain, and one `%` out of place
 * there (`x=%`) must cost the editor a preference, not its page.
 */
function decodeCookiePart(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Inspector tab the browser last used, so SSR renders the same one. */
export function parseEditorPanelTab(cookieHeader: string | null | undefined) {
  if (!cookieHeader) return undefined;
  for (const segment of cookieHeader.split(";")) {
    const [rawKey, rawVal] = segment.trim().split("=");
    if (!rawKey || !rawVal) continue;
    if (decodeCookiePart(rawKey) !== "morph:editor-assistant-panel-tab") {
      continue;
    }
    const value = decodeCookiePart(rawVal);
    if (value === null) continue;
    // Validated here rather than trusted: the value reaches a render.
    if (["chat", "content", "styles"].includes(value)) return value;
  }
  return undefined;
}

export function parseEditorPanelWidths(
  cookieHeader: string | null | undefined,
) {
  const defaults = { left: 260, right: 380 };
  if (!cookieHeader) return defaults;
  let left = defaults.left;
  let right = defaults.right;
  for (const segment of cookieHeader.split(";")) {
    const [rawKey, rawVal] = segment.trim().split("=");
    if (!rawKey || !rawVal) continue;
    const key = decodeCookiePart(rawKey);
    const rawNumber = decodeCookiePart(rawVal);
    if (key === null || rawNumber === null) continue;
    const val = Number(rawNumber);
    if (
      key === "morph:editor-left-panel-width" &&
      Number.isFinite(val) &&
      val >= 220 &&
      val <= 460
    ) {
      left = val;
    }
    if (
      key === "morph:editor-right-panel-width" &&
      Number.isFinite(val) &&
      val >= 280 &&
      val <= 640
    ) {
      right = val;
    }
  }
  return { left, right };
}
