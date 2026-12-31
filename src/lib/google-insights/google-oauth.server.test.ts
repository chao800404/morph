// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  finishGoogleSignIn,
  googleAccessToken,
  googleSignInUrl,
} from "./google-oauth.server";

const client = {
  clientId: "id.apps.googleusercontent.com",
  clientSecret: "hush",
};
const redirectUri = "https://cms.example/dashboard/google-callback";
const idToken = (claims: object) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

function google(body: object, status = 200) {
  const calls: { url: string; sent: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      sent: Object.fromEntries(new URLSearchParams(String(init.body))),
    });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return { calls, deps: { fetch: fetcher } };
}

describe("signing in with Google", () => {
  it("asks for lasting access, to read only", () => {
    const url = new URL(
      googleSignInUrl({ clientId: client.clientId, redirectUri, state: "s1" }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    const asked = Object.fromEntries(url.searchParams);
    expect(asked).toMatchObject({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      access_type: "offline",
      state: "s1",
    });
    expect(asked.scope!.split(" ")).toEqual([
      "openid",
      "email",
      "https://www.googleapis.com/auth/analytics.readonly",
      "https://www.googleapis.com/auth/webmasters.readonly",
    ]);
    expect(url.href).not.toContain("hush");
  });

  it("trades the code for the account's lasting permission", async () => {
    const { calls, deps } = google({
      access_token: "a",
      refresh_token: "r",
      id_token: idToken({ sub: "1", email: "owner@example.com" }),
    });
    expect(
      await finishGoogleSignIn({ client, code: "c", redirectUri }, deps),
    ).toEqual({
      subject: "1",
      email: "owner@example.com",
      refreshToken: "r",
      canEdit: false,
      canAdvertise: false,
      canSell: false,
      canAddSite: false,
    });
    expect(calls).toEqual([
      {
        url: "https://oauth2.googleapis.com/token",
        sent: {
          client_id: client.clientId,
          client_secret: "hush",
          grant_type: "authorization_code",
          code: "c",
          redirect_uri: redirectUri,
        },
      },
    ]);
  });

  it("asks to change Analytics only when told, and says what was allowed", async () => {
    const edit = "https://www.googleapis.com/auth/analytics.edit";
    const url = new URL(
      googleSignInUrl({
        clientId: client.clientId,
        redirectUri,
        state: "s1",
        more: "analytics",
      }),
    );
    expect(url.searchParams.get("scope")!.split(" ")).toContain(edit);
    const { deps } = google({
      access_token: "a",
      refresh_token: "r",
      id_token: idToken({ sub: "1", email: "owner@example.com" }),
      scope: `openid ${edit}`,
    });
    expect(
      await finishGoogleSignIn({ client, code: "c", redirectUri }, deps),
    ).toMatchObject({ canEdit: true });
  });

  it.each([
    [
      { access_token: "a", id_token: idToken({ sub: "1", email: "a@b.co" }) },
      200,
      "lasting access",
    ],
    [{ access_token: "a", refresh_token: "r" }, 200, "lasting access"],
    [{ error: "invalid_grant" }, 400, "expired"],
    [{ error: "invalid_client" }, 401, "client secret"],
  ])("says why it did not connect", async (body, status, message) => {
    const { deps } = google(body, status);
    await expect(
      finishGoogleSignIn({ client, code: "c", redirectUri }, deps),
    ).rejects.toMatchObject({
      name: "GoogleAccessError",
      message: expect.stringContaining(message),
    });
  });

  it("says when the permission has ended", async () => {
    const { deps } = google({ error: "invalid_grant" }, 400);
    await expect(googleAccessToken(client, "r", deps)).rejects.toThrow(
      "Google's permission has ended. Connect again.",
    );
  });
});
