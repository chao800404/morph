import type { ExternalHostAnswer } from "./external-host-policy";

/**
 * How a build container reads a host an admin allowed. The container asks
 * this internal host over HTTP, naming the address it wants, and the Worker
 * answers by the same policy as a preview's requests. The build keeps its own
 * network for its packages, and nothing about certificates changes in it.
 */
export const EXTERNAL_HOST_GATEWAY = "http://external.morph.internal";
/** The address asked for. The prerender's own code names it too, as text. */
export const EXTERNAL_HOST_URL_HEADER = "x-morph-external-url";
/** Why there is no answer from the host; absent when there is one. */
export const EXTERNAL_HOST_REFUSED_HEADER = "x-morph-external-refused";

export const isExternalHostGateway = (request: Request) =>
  new URL(request.url).hostname === new URL(EXTERNAL_HOST_GATEWAY).hostname;

export async function answerExternalHostGateway(
  request: Request,
  answer: (request: Request) => Promise<ExternalHostAnswer>,
): Promise<Response> {
  let asked: Request;
  try {
    asked = new Request(
      request.headers.get(EXTERNAL_HOST_URL_HEADER) ?? "",
      request,
    );
  } catch {
    return new Response(null, { status: 400 });
  }
  const answered = await answer(asked);
  if (answered.kind === "refused") {
    return new Response(null, {
      status: 403,
      headers: { [EXTERNAL_HOST_REFUSED_HEADER]: answered.reason },
    });
  }
  // Only Morph says a host was refused.
  const response = new Response(answered.response.body, answered.response);
  response.headers.delete(EXTERNAL_HOST_REFUSED_HEADER);
  return response;
}
