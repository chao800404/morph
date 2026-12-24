/**
 * Background processes of a `ContainerObject`, by plain shell commands.
 *
 * `exec` answers when its command ends, and a Live Preview's dev server
 * outlives the request that started it and the Durable Object's memory. So
 * each one runs in a session of its own (`setsid`), and what is known of it
 * is in files: its command, process id, output, and exit code once it ended.
 * The shell that waits for it reads the command from there, so a look at the
 * process list finds the command only where it runs.
 *
 * Every value reaches a script as an argument, never as part of its text.
 * Run on a real shell in preview-container-processes.test.ts.
 */
export const PREVIEW_PROCESS_ROOT = "/run/morph-processes";

/** `starting` never shows: a start answers once the process id is written. */
export type PreviewProcessStatus =
  "running" | "completed" | "failed" | "killed";

export type PreviewProcessRecord = Readonly<{
  id: string;
  command: string;
  status: PreviewProcessStatus;
  exitCode: number | null;
}>;

const PROCESS_ID = /^proc-[0-9a-f-]{36}$/;

export const newPreviewProcessId = () => `proc-${crypto.randomUUID()}`;

function directory(root: string, id: string): string {
  if (!PROCESS_ID.test(id)) throw new Error("PREVIEW_PROCESS_ID_INVALID");
  return `${root}/${id}`;
}

const bash = (script: string, ...args: string[]) => [
  "bash",
  "-c",
  script,
  "morph",
  ...args,
];

/** A process that ended and nobody waited for still answers `kill -0`. */
const ALIVE = `alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null && [ "$(ps -o stat= -p "$1" 2>/dev/null | cut -c1)" != Z ]; }`;

export function startProcessCommand(
  id: string,
  command: string,
  root = PREVIEW_PROCESS_ROOT,
): string[] {
  return bash(
    `set -e
mkdir -p "$1"
printf %s "$2" > "$1/command"
setsid bash -c '
echo $$ > "$1/pid.new" && mv "$1/pid.new" "$1/pid"
bash -c "$(cat "$1/command")" > "$1/stdout" 2> "$1/stderr"
echo $? > "$1/exit.new" && mv "$1/exit.new" "$1/exit"
' morph "$1" < /dev/null > /dev/null 2>&1 &
for _ in $(seq 500); do [ -s "$1/pid" ] && exit 0; sleep 0.02; done
echo "the process did not start" >&2
exit 1`,
    directory(root, id),
    command,
  );
}

export function listProcessesCommand(root = PREVIEW_PROCESS_ROOT): string[] {
  return bash(
    `${ALIVE}
for d in "$1"/*/; do
  [ -f "$d/command" ] || continue
  id=\${d%/}
  if [ -f "$d/exit" ]; then state=$(cat "$d/exit")
  elif alive "$(cat "$d/pid" 2>/dev/null)"; then state=running
  elif [ -f "$d/exit" ]; then state=$(cat "$d/exit")
  else state=killed; fi
  printf '%s %s %s\\n' "\${id##*/}" "$state" "$(base64 -w0 "$d/command")"
done`,
    root,
  );
}

export function parseProcessList(stdout: string): PreviewProcessRecord[] {
  return stdout.split("\n").flatMap((line) => {
    const [id, state, encoded] = line.split(" ");
    if (!id || !state || !PROCESS_ID.test(id)) return [];
    const exitCode = /^\d+$/.test(state) ? Number(state) : null;
    return [
      {
        id,
        command: new TextDecoder().decode(
          Uint8Array.from(atob(encoded ?? ""), (char) => char.charCodeAt(0)),
        ),
        status:
          exitCode === null
            ? (state as "running" | "killed")
            : exitCode === 0
              ? "completed"
              : "failed",
        exitCode,
      },
    ];
  });
}

/** Asks the whole session to end, and after three seconds no longer asks. */
export function killProcessCommand(
  id: string,
  root = PREVIEW_PROCESS_ROOT,
): string[] {
  return bash(
    `pid=$(cat "$1/pid" 2>/dev/null) || exit 0
[ -f "$1/exit" ] && exit 0
members() { ps -eo pgid=,stat= | awk -v group="$1" '$1 == group && $2 !~ /^Z/ { found = 1 } END { exit !found }'; }
kill -TERM -- "-$pid" 2>/dev/null
for _ in $(seq 60); do members "$pid" || break; sleep 0.05; done
kill -KILL -- "-$pid" 2>/dev/null
exit 0`,
    directory(root, id),
  );
}

export const PROCESS_PORT_EXITED = 3;
export const PROCESS_PORT_TIMEOUT = 4;

/**
 * Ends 0 once the port answers, 3 if the process ended, 4 after the time.
 * With `tcp` a connection is enough: a request would run the site's code.
 */
export function waitForPortCommand(
  id: string,
  port: number,
  options: Readonly<{
    mode?: "tcp" | "http";
    path?: string;
    statusMin?: number;
    statusMax?: number;
    timeoutSeconds: number;
  }>,
  root = PREVIEW_PROCESS_ROOT,
): string[] {
  return bash(
    `${ALIVE}
end=$((SECONDS + $6))
while :; do
  if [ "$7" = tcp ]; then
    (exec 3<> "/dev/tcp/localhost/$2") 2>/dev/null && exit 0
  else
    code=$(curl -s -o /dev/null -m 30 -w '%{http_code}' "http://localhost:$2$3")
    [ "$code" -ge "$4" ] && [ "$code" -le "$5" ] && exit 0
  fi
  [ ! -f "$1/exit" ] && alive "$(cat "$1/pid" 2>/dev/null)" || exit ${PROCESS_PORT_EXITED}
  [ "$SECONDS" -lt "$end" ] || exit ${PROCESS_PORT_TIMEOUT}
  sleep 0.1
done`,
    directory(root, id),
    String(port),
    options.path ?? "/",
    String(options.statusMin ?? 200),
    String(options.statusMax ?? 399),
    String(options.timeoutSeconds),
    options.mode ?? "http",
  );
}

/** The end of one output stream; the whole of it is never needed. */
export function processLogCommand(
  id: string,
  stream: "stdout" | "stderr",
  root = PREVIEW_PROCESS_ROOT,
): string[] {
  return ["tail", "-c", "1000000", `${directory(root, id)}/${stream}`];
}
