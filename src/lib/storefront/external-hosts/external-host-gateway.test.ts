import { expect, it, vi } from "vitest";
import {
  answerExternalHostGateway,
  EXTERNAL_HOST_GATEWAY,
  isExternalHostGateway,
} from "./external-host-gateway";

const ask = (url: string | null, init: RequestInit = {}) =>
  new Request(EXTERNAL_HOST_GATEWAY, {
    ...init,
    headers: {
      ...(url === null ? {} : { "x-morph-external-url": url }),
      authorization: "Bearer a",
    },
  });

it("asks for the named address, as the site asked", async () => {
  const answer = vi.fn(async (asked: Request) => ({
    kind: "answered" as const,
    response: new Response(`${asked.method} ${await asked.text()}`, {
      status: 201,
      headers: { "x-morph-external-refused": "NOT_APPROVED", "x-own": "1" },
    }),
  }));
  const response = await answerExternalHostGateway(
    ask("https://api.example.com/a?b=c", { method: "POST", body: "hi" }),
    answer,
  );
  const asked = answer.mock.calls[0]![0];
  expect(asked.url).toBe("https://api.example.com/a?b=c");
  expect(asked.headers.get("authorization")).toBe("Bearer a");
  expect(response.status).toBe(201);
  expect(await response.text()).toBe("POST hi");
  // A host cannot speak for Morph.
  expect(response.headers.get("x-morph-external-refused")).toBeNull();
  expect(response.headers.get("x-own")).toBe("1");
});

it("says why there is no answer", async () => {
  const response = await answerExternalHostGateway(
    ask("https://api.example.com/"),
    async () => ({ kind: "refused", reason: "NOT_APPROVED" }),
  );
  expect(response.status).toBe(403);
  expect(response.headers.get("x-morph-external-refused")).toBe("NOT_APPROVED");
});

it("refuses a request that names no address", async () => {
  const answer = vi.fn();
  for (const url of [null, "", "not a url"])
    expect((await answerExternalHostGateway(ask(url), answer)).status).toBe(
      400,
    );
  expect(answer).not.toHaveBeenCalled();
});

it("knows its own host", () => {
  expect(isExternalHostGateway(ask(null))).toBe(true);
  expect(
    isExternalHostGateway(new Request("http://files.morph.internal")),
  ).toBe(false);
});
