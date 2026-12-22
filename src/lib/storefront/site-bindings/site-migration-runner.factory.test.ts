import { afterEach, describe, expect, it, vi } from "vitest";
import { createSiteMigrationRunnerFactory } from "./site-migration-runner.factory";

const TOKEN = "token-that-must-not-leak";
const ACCOUNT = "account-1";
const target = {
  bindingName: "DB",
  databaseId: "2f492a71-a681-4c5d-adfa-a3429f3f4e59",
  databaseName: "site-db",
};
const file = { name: "0001_a.sql", sql: "CREATE TABLE a (id);", sha256: "x" };

function container(applied: readonly string[] = ["0001_from_container.sql"]) {
  const session = {
    mkdir: vi.fn(async () => ({})),
    writeFile: vi.fn(async () => ({})),
    exec: vi.fn(async (command: string) => ({
      success: true,
      stdout: command.includes(" execute ")
        ? JSON.stringify([
            { success: true, results: applied.map((name) => ({ name })) },
          ])
        : "",
      stderr: "",
    })),
    destroy: vi.fn(async () => {}),
  };
  const getSandbox = vi.fn(async () => session);
  return { session, getSandbox };
}

async function runnerWith(
  answer: () => Promise<Response>,
  box = container(),
) {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) => answer(),
  );
  const runner = await createSiteMigrationRunnerFactory(
    {
      Sandbox: {},
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    },
    {
      sandboxProvider: { getSandbox: box.getSandbox } as never,
      fetch: fetchMock as never,
    },
  )({ storefrontId: "store", releaseId: "release" });
  return { runner: runner!, fetchMock, ...box };
}

const json = (body: unknown, status = 200) => async () =>
  new Response(JSON.stringify(body), { status });

describe("createSiteMigrationRunnerFactory", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads what is applied without starting a container", async () => {
    const { runner, fetchMock, getSandbox, session } = await runnerWith(
      json({
        success: true,
        result: [
          {
            success: true,
            results: [{ name: "0001_a.sql" }, { name: "0002_b.sql" }],
          },
        ],
      }),
    );
    expect(await runner.readApplied(target)).toEqual({
      ok: true,
      names: ["0001_a.sql", "0002_b.sql"],
    });
    await runner.close?.();

    expect(getSandbox).not.toHaveBeenCalled();
    expect(session.destroy).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${target.databaseId}/query`,
    );
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      sql: "SELECT name FROM d1_migrations ORDER BY id",
    });
  });

  it("takes a database without the migrations table as one with none applied", async () => {
    const { runner, getSandbox } = await runnerWith(
      json(
        {
          success: false,
          result: [],
          errors: [
            {
              code: 7500,
              message: "no such table: d1_migrations: SQLITE_ERROR",
            },
          ],
        },
        400,
      ),
    );
    expect(await runner.readApplied(target)).toEqual({ ok: true, names: [] });
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an error that is not a missing table",
      json(
        {
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        },
        403,
      ),
    ],
    [
      "another missing table",
      json(
        {
          success: false,
          errors: [{ code: 7500, message: "no such table: other: SQLITE_ERROR" }],
        },
        400,
      ),
    ],
    [
      "a missing table beside a second error",
      json(
        {
          success: false,
          errors: [
            {
              code: 7500,
              message: "no such table: d1_migrations: SQLITE_ERROR",
            },
            { code: 1, message: "more" },
          ],
        },
        400,
      ),
    ],
    [
      "a missing table in an answer that is a server error",
      json(
        {
          success: false,
          errors: [
            {
              code: 7500,
              message: "no such table: d1_migrations: SQLITE_ERROR",
            },
          ],
        },
        500,
      ),
    ],
    ["a page that is not JSON", async () => new Response("<html>", { status: 502 })],
    [
      "a row without a name",
      json({ success: true, result: [{ success: true, results: [{}] }] }),
    ],
    [
      "a request that fails",
      async () => {
        throw new Error(`refused ${TOKEN}`);
      },
    ],
  ])("asks Wrangler in the container for %s", async (_name, answer) => {
    const { runner, getSandbox, session } = await runnerWith(answer);
    expect(await runner.readApplied(target)).toEqual({
      ok: true,
      names: ["0001_from_container.sql"],
    });
    expect(getSandbox).toHaveBeenCalledTimes(1);
    await runner.close?.();
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it("refuses a target that is not a D1 id before asking anyone", async () => {
    const { runner, fetchMock, getSandbox } = await runnerWith(json({}));
    expect(
      await runner.readApplied({ ...target, databaseId: "../other" }),
    ).toMatchObject({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSandbox).not.toHaveBeenCalled();
  });

  it("starts one container for the migrations that are pending, and ends it", async () => {
    const box = container([file.name]);
    const { runner, getSandbox, session } = await runnerWith(
      json({ success: true, result: [{ success: true, results: [] }] }),
      box,
    );
    expect(await runner.readApplied(target)).toEqual({ ok: true, names: [] });
    expect(await runner.dryRun({ files: [file] })).toEqual({ ok: true });
    expect(await runner.applyRemote(target, [file])).toEqual({ ok: true });
    await runner.close?.();
    expect(getSandbox).toHaveBeenCalledTimes(1);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it("ends a container it asked for even when the command in it failed", async () => {
    const box = container();
    box.session.mkdir.mockRejectedValue(new Error("lost"));
    const { runner, session } = await runnerWith(json({}), box);
    await expect(runner.dryRun({ files: [file] })).rejects.toThrow("lost");
    await runner.close?.();
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it("is null without the container binding or credentials", async () => {
    for (const bindings of [
      {},
      { Sandbox: {} },
      { Sandbox: {}, CLOUDFLARE_API_TOKEN: TOKEN },
    ]) {
      expect(
        await createSiteMigrationRunnerFactory(bindings)({
          storefrontId: "store",
          releaseId: "release",
        }),
      ).toBeNull();
    }
  });
});
