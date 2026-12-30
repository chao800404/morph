import { expect, it, vi } from "vitest";
import {
  fillSecretPlaceholders,
  siteSecretPlaceholder,
} from "./site-secret-placeholder";

const KEY = siteSecretPlaceholder("API_KEY");
const values = vi.fn(
  async (names: readonly string[]) =>
    new Map(
      [["API_KEY", "real-value"] as const].filter(([name]) =>
        names.includes(name),
      ),
    ),
);
async function fill(init: Record<string, string>) {
  const headers = new Headers(init);
  await fillSecretPlaceholders(headers, values);
  return Object.fromEntries(headers);
}

it("puts the value where the site put the placeholder", async () => {
  expect(
    await fill({ authorization: `Bearer ${KEY}`, "x-key": KEY, accept: "a" }),
  ).toEqual({
    authorization: "Bearer real-value",
    "x-key": "real-value",
    accept: "a",
  });
});

it("reads and writes Basic credentials", async () => {
  expect(
    await fill({ authorization: `Basic ${btoa(`user:${KEY}`)}` }),
  ).toEqual({ authorization: `Basic ${btoa("user:real-value")}` });
});

it("leaves a placeholder nobody attached, and asks for no value without one", async () => {
  const other = siteSecretPlaceholder("OTHER");
  expect(await fill({ "x-key": other })).toEqual({ "x-key": other });
  values.mockClear();
  await fill({ authorization: "Basic !!", accept: "a" });
  expect(values).not.toHaveBeenCalled();
});
