/**
 * The address a Live Preview container's port is reached at inside the
 * Worker: `<port>-<previewId>-<token>.<preview host>`, the form the Sandbox
 * SDK gives its own, so every check of one holds for both container classes.
 * It never leaves the Worker (preview-access-sandbox.ts).
 */
export type PreviewContainerRoute = Readonly<{
  port: number;
  previewId: string;
  token: string;
}>;

const ID = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const LABEL = new RegExp(`^(\\d{4,5})-(${ID})-([a-z0-9_]{1,63})$`);

/** Container ports a preview may be reached at. */
export const isPreviewPort = (port: number) =>
  Number.isInteger(port) && port >= 1024 && port <= 65535;

export function previewContainerUrl(
  route: PreviewContainerRoute,
  hostname: string,
): string {
  const local = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::|$)/.test(hostname);
  const url = new URL(`${local ? "http" : "https"}://${hostname}`);
  const label = `${route.port}-${route.previewId}-${route.token}`;
  if (!isPreviewPort(route.port) || !LABEL.test(label) || label.length > 63) {
    throw new Error("PREVIEW_ADDRESS_INVALID");
  }
  url.hostname = `${label}.${url.hostname}`;
  return url.toString();
}

export function previewContainerRoute(
  hostname: string,
): PreviewContainerRoute | null {
  const dot = hostname.indexOf(".");
  const found = dot === -1 ? null : LABEL.exec(hostname.slice(0, dot));
  if (!found || !isPreviewPort(Number(found[1]))) return null;
  return { port: Number(found[1]), previewId: found[2]!, token: found[3]! };
}

/** What the router tells the Durable Object; never sent into the container. */
export const PREVIEW_CONTAINER_PORT_HEADER = "x-morph-container-port";
export const PREVIEW_CONTAINER_TOKEN_HEADER = "x-morph-container-token";
