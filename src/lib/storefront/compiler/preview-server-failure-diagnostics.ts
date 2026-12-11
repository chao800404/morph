import { sanitizePreviewLogLine } from "./bounded-preview-log";

/**
 * What a Live Preview start records about a dev server that never served
 * (`PREVIEW_SERVER_TIMEOUT` / `PREVIEW_SERVER_EXITED`), before it fails
 * closed: the tail of the process's own output, what listens on the preview
 * port, the container's process tree (pid, parent, name and state only),
 * and one classification line derived from those facts.
 *
 * On the sandbox transport the process's output is not relayed while it
 * runs, so without this a hung Vite left nothing to say whether it printed
 * ready, errored, or stalled (CI job 149990758842). Every step is best
 * effort: it has its own short limit, a failure becomes a one-line note, and
 * nothing here changes the answer the start gives. Output is redacted on top
 * of the log's own masking; the environment is never read.
 */

/** Characters kept from the end of each output stream. */
export const FAILURE_DIAGNOSTIC_TAIL_CHARS = 4_000;
/** Limit of each diagnostic step; they run side by side. */
export const FAILURE_DIAGNOSTIC_TIMEOUT_MS = 3_000;
/** Seconds a container-side command may run (`timeout`). */
const CONTAINER_COMMAND_SECONDS = 2;
/** One log entry's share of a tail: under the log's own line limit. */
const DIAGNOSTIC_CHUNK_CHARS = 1_800;
const NOTE_CHARS = 160;

export type FailureDiagnosticsSession = Readonly<{
  /** `ISandbox.getProcessLogs` of `@cloudflare/sandbox`. */
  getProcessLogs?(
    id: string,
  ): Promise<{ stdout?: unknown; stderr?: unknown } | null | undefined>;
  exec(command: string): Promise<{ stdout?: unknown; stderr?: unknown }>;
  /** `ISandbox.listProcesses`: status and, once it ended, the exit code. */
  listProcesses?(): Promise<
    ReadonlyArray<{ id?: string; status?: string; exitCode?: number | null }>
  >;
}>;

/** Which of the three states a dev server that never served was in. */
export type PreviewServerFailureClass =
  | "exited"
  | "not-listening"
  | "listening-not-serving"
  | "unknown";

type ProcessFact = Readonly<{
  state: "alive" | "gone" | "unknown";
  detail: string;
}>;
type ListenerFact = "bound" | "unbound" | "unknown";

/** SDK `ProcessStatus` values of a process that is still running. */
const ALIVE_STATUSES = new Set(["starting", "running"]);
/** SDK `ProcessStatus` values of a process that has ended. */
const ENDED_STATUSES = new Set(["completed", "failed", "killed", "error"]);

export type FailureDiagnosticsProcess = Readonly<{
  id?: string;
  /** `Process.getLogs` of `@cloudflare/sandbox`, when the session has none. */
  getLogs?(): Promise<{ stdout?: unknown; stderr?: unknown }>;
}>;

const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|session|signature|auth)[A-Za-z0-9_.-]*)(\s*[=:]\s*)(["']?)[^\s"'&,;)]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

/**
 * The log's own masking (control sequences, signed parameters, cookie and
 * authorization lines), and anything shaped like a credential assignment,
 * bearer value or JWT.
 */
export function redactDiagnosticText(text: string): string {
  return sanitizePreviewLogLine(text)
    .replace(JWT, "[redacted]")
    .replace(BEARER, "$1 [redacted]")
    .replace(SECRET_ASSIGNMENT, "$1$2$3[redacted]");
}

/** Who listens on `port`: `ss`, or the kernel's own table without it. */
export function previewListenerCommand(port: number): string {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  return [
    "if command -v ss >/dev/null 2>&1; then",
    `timeout ${CONTAINER_COMMAND_SECONDS} ss -ltnp 2>&1 | grep -E ':${port}([^0-9]|$)' || echo 'nothing listening on :${port}';`,
    "else echo 'ss unavailable';",
    `grep -i ':${hex} ' /proc/net/tcp /proc/net/tcp6 2>/dev/null | head -n 10;`,
    "fi",
  ].join(" ");
}

/**
 * The container's processes: pid, parent, name and state. Never the command
 * line, which can carry parameters or content.
 */
export function previewProcessTreeCommand(): string {
  return [
    "if command -v ps >/dev/null 2>&1; then",
    `timeout ${CONTAINER_COMMAND_SECONDS} ps -eo pid,ppid,comm,stat 2>&1 | head -n 60;`,
    "else echo 'ps unavailable'; fi",
  ].join(" ");
}

/**
 * Whether the listener command's output shows something listening on
 * `port`; "unknown" when it cannot say.
 */
export function listenerFact(output: string, port: number): ListenerFact {
  if (output.includes(`nothing listening on :${port}`)) return "unbound";
  if (output.includes("ss unavailable")) {
    // /proc/net/tcp[6]: field 1 is the local address, field 3 the state
    // (0A is LISTEN). The grep may also match a remote address.
    const hex = port.toString(16).toUpperCase().padStart(4, "0");
    const listening = output.split("\n").some((line) => {
      const fields = line.replace(/^[^:]*:\s*/, "").trim().split(/\s+/);
      return (
        fields[1]?.toUpperCase().endsWith(`:${hex}`) === true &&
        fields[3]?.toUpperCase() === "0A"
      );
    });
    return listening ? "bound" : "unbound";
  }
  return new RegExp(`\\bLISTEN\\b.*:${port}(?![0-9])`).test(output)
    ? "bound"
    : "unknown";
}

/**
 * The one-line answer: exited, alive with nothing on the port, or alive
 * with the port bound but the probe never answered. Any fact it needs that
 * is unavailable makes it "unknown"; it never guesses.
 */
export function classifyPreviewServerFailure(facts: {
  process: ProcessFact;
  listener: ListenerFact;
}): PreviewServerFailureClass {
  if (facts.process.state === "gone") return "exited";
  if (facts.process.state === "unknown") return "unknown";
  if (facts.listener === "unbound") return "not-listening";
  if (facts.listener === "bound") return "listening-not-serving";
  return "unknown";
}

class DiagnosticTimeout extends Error {}

function bounded<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DiagnosticTimeout()),
      timeoutMs,
    );
    let pending: Promise<T>;
    try {
      pending = work();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    pending.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function note(label: string, error: unknown, timeoutMs: number): string {
  if (error instanceof DiagnosticTimeout) {
    return `[failure diagnostics] ${label}: timed out after ${timeoutMs} ms`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `[failure diagnostics] ${label}: failed (${redactDiagnosticText(message).slice(0, NOTE_CHARS)})`;
}

/** A redacted tail of `text`, in entries the log keeps whole. */
function tailEntries(label: string, value: unknown): string[] {
  const text = typeof value === "string" ? value : "";
  if (text.length === 0) return [`[failure diagnostics] ${label}: (empty)`];
  const tail = redactDiagnosticText(
    text.slice(-FAILURE_DIAGNOSTIC_TAIL_CHARS),
  );
  const parts = Math.max(1, Math.ceil(tail.length / DIAGNOSTIC_CHUNK_CHARS));
  const entries: string[] = [];
  for (let part = 0; part < parts; part++) {
    entries.push(
      `[failure diagnostics] ${label} (last ${Math.min(text.length, FAILURE_DIAGNOSTIC_TAIL_CHARS)} of ${text.length} chars, ${part + 1}/${parts}):\n` +
        tail.slice(
          part * DIAGNOSTIC_CHUNK_CHARS,
          (part + 1) * DIAGNOSTIC_CHUNK_CHARS,
        ),
    );
  }
  return entries;
}

function commandEntries(
  label: string,
  result: { stdout?: unknown; stderr?: unknown },
): string[] {
  const output = [result.stdout, result.stderr]
    .filter((value): value is string => typeof value === "string" && value !== "")
    .join("\n")
    .slice(0, FAILURE_DIAGNOSTIC_TAIL_CHARS);
  return [
    `[failure diagnostics] ${label}:\n${output ? redactDiagnosticText(output) : "(no output)"}`,
  ];
}

/**
 * Log entries explaining why `processId` never served on `port`. Never
 * throws; takes at most about `timeoutMs`, whatever a step does.
 */
export async function collectPreviewServerFailureDiagnostics(input: {
  session: FailureDiagnosticsSession;
  processId: string | null | undefined;
  process?: FailureDiagnosticsProcess | null;
  port: number;
  /** How the ready wait ended; recorded beside the classification. */
  waitOutcome?: "timeout" | "exited";
  timeoutMs?: number;
  /** The container-side request record's state, when it was turned on. */
  readRequestTrace?: () => Promise<{ status: unknown; record: unknown }>;
}): Promise<string[]> {
  const timeoutMs = input.timeoutMs ?? FAILURE_DIAGNOSTIC_TIMEOUT_MS;
  const { session, processId } = input;
  let processFact: ProcessFact = { state: "unknown", detail: "status unknown" };
  let listener: ListenerFact = "unknown";
  const step = async (
    label: string,
    work: () => Promise<string[]>,
  ): Promise<string[]> => {
    try {
      return await bounded(work, timeoutMs);
    } catch (error) {
      return [note(label, error, timeoutMs)];
    }
  };

  const steps: Array<Promise<string[]>> = [
    step("process logs", async () => {
      if (!processId) {
        return ["[failure diagnostics] process logs: no process id"];
      }
      const logs = session.getProcessLogs
        ? await session.getProcessLogs(processId)
        : input.process?.getLogs
          ? await input.process.getLogs()
          : null;
      if (!logs) {
        return [
          `[failure diagnostics] process ${processId} logs: unavailable on this sandbox`,
        ];
      }
      return [
        ...tailEntries(`process ${processId} stdout`, logs.stdout),
        ...tailEntries(`process ${processId} stderr`, logs.stderr),
      ];
    }),
    step("request trace", async () => {
      if (!input.readRequestTrace) {
        return ["[failure diagnostics] request trace: off"];
      }
      const { status, record } = await input.readRequestTrace();
      return [
        `[failure diagnostics] request trace status: ${redactDiagnosticText(JSON.stringify(status) ?? "undefined")}`,
        `[failure diagnostics] request trace record: ${redactDiagnosticText(JSON.stringify(record) ?? "undefined")}`,
      ];
    }),
    step("process status", async () => {
      if (!processId || !session.listProcesses) {
        return [
          `[failure diagnostics] process status: ${processId ? "unavailable on this sandbox" : "no process id"}`,
        ];
      }
      const listed = (await session.listProcesses()).find(
        (entry) => entry.id === processId,
      );
      const status = typeof listed?.status === "string" ? listed.status : null;
      const exitCode =
        typeof listed?.exitCode === "number" ? listed.exitCode : null;
      const detail = !listed
        ? "not listed"
        : `status ${status ?? "unknown"}${exitCode !== null ? `, exit code ${exitCode}` : ""}`;
      processFact = {
        state: !listed
          ? "gone"
          : status && ALIVE_STATUSES.has(status)
            ? "alive"
            : status && ENDED_STATUSES.has(status)
              ? "gone"
              : "unknown",
        detail,
      };
      return [
        `[failure diagnostics] process ${processId} status: ${redactDiagnosticText(detail)}`,
      ];
    }),
    step("listener", async () => {
      const result = await session.exec(previewListenerCommand(input.port));
      listener = listenerFact(
        typeof result.stdout === "string" ? result.stdout : "",
        input.port,
      );
      return commandEntries(`listener on :${input.port}`, result);
    }),
    step("process tree", async () =>
      commandEntries(
        "process tree",
        await session.exec(previewProcessTreeCommand()),
      ),
    ),
  ];
  let lines: string[];
  try {
    lines = (await Promise.all(steps)).flat();
  } catch (error) {
    // `step` never rejects; this is only the backstop.
    lines = [note("collection", error, timeoutMs)];
  }
  const classification = classifyPreviewServerFailure({
    process: processFact,
    listener,
  });
  return [
    `[failure diagnostics] classification: ${classification} (process ${processId ?? "unknown"} ${processFact.detail}; listener on :${input.port} ${listener}; wait outcome ${input.waitOutcome ?? "unknown"})`,
    ...lines,
  ];
}
