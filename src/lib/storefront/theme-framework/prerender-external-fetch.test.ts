import { expect, it } from "vitest";
import {
  EXTERNAL_HOST_REFUSED_HEADER,
  EXTERNAL_HOST_URL_HEADER,
} from "../external-hosts/external-host-gateway";
import { fetchPrerenderExternal } from "./prerender-external-fetch";

type Sent = { url: string; method: string; headers: Headers; body: string };

/** What the build's server would answer, one after another. */
async function run(
  answers: Response[],
  url = "https://api.example.com/items#top",
  init: RequestInit = {},
) {
  const sent: Sent[] = [];
  // As written into the bundle: from its source, with nothing around it.
  const own = new Function(
    `return (${fetchPrerenderExternal.toString()});`,
  )() as typeof fetchPrerenderExternal;
  const response = await own({
    request: new Request(url, init),
    forwardUrl: "http://127.0.0.1:1/x",
    send: async (_url, options) => {
      const headers = new Headers(options.headers);
      sent.push({
        url: headers.get(EXTERNAL_HOST_URL_HEADER)!,
        method: options.method!,
        headers,
        body: options.body
          ? new TextDecoder().decode(options.body as ArrayBuffer)
          : "",
      });
      return answers[sent.length - 1]!;
    },
  }).catch((error: Error) => error);
  return { sent, response };
}
const to = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

it("answers with the host's own status, as fetch does", async () => {
  const { sent, response } = await run([new Response("no", { status: 500 })]);
  expect(sent[0]!.url).toBe("https://api.example.com/items");
  expect(response).toMatchObject({
    status: 500,
    url: "https://api.example.com/items",
    redirected: false,
  });
});

it("throws for a host nobody allowed, and says where to allow it", async () => {
  const { response } = await run([
    new Response(null, {
      status: 403,
      headers: { [EXTERNAL_HOST_REFUSED_HEADER]: "NOT_APPROVED" },
    }),
  ]);
  expect((response as Error).message).toContain(
    "https://api.example.com is not allowed while prerendering",
  );
  expect((response as Error).message).toContain("Settings > External hosts");
});

it("asks again for each redirect, without the first host's credentials", async () => {
  const { sent, response } = await run(
    [to("/next"), to("https://cdn.example.net/a"), new Response("ok")],
    undefined,
    { headers: { authorization: "Bearer a", accept: "text/plain" } },
  );
  expect(sent.map((one) => one.url)).toEqual([
    "https://api.example.com/items",
    "https://api.example.com/next",
    "https://cdn.example.net/a",
  ]);
  expect(sent[1]!.headers.get("authorization")).toBe("Bearer a");
  expect(sent[2]!.headers.get("authorization")).toBeNull();
  expect(sent[2]!.headers.get("accept")).toBe("text/plain");
  expect(response).toMatchObject({ redirected: true });
});

it("keeps or drops the body as a redirect says", async () => {
  const post = { method: "POST", body: "a=1" };
  const kept = await run([to("/b", 307), new Response("ok")], undefined, post);
  expect(kept.sent[1]).toMatchObject({ method: "POST", body: "a=1" });
  const dropped = await run([to("/b"), new Response("ok")], undefined, post);
  expect(dropped.sent[1]).toMatchObject({ method: "GET", body: "" });
  expect(dropped.sent[1]!.headers.get("content-type")).toBeNull();
});

it("leaves a redirect to the site that asked for it, and ends a loop", async () => {
  const manual = await run([to("/b")], undefined, { redirect: "manual" });
  expect(manual.response).toMatchObject({ status: 302 });
  const loop = await run(Array.from({ length: 30 }, () => to("/items")));
  expect(loop.sent).toHaveLength(21);
  expect((loop.response as Error).message).toContain("too many times");
});
