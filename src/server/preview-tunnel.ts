// cloudflare/workerd#7597. A HEAD, 204 or empty redirect on a fresh
// pooled tunnel can break the next request (even a write). Name the four
// cached ports before the SDK sees the container so preview traffic gets
// fresh tunnels. getTcpPort only obtains handles, with no connections or
// exposed listeners. Remove once workerd fixes reuse and the idle test passes.
export function reservePreviewTunnelSlots(
  container: DurableObjectState["container"],
) {
  if (!container) return;
  for (let port = 1; port <= 4; port++) container.getTcpPort(port);
}
