/**
 * The runtime's own container API, as much of it as `ContainerObject` uses.
 *
 * `@cloudflare/workers-types` here is older than `exec`, `images` and
 * snapshots. Declared by hand from 5.20261217.1 rather than upgraded: that
 * package types the whole repository. Delete this file when it is.
 */
export type ContainerSnapshotHandle = Readonly<{
  id: string;
  size: number;
  name?: string;
}>;

export type ContainerSource =
  | Readonly<{ image: string }>
  | Readonly<{ containerSnapshot: Readonly<{ id: string }> }>;

export type ContainerInstance = Readonly<{
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}>;

export type ContainerStart = ContainerSource &
  Readonly<{
    entrypoint?: string[];
    enableInternet: boolean;
    env?: Readonly<Record<string, string>>;
    /** Never omitted: the platform's default is `lite` (256 MiB). */
    instance: ContainerInstance;
  }>;

export type ContainerExecProcess = Readonly<{
  kill?(signal?: number): void;
  output(): Promise<
    Readonly<{ stdout: ArrayBuffer; stderr: ArrayBuffer; exitCode: number }>
  >;
}>;

export type PlatformContainer = {
  readonly running: boolean;
  readonly images: Readonly<Record<string, string>>;
  start(options: ContainerStart): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  getTcpPort(port: number): Fetcher;
  setInactivityTimeout(durationMs: number): Promise<void>;
  interceptAllOutboundHttp(binding: Fetcher): Promise<void>;
  /** HTTP to one host, by name or `name:port`; the rest goes its own way. */
  interceptOutboundHttp(address: string, binding: Fetcher): Promise<void>;
  interceptOutboundHttps(address: string, binding: Fetcher): Promise<void>;
  snapshotContainer(options?: {
    name?: string;
  }): Promise<ContainerSnapshotHandle>;
  exec(
    command: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: ReadableStream;
    },
  ): Promise<ContainerExecProcess>;
};
