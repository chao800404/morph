/** The one image each class is given, as the runtime names it. */
export const FAKE_IMAGE = "registry.example/sandbox@sha256:1";

export type StartOptions = Record<string, unknown> & {
  image?: string;
  containerSnapshot?: { id: string };
};
export type Ran = { exitCode?: number; stdout?: string; stderr?: string };

/** The runtime's container, and everything it was asked, in order. */
export class FakeContainer {
  running = false;
  readonly images = { sandbox: FAKE_IMAGE };
  readonly asked: string[] = [];
  readonly starts: StartOptions[] = [];
  readonly commands: string[][] = [];
  readonly environments: Array<Record<string, string> | undefined> = [];
  /** Why a start does not come up, by what it starts from. */
  refuse: (options: StartOptions) => string | null = () => null;
  answer: (argv: string[]) => Ran | Promise<Ran> = () => ({});
  port: (request: Request, port: number) => Promise<Response> = async () =>
    new Response("");
  private end: { resolve(): void; reject(error: Error): void } | null = null;
  private ended: Promise<void> = Promise.resolve();

  start(options: StartOptions) {
    if (this.running) throw new Error("already running");
    this.asked.push("start");
    this.starts.push(options);
    this.running = true;
    this.ended = new Promise((resolve, reject) => {
      this.end = { resolve, reject };
    });
    const reason = this.refuse(options);
    if (reason) this.stop(new Error(reason));
  }
  /** The container goes away: by itself, refused, or destroyed. */
  stop(error?: Error) {
    this.running = false;
    if (error) this.end?.reject(error);
    else this.end?.resolve();
    this.ended.catch(() => undefined);
  }
  monitor() {
    return this.ended;
  }
  async destroy() {
    this.asked.push("destroy");
    this.stop();
  }
  async setInactivityTimeout(ms: number) {
    this.asked.push(`inactivity ${ms}`);
  }
  async interceptAllOutboundHttp(target: { props: unknown }) {
    this.asked.push(`http ${JSON.stringify(target.props)}`);
  }
  async interceptOutboundHttp(address: string, target: { props: unknown }) {
    this.asked.push(`http ${address} ${JSON.stringify(target.props)}`);
  }
  async interceptOutboundHttps(address: string, target: { props: unknown }) {
    this.asked.push(`https ${address} ${JSON.stringify(target.props)}`);
  }
  async snapshotContainer() {
    this.asked.push("snapshot");
    return { id: "snapshot-new", size: 1000 };
  }
  getTcpPort(port: number) {
    return {
      fetch: (url: string | Request, init: RequestInit) =>
        this.port(
          new Request(url, { ...init, duplex: "half" } as RequestInit),
          port,
        ),
    };
  }
  async exec(argv: string[], options?: { env?: Record<string, string> }) {
    if (!this.running) throw new Error("the container is not running");
    this.commands.push(argv);
    this.environments.push(options?.env);
    const { exitCode = 0, stdout = "", stderr = "" } = await this.answer(argv);
    const bytes = (value: string) => new TextEncoder().encode(value).buffer;
    return {
      output: async () => ({
        exitCode,
        stdout: bytes(stdout),
        stderr: bytes(stderr),
      }),
    };
  }
}

/** What a class of ours reads of its Durable Object, and what it left there. */
export function fakeObjectState(container: FakeContainer, egress: string) {
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  const waiting: Promise<unknown>[] = [];
  const ctx = {
    id: { toString: () => "object-1" },
    container,
    exports: { [egress]: ({ props }: { props: unknown }) => ({ props }) },
    storage: {
      get: async (key: string) => structuredClone(values.get(key)),
      put: async (key: string, value: unknown) =>
        void values.set(key, structuredClone(value)),
      delete: async (key: string) => values.delete(key),
      setAlarm: async (at: number) => void alarms.push(at),
    },
    waitUntil: (work: Promise<unknown>) => void waiting.push(work),
    blockConcurrencyWhile: (work: () => Promise<unknown>) => {
      const done = work();
      waiting.push(done);
      return done;
    },
  };
  return { ctx, values, alarms, waiting };
}
