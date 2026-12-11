// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  classifyPreviewServerFailure,
  listenerFact,
  previewListenerCommand,
  previewProcessTreeCommand,
  redactDiagnosticText,
} from "./preview-server-failure-diagnostics";

describe("preview server failure diagnostics", () => {
  it("reads a listener from ss, from /proc without ss, and says unknown otherwise", () => {
    expect(
      listenerFact(
        'LISTEN 0 511 0.0.0.0:5173 0.0.0.0:* users:(("node",pid=42,fd=20))\n',
        5173,
      ),
    ).toBe("bound");
    expect(listenerFact("nothing listening on :5173\n", 5173)).toBe("unbound");
    // 5173 is 0x1435; state 0A is LISTEN, 01 is ESTABLISHED.
    expect(
      listenerFact(
        "ss unavailable\n/proc/net/tcp:   3: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 1 1\n",
        5173,
      ),
    ).toBe("bound");
    expect(
      listenerFact(
        "ss unavailable\n/proc/net/tcp:   4: 0100007F:9C40 0100007F:1435 01 00000000:00000000 00:00000000 00000000 0 0 1 1\n",
        5173,
      ),
    ).toBe("unbound");
    expect(listenerFact("ss: permission denied\n", 5173)).toBe("unknown");
    expect(listenerFact("LISTEN 0 511 0.0.0.0:51730 0.0.0.0:*\n", 5173)).toBe(
      "unknown",
    );
  });

  it("classifies only from facts it has", () => {
    const alive = { state: "alive" as const, detail: "status running" };
    expect(
      classifyPreviewServerFailure({
        process: { state: "gone", detail: "not listed" },
        listener: "unknown",
      }),
    ).toBe("exited");
    expect(
      classifyPreviewServerFailure({ process: alive, listener: "unbound" }),
    ).toBe("not-listening");
    expect(
      classifyPreviewServerFailure({ process: alive, listener: "bound" }),
    ).toBe("listening-not-serving");
    expect(
      classifyPreviewServerFailure({ process: alive, listener: "unknown" }),
    ).toBe("unknown");
    expect(
      classifyPreviewServerFailure({
        process: { state: "unknown", detail: "status unknown" },
        listener: "bound",
      }),
    ).toBe("unknown");
  });

  it("asks the container for no command line and no environment", () => {
    expect(previewProcessTreeCommand()).toContain("ps -eo pid,ppid,comm,stat");
    for (const command of [
      previewProcessTreeCommand(),
      previewListenerCommand(5173),
    ]) {
      expect(command).not.toMatch(/\bargs\b|\bcmd\b|etime|\benv\b|environ/);
    }
  });

  it("redacts credential-shaped values", () => {
    const text = redactDiagnosticText(
      "Authorization: Bearer abc\nAPI_TOKEN=t0k3n x --password=hunter2 eyJa.eyJb.sig url?signature=s1g",
    );
    for (const secret of ["abc", "t0k3n", "hunter2", "eyJa", "s1g"]) {
      expect(text).not.toContain(secret);
    }
  });
});
