/**
 * The runtime's own container API, as much of it as `PreviewContainer` uses.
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

type ContainerImageSource =
  | Readonly<{ image: string }>
  | Readonly<{ containerSnapshot: Readonly<{ id: string }> }>;

export type ContainerStart = ContainerImageSource &
  Readonly<{
    entrypoint?: string[];
    enableInternet: boolean;
    env?: Record<string, string>;
    /** Never omitted: the platform's default is `lite` (256 MiB). */
    instance: Readonly<{ vcpu: number; memoryMib: number; diskMb: number }>;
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
