/**
 * A site's own rule on who may frame it, extended to the Morph editor on the
 * editor's preview hosts.
 *
 * The editor shows Live Preview and Build Preview in a frame of its own
 * origin, so a site that sends `X-Frame-Options` or `frame-ancestors` — as a
 * hardened site should — was a blank panel there. Only those two rules are
 * touched, only on a preview host, and only by naming Morph's own origins
 * beside what the site allows: every other origin the site refuses stays
 * refused, the rest of its policy is sent as written, and the published site
 * is not involved. A response that says nothing about framing is returned as
 * it is.
 */
export function framableByMorph(
  response: Response,
  appOrigins: readonly string[],
): Response {
  if (!appOrigins.length) return response;
  const policy = response.headers.get("content-security-policy");
  const options = response.headers.get("x-frame-options");
  const extended = policy === null ? null : extendPolicies(policy, appOrigins);
  // A browser ignores `X-Frame-Options` where a policy names ancestors.
  const added =
    options === null || extended?.namesAncestors
      ? null
      : ancestorsFor(options, appOrigins);
  if (options === null && !extended?.namesAncestors) return response;

  const headers = new Headers(response.headers);
  headers.delete("x-frame-options");
  if (extended) headers.set("content-security-policy", extended.value);
  // A second policy of its own: it cannot loosen the first.
  if (added) headers.append("content-security-policy", added);
  // A WebSocket upgrade is answered with its socket; a rebuilt response has
  // to carry it on, or the upgrade would be lost.
  const webSocket = (response as { webSocket?: unknown }).webSocket;
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    ...(webSocket ? { webSocket } : {}),
  } as ResponseInit);
}

/**
 * Every policy of a `Content-Security-Policy` value, comma separated as
 * joined headers are, with Morph's origins added to its `frame-ancestors`.
 */
function extendPolicies(
  value: string,
  appOrigins: readonly string[],
): { value: string; namesAncestors: boolean } {
  let namesAncestors = false;
  const policies = value.split(",").map((policy) => {
    // Only a policy's first directive of a name counts.
    let found = false;
    return policy
      .split(";")
      .map((directive) => {
        const [name, ...sources] = directive.trim().split(/\s+/);
        if (found || name?.toLowerCase() !== "frame-ancestors")
          return directive;
        found = true;
        namesAncestors = true;
        return ` ${name} ${[
          ...sources.filter((source) => source.toLowerCase() !== "'none'"),
          ...appOrigins,
        ].join(" ")}`;
      })
      .join(";")
      .trim();
  });
  return { value: policies.join(", "), namesAncestors };
}

/**
 * The `frame-ancestors` that says what an `X-Frame-Options` value says, with
 * Morph's origins added. `null` for a value browsers ignore.
 */
function ancestorsFor(
  options: string,
  appOrigins: readonly string[],
): string | null {
  const values = new Set(
    options.split(",").map((value) => value.trim().toLowerCase()),
  );
  // Browsers refuse the frame when the values are recognised but disagree.
  if (values.has("deny") || (values.has("sameorigin") && values.size > 1))
    return `frame-ancestors ${appOrigins.join(" ")}`;
  if (values.has("sameorigin"))
    return `frame-ancestors 'self' ${appOrigins.join(" ")}`;
  return null;
}
