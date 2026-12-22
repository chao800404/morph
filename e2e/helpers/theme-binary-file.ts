import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";

import { expect, type Page } from "@playwright/test";

import { BUILDS, serverFn } from "../native-acceptance";

type Scope = Readonly<{ storefrontId: string; themeId: string }>;
type Stored = { id: string; version: number; blobDigest: string };

export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** Bytes from the storefront at `origin`, by Host, as a browser would ask. */
export function storefrontBytes(
  origin: string,
  path: string,
): Promise<{ status: number; sha256: string }> {
  const url = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: url.port,
        path: url.pathname + url.search,
        headers: { host: url.host },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 0,
            sha256: sha256(Buffer.concat(chunks)),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/** Writes a binary file through the entry Code mode's upload uses. */
export async function uploadThemeFile(
  page: Page,
  scope: Scope,
  path: string,
  bytes: Uint8Array,
  replacing: Pick<Stored, "id" | "version"> | null,
  generation = 0,
): Promise<Stored> {
  const send = (expectedSourceGeneration: number) =>
    page.request.post(
      `/api/storefront/theme-binary-file?${new URLSearchParams({
        ...scope,
        path,
        expectedSourceGeneration: String(expectedSourceGeneration),
        ...(replacing
          ? {
              expectedFileId: replacing.id,
              expectedVersion: String(replacing.version),
            }
          : { expectMissing: "1" }),
      })}`,
      {
        headers: {
          "content-type": "application/octet-stream",
          // A write must name the CMS origin; see same-origin-write.ts.
          origin: new URL(page.url()).origin,
        },
        data: Buffer.from(bytes),
      },
    );
  let response = await send(generation);
  if (response.status() === 409) {
    const { message } = (await response.json()) as { message: string };
    const current = /source generation is (\d+)/.exec(message);
    if (current) response = await send(Number(current[1]));
  }
  expect(response.status(), await response.text()).toBe(200);
  const { data } = (await response.json()) as { data: Stored };
  return data;
}

/** Which earlier build a build is, with only its `public/` files replaced; null when it compiled. */
export async function publicFilesOnly(
  page: Page,
  scope: Scope,
  buildId: string,
): Promise<{ from: string; files: string[] } | null> {
  const answer = (await serverFn(page, BUILDS, "getThemeBuild", {
    ...scope,
    buildId,
  })) as {
    success: boolean;
    data: {
      diagnosticsJson: {
        publicFilesOnly?: { from: string; files: string[] };
      } | null;
    };
  };
  expect(answer.success).toBe(true);
  return answer.data.diagnosticsJson?.publicFilesOnly ?? null;
}
