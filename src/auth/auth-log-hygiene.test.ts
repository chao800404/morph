import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeHttpMethod,
  describePeer,
  describeRequestRoute,
  logBetterAuthMessage,
} from "./auth-log-labels";

const SECRET = "tok_SECRET123";
const URL_TEXT = `https://evil.example/cb?token=${SECRET}&next=/x`;

function capture() {
  const lines: string[] = [];
  // util.inspect, not JSON: JSON drops an Error's message and stack.
  const sink = (...a: unknown[]) =>
    void lines.push(
      a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" "),
    );
  vi.spyOn(console, "error").mockImplementation(sink);
  vi.spyOn(console, "warn").mockImplementation(sink);
  vi.spyOn(console, "info").mockImplementation(sink);
  vi.spyOn(console, "debug").mockImplementation(sink);
  vi.spyOn(console, "log").mockImplementation(sink);
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe("Better Auth logger", () => {
  it("names the rejection without the URL, query or trusted origins", () => {
    const lines = capture();
    logBetterAuthMessage("error", `Invalid callbackURL: ${URL_TEXT}`);
    logBetterAuthMessage(
      "info",
      `If it's a valid URL, please add ${URL_TEXT} to trustedOrigins in your auth config\n`,
      `Current list of trustedOrigins: ${URL_TEXT}`,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("callback URL rejected (origin mismatch)");
    expect(lines[1]).toContain("trusted-origins hint withheld");
    for (const line of lines) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain("evil.example");
      expect(line).not.toContain("token");
    }
  });

  it("never prints error objects or unknown messages", () => {
    const lines = capture();
    const error = Object.assign(new Error(`boom ${SECRET}`), {
      stack: `stack ${SECRET}`,
    });
    logBetterAuthMessage("error", "INTERNAL_SERVER_ERROR", error);
    logBetterAuthMessage("warn", `something with ${SECRET}`, error, URL_TEXT);
    logBetterAuthMessage("debug", { notAString: SECRET });
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("message withheld");
    for (const line of lines) expect(line).not.toContain(SECRET);
  });
});

describe("request log labels", () => {
  it("allowlists the method", () => {
    expect(describeHttpMethod("POST")).toBe("POST");
    expect(describeHttpMethod(`X-${SECRET}`)).toBe("other");
    expect(describeHttpMethod(undefined)).toBe("other");
  });

  it("reduces the peer to local or remote", () => {
    expect(describePeer("127.0.0.1")).toBe("local");
    expect(describePeer("::1")).toBe("local");
    expect(describePeer("203.0.113.9")).toBe("remote");
    expect(describePeer(undefined)).toBe("remote");
  });

  it("labels a route without echoing the path", () => {
    expect(describeRequestRoute("/api/auth/sign-in/email")).toBe(
      "auth/sign-in",
    );
    expect(describeRequestRoute(`/api/auth/reset-password/${SECRET}`)).toBe(
      "auth/reset-password",
    );
    expect(describeRequestRoute(`/api/auth/${SECRET}`)).toBe("auth/other");
    expect(describeRequestRoute(`/admin/${SECRET}`)).toBe("other");
  });
});
