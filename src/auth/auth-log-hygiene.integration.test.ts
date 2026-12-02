// @vitest-environment node
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { env } from "cloudflare:workers";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getPlatformProxy } from "wrangler";

/**
 * What reaches the console when Better Auth answers a request, through the
 * real configuration (`createAuth`), Better Auth's own router and Better Call,
 * on a real local D1. The unit tests in auth-log-hygiene.test.ts call the log
 * helpers directly; these prove the library actually routes through them.
 *
 * Every console argument is rendered with `util.inspect` (not JSON), so an
 * Error's message and stack are visible to the assertions if anything logs
 * the object itself.
 */

const SECRET = "tok_SECRET_log_hygiene_9f3a";
const AUTH_SECRET = "log-hygiene-integration-secret-0123456789";
const ORIGIN = "http://localhost:3000";

const mail = vi.hoisted(() => ({ fail: false, attempts: 0 }));
vi.mock("@/lib/email", () => ({
  sendAuthVerificationEmail: async () => {
    mail.attempts += 1;
    if (mail.fail)
      throw new Error(`smtp refused ${"tok_SECRET_log_hygiene_9f3a"}`);
  },
  sendPasswordResetEmail: async () => {
    if (mail.fail)
      throw new Error(`smtp refused ${"tok_SECRET_log_hygiene_9f3a"}`);
  },
}));

const MIGRATIONS = join(process.cwd(), "drizzle");
let d1: D1Database;
let dispose: () => Promise<void>;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "auth-log-hygiene-"));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "auth-log-hygiene",
      compatibility_date: "2025-09-02",
      d1_databases: [
        {
          binding: "DATABASE",
          database_name: "alh",
          database_id: "00000000-0000-0000-0000-000000000000",
        },
      ],
    }),
  );
  const proxy = await getPlatformProxy({
    configPath: join(dir, "wrangler.json"),
    persist: { path: join(dir, "state") },
  });
  d1 = (proxy.env as { DATABASE: D1Database }).DATABASE;
  dispose = () => proxy.dispose();
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()) {
    for (const statement of readFileSync(join(MIGRATIONS, file), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) await d1.prepare(statement.trim()).run();
    }
  }
  (env as unknown as { DATABASE: D1Database }).DATABASE = d1;
}, 120_000);

afterAll(async () => {
  await dispose?.();
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  mail.fail = false;
  mail.attempts = 0;
  vi.restoreAllMocks();
});

async function auth() {
  const { createAuth } = await import("@/auth");
  return createAuth({ DATABASE: d1, BETTER_AUTH_SECRET: AUTH_SECRET }, ORIGIN);
}

/** Every console line, each argument rendered with util.inspect. */
function captureConsole() {
  const lines: string[] = [];
  const sink = (...args: unknown[]) =>
    void lines.push(
      args
        .map((a) => (typeof a === "string" ? a : inspect(a, { depth: 5 })))
        .join(" "),
    );
  for (const method of ["error", "warn", "info", "debug", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(sink);
  }
  return lines;
}

function expectNoLeak(lines: string[]) {
  for (const line of lines) {
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("evil.example");
    expect(line).not.toMatch(/\n\s+at /); // no stack trace
  }
}

describe("Better Auth request logging", () => {
  it("a refused Content-Type does not print the header's value", async () => {
    const a = await auth();
    const lines = captureConsole();
    const response = await a.handler(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": `text/plain; next=https://evil.example/?t=${SECRET}`,
        },
        body: "x",
      }),
    );
    expectNoLeak(lines);
    // The 415 body echoes the client's own header back to that client; only
    // the logs are in scope here.
    expect(response.status).toBe(415);
  });

  it("a non-API error thrown inside an endpoint prints neither its message nor its stack", async () => {
    const a = await auth();
    const lines = captureConsole();
    const context = await a.$context;
    vi.spyOn(context.internalAdapter, "findUserByEmail").mockRejectedValue(
      new Error(`storage refused ${SECRET}`),
    );
    const response = await a.handler(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          email: "storage-fail@example.test",
          password: "correct horse battery staple",
        }),
      }),
    );
    expectNoLeak(lines);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(SECRET);
    // The failure is still reported, by a constant label.
    expect(lines.some((l) => l.includes("[better-auth]"))).toBe(true);
  });

  it("a failed OTP delivery prints neither the error's message nor its stack", async () => {
    const a = await auth();
    mail.fail = true;
    const lines = captureConsole();
    const response = await a.handler(
      new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          email: "otp-fail@example.test",
          type: "sign-in",
        }),
      }),
    );
    expectNoLeak(lines);
    // Delivery was attempted and failed; Better Auth still answers success
    // (the send runs through runInBackgroundOrAwait) and logs the failure
    // through the configured logger, as a fixed category.
    expect(mail.attempts).toBe(1);
    expect(response.status).toBe(200);
    expect(
      lines.some((l) => l.includes("[better-auth] background task failed")),
    ).toBe(true);
  });

  it("a rejected callback URL is reported without the URL", async () => {
    const a = await auth();
    // Better Auth skips its origin check under a test runner; this request is
    // about what the check logs, so the check runs as it does when deployed.
    const context = await a.$context;
    vi.spyOn(context, "skipOriginCheck", "get").mockReturnValue(false);
    const lines = captureConsole();
    const response = await a.handler(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: "unrelated=1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "nobody@example.test",
          password: "correct horse battery staple",
          callbackURL: `https://evil.example/cb?token=${SECRET}`,
        }),
      }),
    );
    expectNoLeak(lines);
    expect(response.status).toBe(403);
    expect(lines.some((l) => l.includes("callback URL rejected"))).toBe(true);
  });
});

let userSeq = 0;
/** A real account and its sign-in cookies. */
async function signedInCookies(a: Awaited<ReturnType<typeof auth>>) {
  userSeq += 1;
  const email = `log-hygiene-${userSeq}-${Date.now()}@example.test`;
  const password = "correct horse battery staple";
  await a.api.signUpEmail({ body: { email, password, name: "Log hygiene" } });
  const signIn = await a.api.signInEmail({
    body: { email, password },
    returnHeaders: true,
  });
  const cookies = signIn.headers.getSetCookie().map((c) => c.split(";")[0]!);
  return { email, password, cookies };
}

// Two library paths that wrote to the console directly in better-auth 1.6.23
// and no Better Auth option could reach (Codex log-hygiene review r2). Both go
// through the configured logger, or are not taken, from 1.7.29 on.
describe("Better Auth library paths outside the router", () => {
  it("a malformed session_data cookie is not printed, nor its parse error", async () => {
    const a = await auth();
    const { cookies } = await signedInCookies(a);
    const token = cookies.find((c) => c.includes("session_token="));
    expect(token).toBeDefined();
    const dataName = token!
      .split("=")[0]!
      .replace("session_token", "session_data");
    const malformed = Buffer.from(`{"session": ${SECRET}`).toString(
      "base64url",
    );
    const lines = captureConsole();
    const response = await a.handler(
      new Request(`${ORIGIN}/api/auth/get-session`, {
        headers: {
          origin: ORIGIN,
          cookie: [...cookies, `${dataName}=${malformed}`].join("; "),
        },
      }),
    );
    expectNoLeak(lines);
    expect(lines.join("\n")).not.toMatch(/SyntaxError|Error parsing JSON/);
    // The session still resolves from the token; the cookie cache is off.
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user: expect.any(Object) });
  });

  it("a failed account lookup during sign-in prints neither the error nor the query", async () => {
    const a = await auth();
    const { email, password } = await signedInCookies(a);
    const user = await d1
      .prepare("SELECT id FROM users WHERE email = ?")
      .bind(email)
      .first<{ id: string }>();
    // A real query failure on the joined table: the account lookup Better
    // Auth runs as a fallback join for email sign-in.
    await d1.prepare("ALTER TABLE accounts RENAME TO accounts_offline").run();
    try {
      const lines = captureConsole();
      const response = await a.handler(
        new Request(`${ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
        }),
      );
      expect(response.status).toBe(500);
      expectNoLeak(lines);
      for (const line of lines) {
        expect(line).not.toContain(email);
        expect(line).not.toContain(user!.id);
        expect(line).not.toMatch(/no such table/i);
      }
    } finally {
      await d1.prepare("ALTER TABLE accounts_offline RENAME TO accounts").run();
    }
  });
});
