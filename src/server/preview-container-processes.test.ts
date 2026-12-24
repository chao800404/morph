// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  killProcessCommand,
  listProcessesCommand,
  newPreviewProcessId,
  parseProcessList,
  processLogCommand,
  PROCESS_PORT_EXITED,
  PROCESS_PORT_TIMEOUT,
  startProcessCommand,
  waitForPortCommand,
} from "./preview-container-processes";

// The container is Linux; macOS has no `setsid`.
const linux = process.platform === "linux";

describe.runIf(linux)(
  "processes in a preview container, on a real shell",
  () => {
    const root = mkdtempSync(join(tmpdir(), "morph-processes-"));
    const started: string[] = [];
    const run = (argv: string[]) => {
      const ran = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
      return { code: ran.status, stdout: ran.stdout };
    };
    const start = (command: string) => {
      const id = newPreviewProcessId();
      started.push(id);
      expect(run(startProcessCommand(id, command, root)).code).toBe(0);
      return id;
    };
    const state = (id: string) =>
      parseProcessList(run(listProcessesCommand(root)).stdout).find(
        (entry) => entry.id === id,
      );
    const until = async (id: string, status: string) => {
      for (let tries = 0; tries < 100; tries += 1) {
        if (state(id)?.status === status) return state(id);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return state(id);
    };
    const freePort = () =>
      new Promise<number>((resolve) => {
        const server = createServer().listen(0, () => {
          const { port } = server.address() as { port: number };
          server.close(() => resolve(port));
        });
      });
    afterAll(() => {
      for (const id of started) run(killProcessCommand(id, root));
      rmSync(root, { recursive: true, force: true });
    });

    it("lists nothing where nothing was started", () => {
      expect(run(listProcessesCommand(join(root, "none"))).stdout).toBe("");
    });

    it("outlives the command that started it, and keeps its command exactly", async () => {
      const command = `node -e 'setInterval(() => {}, 1000)' "a b" '$HOME' é\n# second line`;
      const id = start(command);
      expect(state(id)).toEqual({
        id,
        command,
        status: "running",
        exitCode: null,
      });
    });

    it("shows its command only on the process that runs it, not on what waits for that", async () => {
      const mark = `31.${process.pid}`;
      const id = start(`sh -c 'true && exec sleep ${mark}'`);
      const named = () =>
        run(["ps", "-eo", "args="])
          .stdout.split("\n")
          .filter((line) => line.includes(mark));
      for (
        let tries = 0;
        tries < 50 && !named().includes(`sleep ${mark}`);
        tries += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(named()).toEqual([`sleep ${mark}`]);
      expect(state(id)?.status).toBe("running");
    });

    it("records how it ended and what it wrote", async () => {
      const good = start("echo out; echo err >&2");
      const bad = start("exit 7");
      expect(await until(good, "completed")).toMatchObject({ exitCode: 0 });
      expect(await until(bad, "failed")).toMatchObject({ exitCode: 7 });
      expect(run(processLogCommand(good, "stdout", root)).stdout).toBe("out\n");
      expect(run(processLogCommand(good, "stderr", root)).stdout).toBe("err\n");
    });

    it("stops the process and what it started, one that ignores the request too", async () => {
      const id = start(
        `trap '' TERM; sleep 321.25 & while :; do sleep 0.05; done`,
      );
      run(killProcessCommand(id, root));
      expect(await until(id, "killed")).toMatchObject({ exitCode: null });
      expect(run(["pgrep", "-f", "sleep 321.25"]).stdout).toBe("");
    });

    it("waits for the port to answer with a wanted status", async () => {
      const port = await freePort();
      const id = start(
        `node -e 'setTimeout(() => require("http").createServer((q, r) => { r.statusCode = q.url === "/ready?x=1" ? 200 : 500; r.end(); }).listen(${port}), 300)'`,
      );
      expect(
        run(
          waitForPortCommand(
            id,
            port,
            { path: "/ready?x=1", timeoutSeconds: 20 },
            root,
          ),
        ).code,
      ).toBe(0);
      expect(
        run(
          waitForPortCommand(id, port, { path: "/", timeoutSeconds: 1 }, root),
        ).code,
      ).toBe(PROCESS_PORT_TIMEOUT);
    });

    it("waits for a port to take a connection, and sends it no request", async () => {
      const port = await freePort();
      const asked = `${root}/asked`;
      const id = start(
        `node -e 'setTimeout(() => require("http").createServer((q, r) => { require("fs").writeFileSync("${asked}", ""); r.end(); }).listen(${port}, "0.0.0.0"), 300)'`,
      );
      const wait = (timeoutSeconds: number, on = port) =>
        run(waitForPortCommand(id, on, { mode: "tcp", timeoutSeconds }, root))
          .code;
      expect(wait(20)).toBe(0);
      expect(existsSync(asked)).toBe(false);
      expect(wait(1, await freePort())).toBe(PROCESS_PORT_TIMEOUT);
    });

    it("gives what it ends the time to end by itself", () => {
      const done = `${root}/ended-by-itself`;
      const id = start(
        `node -e 'process.on("SIGTERM", () => setTimeout(() => { require("fs").writeFileSync("${done}", ""); process.exit(0); }, 400)); setInterval(() => {}, 1000); require("fs").writeFileSync("${done}.ready", "")'`,
      );
      run(["bash", "-c", `until [ -f "${done}.ready" ]; do sleep 0.02; done`]);
      expect(run(killProcessCommand(id, root)).code).toBe(0);
      expect(existsSync(done)).toBe(true);
    });

    it("stops waiting once the process ended", async () => {
      const id = start("sleep 0.3; exit 1");
      expect(
        run(
          waitForPortCommand(
            id,
            await freePort(),
            { timeoutSeconds: 20 },
            root,
          ),
        ).code,
      ).toBe(PROCESS_PORT_EXITED);
    });
  },
);

it("refuses an id it did not make", () => {
  expect(() => killProcessCommand("../../etc")).toThrow(
    "PREVIEW_PROCESS_ID_INVALID",
  );
});
