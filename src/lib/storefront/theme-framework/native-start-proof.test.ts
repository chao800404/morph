import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  THEME_MORPH_SDK_MODULES,
  themeMorphSdkFiles,
} from "../compiler/theme-morph-sdk";
import { THEME_START_TOOLCHAIN } from "../compiler/theme-start-toolchain";
import {
  COMPUTED_SPECIFIER,
  NATIVE_PROOF_VERSION,
  nativeHtmlAssets,
  SEALED_NATIVE_PROOF_TUPLES,
  nativeProductionAdmission,
  nativeResolutionPluginSource,
  nativeSdkSentinel,
  nativeStartSdkFiles,
  readNativeBuildProof,
  sourceSdkImports,
  verifyNativeStartSdkProof,
} from "./native-start-proof";

/**
 * Morph's own check of a native Start build's SDK resolution, against the
 * records the build's plugin wrote, the bytes it wrote and the Theme's
 * sources. Each tamper case is something a Vite config can do to
 * `@morph/sdk`; the real builds are native-start-build.test.ts.
 */
const NONCE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const DIRECTORIES = { server: "dist/server", client: "dist/client" };
const START = "@morph/sdk/start";
const START_FILE = THEME_MORPH_SDK_MODULES[START]!;
const CONTENT = "src/morph/content.ts";
const sentinelStatement = (specifier: string, nonce = NONCE) =>
  `Reflect.set(globalThis,Symbol.for("morph.sdk.sentinel"),${JSON.stringify(nativeSdkSentinel(nonce, specifier))});`;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

type Edge = {
  importer: string;
  specifier: string;
  kind: "static" | "dynamic";
  resolved: Record<string, unknown> | null;
  external: boolean;
  inGraph: boolean;
};

const edge = (overrides: Partial<Edge> = {}): Edge => ({
  importer: CONTENT,
  specifier: START,
  kind: "static",
  resolved: { path: START_FILE, query: "" },
  external: false,
  inGraph: true,
  ...overrides,
});

type Chunk = {
  file: string;
  code: string;
  modules: string[];
  isEntry?: boolean;
  /** Written on disk instead of `code` (a later rewrite); null: not written. */
  onDisk?: string | null;
};

type RecordName =
  | "resolution.client"
  | "resolution.ssr"
  | "bundle.client"
  | "bundle.ssr";

const DEFAULT_SERVER: Chunk[] = [
  {
    file: "index.js",
    code: 'import "./assets/sdk.js";export default {};',
    modules: [CONTENT],
    isEntry: true,
  },
  {
    file: "assets/sdk.js",
    code: `export const morph={};${sentinelStatement(START)}`,
    modules: [START_FILE],
  },
];

/**
 * What the build left. By default the Worker's entry chunk holds the
 * Theme's content module and statically imports the chunk holding Morph's
 * `@morph/sdk/start`, which carries its sentinel; the browser has one entry
 * and no SDK.
 */
function build(
  options: {
    server?: Chunk[];
    client?: Chunk[];
    serverEdges?: Edge[];
    clientEdges?: Edge[];
    serverRecord?: Record<string, unknown>;
    clientRecord?: Record<string, unknown>;
    serverBundle?: Record<string, unknown>;
    sources?: Record<string, string>;
    extraOutputs?: Record<string, string>;
    omit?: RecordName[];
  } = {},
) {
  const server = options.server ?? DEFAULT_SERVER;
  const client = options.client ?? [
    { file: "assets/main.js", code: "console.log(1);", modules: [], isEntry: true },
  ];
  const outputs = new Map<string, string>(
    Object.entries({
      [CONTENT]:
        'import { morph } from "@morph/sdk/start";\nexport const read = () => morph.pages.get("/");\n',
      ...options.sources,
      ...options.extraOutputs,
    }),
  );
  const resolution = (
    environment: string,
    outDir: string,
    edges: Edge[],
    modules: string[],
    overrides: Record<string, unknown> | undefined,
  ) =>
    JSON.stringify({
      nonce: NONCE,
      environment,
      consumer: outDir === DIRECTORIES.client ? "client" : "server",
      outDir,
      publicDir: outDir === DIRECTORIES.client ? "public" : null,
      vite: THEME_START_TOOLCHAIN.vite,
      rollup: "4.59.0",
      edges,
      unparsed: [],
      computed: [],
      modules,
      ...overrides,
    });
  const bundle = (
    environment: string,
    outDir: string,
    chunks: Chunk[],
    overrides?: Record<string, unknown>,
  ) =>
    JSON.stringify({
      nonce: NONCE,
      environment,
      outDir,
      chunks: chunks.map((chunk) => ({
        fileName: chunk.file,
        isEntry: chunk.isEntry ?? false,
        isDynamicEntry: false,
        modules: chunk.modules,
        sha256: hash(chunk.code),
      })),
      ...overrides,
    });
  const omit = new Set(options.omit ?? []);
  const write = (path: string, content: string, name: RecordName) => {
    if (!omit.has(name)) outputs.set(path, content);
  };
  const modulesOf = (chunks: Chunk[]) => chunks.flatMap((chunk) => chunk.modules);
  write(
    ".morph/records/resolution.ssr.json",
    resolution(
      "ssr",
      DIRECTORIES.server,
      options.serverEdges ?? [edge()],
      [...new Set([...modulesOf(server), CONTENT])],
      options.serverRecord,
    ),
    "resolution.ssr",
  );
  write(
    ".morph/records/resolution.client.json",
    resolution(
      "client",
      DIRECTORIES.client,
      options.clientEdges ?? [],
      modulesOf(client),
      options.clientRecord,
    ),
    "resolution.client",
  );
  write(
    ".morph/records/bundle.ssr.json",
    bundle("ssr", DIRECTORIES.server, server, options.serverBundle),
    "bundle.ssr",
  );
  write(
    ".morph/records/bundle.client.json",
    bundle("client", DIRECTORIES.client, client),
    "bundle.client",
  );
  for (const [outDir, chunks] of [
    [DIRECTORIES.server, server],
    [DIRECTORIES.client, client],
  ] as const) {
    for (const chunk of chunks) {
      if (chunk.onDisk === null) continue;
      outputs.set(`${outDir}/${chunk.file}`, chunk.onDisk ?? chunk.code);
    }
  }
  return outputs;
}

/** The build's prepared inputs, by default the sources the outputs hold. */
const inputsOf = (outputs: Map<string, string>) =>
  new Map(
    [...outputs].filter(
      ([path]) => path.startsWith("src/") || path.startsWith("public/"),
    ),
  );

const verify = (
  outputs: Map<string, string>,
  nonce = NONCE,
  sources: ReadonlyMap<string, string> = inputsOf(outputs),
) =>
  verifyNativeStartSdkProof({
    outputs,
    directories: DIRECTORIES,
    nonce,
    workerEntry: "dist/server/index.js",
    sources,
  });

const refusal = async (
  outputs: Map<string, string>,
  sources?: ReadonlyMap<string, string>,
) => {
  try {
    await verify(outputs, NONCE, sources);
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

/** A Vite Web Worker bundle's records, and its chunk on disk. */
const withWorker = (
  outputs: Map<string, string>,
  worker: {
    code: string;
    edges?: Edge[];
    record?: boolean;
    /** Which worker build (1 by default). */
    index?: number;
    /** Written as a file of the browser output (an inline worker is not). */
    onDisk?: boolean;
    modules?: string[];
  },
) => {
  const index = worker.index ?? 1;
  const file = `assets/worker-${index}.js`;
  if (worker.onDisk !== false) {
    outputs.set(`${DIRECTORIES.client}/${file}`, worker.code);
  }
  if (worker.record === false) return outputs;
  outputs.set(
    `.morph/records/resolution.client__worker${index}.json`,
    JSON.stringify({
      worker: index,
      nonce: NONCE,
      environment: "client",
      consumer: "client",
      outDir: "dist",
      publicDir: "public",
      vite: THEME_START_TOOLCHAIN.vite,
      rollup: "4.59.0",
      edges: worker.edges ?? [],
      unparsed: [],
      computed: [],
      modules: [],
    }),
  );
  outputs.set(
    `.morph/records/bundle.client__worker${index}.json`,
    JSON.stringify({
      worker: index,
      nonce: NONCE,
      environment: "client",
      outDir: "dist",
      chunks: [
        {
          fileName: file,
          isEntry: true,
          isDynamicEntry: false,
          modules:
            worker.modules ??
            (worker.edges?.length ? ["src/workers/sdk.ts", START_FILE] : []),
          sha256: hash(worker.code),
        },
      ],
    }),
  );
  return outputs;
};

const NO_SDK_SERVER: Chunk[] = [
  { file: "index.js", code: "export default {};", modules: [CONTENT], isEntry: true },
];

describe("a native Start build's SDK resolution proof", () => {
  it("is accepted when each edge resolves to Morph's copy and the importing chunk reaches the chunk carrying its sentinel", async () => {
    expect((await verify(build()))).toEqual({
      vite: THEME_START_TOOLCHAIN.vite,
      publicDir: "public",
      leftOut: [],
      environments: [
        { name: "client", output: "client", specifiers: [], edges: 0, sentinelFiles: [] },
        {
          name: "ssr",
          output: "server",
          specifiers: [START],
          edges: 1,
          sentinelFiles: ["runtime/server/assets/sdk.js"],
        },
      ],
    });
  });

  it("refuses a redirected alias, naming the edge and where it resolved", async () => {
    expect(
      (await refusal(build({ serverEdges: [edge({ resolved: { path: "src/fake-sdk.ts" } })] }))),
    ).toBe(
      "NATIVE_PROOF_SDK_RESOLUTION: vite.config.ts changes where @morph/sdk/start resolves (src/morph/content.ts, ssr environment: resolved to src/fake-sdk.ts). Remove the alias or plugin.",
    );
    expect((await refusal(build({ serverEdges: [edge({ resolved: { outside: true } })] })))).toMatch(
      /resolved to a file outside the Theme\)/,
    );
    expect((await refusal(build({ serverEdges: [edge({ resolved: { virtual: true } })] })))).toMatch(
      /resolved to a module a plugin made\)/,
    );
  });

  it("refuses a dynamic import a resolveDynamicImport hook redirected, even beside a static import of the same name", async () => {
    expect(
      (await refusal(
        build({
          serverEdges: [edge(), edge({ kind: "dynamic", inGraph: false })],
        }),
      )),
    ).toMatch(
      /changes where @morph\/sdk\/start resolves \(src\/morph\/content\.ts, ssr environment, dynamic import: resolved to \.morph\/sdk\/start\/index\.ts, which is not the module the build bundled\)/,
    );
  });

  it("refuses an SDK left external, from the record and from the bytes of a reachable chunk", async () => {
    expect(
      (await refusal(build({ serverEdges: [edge({ external: true, resolved: { bare: START } })] }))),
    ).toMatch(
      /vite\.config\.ts leaves "@morph\/sdk\/start" external \(src\/morph\/content\.ts, ssr environment\)/,
    );
    for (const code of [
      'import{morph as o}from"@morph/sdk/start";o();',
      'export * from "@morph/sdk";',
      "const m=await import(`@morph/sdk/start`);",
      'import "@morph/sdk/section-gate";',
    ]) {
      expect(
        (await refusal(build({ client: [{ file: "assets/main.js", code, modules: [], isEntry: true }] }))),
        code,
      ).toMatch(
        /^NATIVE_PROOF_SDK_RESOLUTION: runtime\/client\/assets\/main\.js still imports "@morph\/sdk(\/start|\/section-gate)?" at run time/,
      );
    }
  });

  it("does not mistake a string for an import", async () => {
    expect(
      (await refusal(
        build({
          client: [
            {
              file: "assets/main.js",
              code: 'const sample = "import { morph } from \\"@morph/sdk/start\\"";console.log(sample);',
              modules: [],
              isEntry: true,
            },
          ],
        }),
      )),
    ).toBeNull();
  });

  it("checks every shipped script, not only those an entry reaches", async () => {
    // A recorded chunk nothing imports can still be loaded: a Worker imports
    // any module it was deployed with, a browser any file it is served.
    expect(
      (await refusal(
        build({
          client: [
            { file: "assets/main.js", code: "console.log(1);", modules: [], isEntry: true },
            { file: "assets/orphan.js", code: 'import "@morph/sdk";', modules: [] },
          ],
        }),
      )),
    ).toMatch(/runtime\/client\/assets\/orphan\.js still imports "@morph\/sdk" at run time/);
  });

  it("refuses a shipped script the bundler did not emit, and an import of one", async () => {
    // Written into the Worker's output by a plugin, not in the record.
    expect(
      (await refusal(
        build({ extraOutputs: { "dist/server/assets/extra.js": 'export * from "@morph/sdk";' } }),
      )),
    ).toBe(
      "NATIVE_PROOF_SDK_RESOLUTION: runtime/server/assets/extra.js is not code the bundler emitted for this output, so Morph cannot vouch for it. A Vite plugin writes it into the output; remove it.",
    );
    // The recorded entry imports a file that is not shipped at all.
    expect(
      (await refusal(
        build({
          server: [
            {
              file: "index.js",
              code: 'import "./assets/sdk.js";import "./assets/missing.js";export default {};',
              modules: [CONTENT],
              isEntry: true,
            },
            DEFAULT_SERVER[1]!,
          ],
        }),
      )),
    ).toMatch(
      /runtime\/server\/index\.js imports runtime\/server\/assets\/missing\.js, which is not code the bundler emitted/,
    );
  });

  it("leaves out a project file a build step copied beside the Worker, unless something loads it", async () => {
    const preload = 'import * as Sentry from "@sentry/node";Sentry.init();';
    const extraOutputs = { "dist/server/instrument.server.mjs": preload };
    const inputs = (outputs: Map<string, string>, text = preload) =>
      new Map([...inputsOf(outputs), ["instrument.server.mjs", text]]);

    const copied = build({ extraOutputs });
    expect((await verify(copied, NONCE, inputs(copied))).leftOut).toEqual([
      "dist/server/instrument.server.mjs",
    ]);
    // Not the project's file any more, or no file of the project's.
    expect(await refusal(copied, inputs(copied, "changed"))).toMatch(/instrument\.server\.mjs is not code/);
    expect(await refusal(copied)).toMatch(/instrument\.server\.mjs is not code/);
    // The Worker loads it: it would run unchecked.
    const loaded = build({
      extraOutputs,
      server: [
        {
          file: "index.js",
          code: 'import "./assets/sdk.js";import "./instrument.server.mjs";export default {};',
          modules: [CONTENT],
          isEntry: true,
        },
        DEFAULT_SERVER[1]!,
      ],
    });
    expect(await refusal(loaded, inputs(loaded))).toMatch(
      /index\.js imports runtime\/server\/instrument\.server\.mjs, which is not code/,
    );
    // A browser can be sent any file it asks for.
    const served = build({ extraOutputs: { "dist/client/instrument.server.mjs": preload } });
    expect(await refusal(served, inputs(served))).toMatch(/instrument\.server\.mjs is not code/);
  });

  it("admits a Vite Web Worker bundle its own records cover, and proves its SDK edges", async () => {
    expect(
      (await refusal(withWorker(build(), { code: "self.onmessage=(e)=>self.postMessage(e.data);" }))),
    ).toBeNull();
    // The worker imports the SDK: its bundle must carry the sentinel.
    const sdkWorker = withWorker(build(), {
      code: `const morph={};${sentinelStatement(START)}self.onmessage=()=>self.postMessage(String(morph));`,
      edges: [edge({ importer: "src/workers/sdk.ts" })],
    });
    expect((await verify(sdkWorker)).environments[0]).toMatchObject({
      name: "client",
      output: "client",
      specifiers: [START],
      sentinelFiles: ["runtime/client/assets/worker-1.js"],
    });
    expect(
      (await refusal(
        withWorker(build(), {
          code: "self.onmessage=()=>{};",
          edges: [edge({ importer: "src/workers/sdk.ts" })],
        }),
      )),
    ).toMatch(
      /the client Web Worker 1 environment imports @morph\/sdk\/start \(src\/workers\/sdk\.ts\), but the code the build wrote for it does not reach Morph's copy of it/,
    );
    // The same bytes with no worker record are not vouched for.
    expect(
      (await refusal(withWorker(build(), { code: "self.onmessage=()=>{};", record: false }))),
    ).toMatch(/runtime\/client\/assets\/worker-1\.js is not code the bundler emitted/);
  });

  it("proves an inline Web Worker (?worker&inline) from the string its parent chunk embeds", async () => {
    const workerCode = `const morph={};${sentinelStatement(START)}self.onmessage=()=>self.postMessage(String(morph));`;
    const parent = `const jsContent = ${JSON.stringify(workerCode)};export const start=()=>new Worker(URL.createObjectURL(new Blob([jsContent])));`;
    const inline = withWorker(
      build({ client: [{ file: "assets/main.js", code: parent, modules: [], isEntry: true }] }),
      { code: workerCode, edges: [edge({ importer: "src/workers/sdk.ts" })], onDisk: false },
    );
    // The SDK is proven in the embedded code; the parent chunk is the file
    // that carries it.
    expect((await verify(inline)).environments[0]).toMatchObject({
      output: "client",
      specifiers: [START],
      sentinelFiles: ["runtime/client/assets/main.js"],
    });
    // Embedded code that is not the recorded bundle's is not this worker.
    const other = withWorker(
      build({
        client: [
          {
            file: "assets/main.js",
            code: `const jsContent = ${JSON.stringify(`${workerCode}//changed`)};`,
            modules: [],
            isEntry: true,
          },
        ],
      }),
      { code: workerCode, edges: [edge({ importer: "src/workers/sdk.ts" })], onDisk: false },
    );
    expect((await refusal(other))).toMatch(
      /the client Web Worker 1 bundle was emitted, but no output holds its files or embeds its code/,
    );
    // An inline worker that imports an SDK name at run time is caught too.
    const externalCode = `import("@morph/sdk/start");self.onmessage=()=>self.postMessage("an inline worker payload long enough to be scanned");`;
    expect(
      (await refusal(
        withWorker(
          build({
            client: [
              {
                file: "assets/main.js",
                code: `const jsContent = ${JSON.stringify(externalCode)};`,
                modules: [],
                isEntry: true,
              },
            ],
          }),
          { code: externalCode, onDisk: false },
        ),
      )),
    ).toMatch(/still imports "@morph\/sdk\/start" at run time/);
  });

  it("proves reachability within each async bundle: one worker's dead SDK import is not held to another worker's SDK chunk", async () => {
    // Worker 1's dynamic SDK import was dropped as dead: its bundle holds
    // no SDK file. Worker 2 bundles the SDK. Pooled together, worker 1
    // would be required to reach worker 2's chunk.
    const twoWorkers = withWorker(
      withWorker(build(), {
        index: 1,
        code: "self.onmessage=()=>self.postMessage(1);",
        edges: [edge({ importer: "src/workers/dead.ts", kind: "dynamic" })],
        modules: ["src/workers/dead.ts"],
      }),
      {
        index: 2,
        code: `const morph={};${sentinelStatement(START)}self.onmessage=()=>self.postMessage(String(morph));`,
        edges: [edge({ importer: "src/workers/sdk.ts" })],
      },
    );
    expect((await verify(twoWorkers)).environments[0]).toMatchObject({
      output: "client",
      specifiers: [START],
      sentinelFiles: ["runtime/client/assets/worker-2.js"],
    });
  });

  it("admits a public copy only against the build's public input, not the public directory the build left", async () => {
    const copy = "self.addEventListener('install', () => {});";
    // In the workspace after the build, but not one of the build's inputs.
    expect(
      (await refusal(
        build({ extraOutputs: { "public/sw.js": copy, "dist/client/sw.js": copy } }),
        inputsOf(build()),
      )),
    ).toMatch(/runtime\/client\/sw\.js is not code the bundler emitted for this output/);
    // The input says otherwise than the workspace: the input decides.
    expect(
      (await refusal(
        build({ extraOutputs: { "public/sw.js": copy, "dist/client/sw.js": copy } }),
        new Map([...inputsOf(build()), ["public/sw.js", `${copy}//input`]]),
      )),
    ).toMatch(/runtime\/client\/sw\.js is not code the bundler emitted for this output/);
  });

  it("reads a classic script copied from the public directory as a classic script, and still scans it", async () => {
    // Valid only outside strict mode: duplicate parameters.
    const classic = "function pick(a, a) { return a; }\nwindow.pick = pick;\n";
    expect(
      (await refusal(
        build({
          extraOutputs: { "public/legacy.js": classic, "dist/client/legacy.js": classic },
        }),
      )),
    ).toBeNull();
    const loader = 'function load(a, a) { return import("@morph/sdk"); }\n';
    expect(
      (await refusal(
        build({
          extraOutputs: { "public/legacy.js": loader, "dist/client/legacy.js": loader },
        }),
      )),
    ).toMatch(/runtime\/client\/legacy\.js still imports "@morph\/sdk" at run time/);
    // Bundler output stays a module: the same sloppy code there is refused.
    expect(
      (await refusal(
        build({
          client: [{ file: "assets/main.js", code: classic, modules: [], isEntry: true }],
        }),
      )),
    ).toMatch(/dist\/client\/assets\/main\.js is not JavaScript Morph can read/);
  });

  it("reads the Worker graph's sources from the build's inputs, not the workspace the build left", async () => {
    const importing =
      'import { morph } from "@morph/sdk/start";\nexport const read = () => morph;\n';
    // Rewritten during the build: the workspace copy no longer imports the
    // SDK, the input still does, and the final code has no edge.
    const rewritten = build({
      serverEdges: [],
      server: NO_SDK_SERVER,
      sources: { [CONTENT]: "export const read = () => null;\n" },
    });
    expect((await refusal(rewritten, new Map([[CONTENT, importing]])))).toMatch(
      /src\/morph\/content\.ts imports @morph\/sdk\/start, but the code the ssr environment built from it does not/,
    );
    // Deleted during the build: still checked, from the input.
    const deleted = build({ serverEdges: [], server: NO_SDK_SERVER });
    deleted.delete(CONTENT);
    expect((await refusal(deleted, new Map([[CONTENT, importing]])))).toMatch(
      /src\/morph\/content\.ts imports @morph\/sdk\/start, but the code the ssr environment built from it does not/,
    );
    // A Theme module of the Worker's graph the build was not given.
    expect((await refusal(build(), new Map()))).toBe(
      "NATIVE_PROOF_SDK_RESOLUTION: src/morph/content.ts is in the ssr environment's graph but is not one of the files the build was given. A Vite plugin writes it during the build; remove it.",
    );
  });

  it("admits a browser script copied unchanged from the public directory, and still scans it", async () => {
    const copy = "self.addEventListener('install', () => {});";
    expect(
      (await refusal(build({ extraOutputs: { "public/sw.js": copy, "dist/client/sw.js": copy } }))),
    ).toBeNull();
    expect(
      (await refusal(
        build({
          extraOutputs: {
            "public/sw.js": 'import "@morph/sdk";',
            "dist/client/sw.js": 'import "@morph/sdk";',
          },
        }),
      )),
    ).toMatch(/runtime\/client\/sw\.js still imports "@morph\/sdk" at run time/);
    // Changed on the way: not the author's file any more.
    expect(
      (await refusal(
        build({ extraOutputs: { "public/sw.js": copy, "dist/client/sw.js": `${copy}//x` } }),
      )),
    ).toMatch(/runtime\/client\/sw\.js is not code the bundler emitted/);
  });

  it("requires the deployed Worker entry to be a verified entry chunk", async () => {
    expect(
      (await refusal(
        build({
          server: [
            { ...DEFAULT_SERVER[0]!, isEntry: false },
            { ...DEFAULT_SERVER[1]!, isEntry: true },
          ],
        }),
      )),
    ).toMatch(
      /the Worker's entry runtime\/server\/index\.js is not an entry chunk the bundler emitted/,
    );
  });

  it("matches the sentinel as Morph's statement, not as text anywhere in the chunk", async () => {
    expect(
      (await refusal(
        build({
          server: [
            DEFAULT_SERVER[0]!,
            {
              file: "assets/sdk.js",
              code: `export const morph={};const note=${JSON.stringify(nativeSdkSentinel(NONCE, START))};`,
              modules: [START_FILE],
            },
          ],
        }),
      )),
    ).toMatch(/does not reach Morph's copy of it/);
  });

  it("refuses a computed SDK specifier left in the shipped code", async () => {
    expect(
      (await refusal(
        build({
          client: [
            {
              file: "assets/main.js",
              code: "const n='start';import(`@morph/sdk/${n}`);",
              modules: [],
              isEntry: true,
            },
          ],
        }),
      )),
    ).toMatch(/still imports "<computed>" at run time/);
  });

  it("refuses a chunk whose bytes lack the sentinel (a load impostor), or carry another pass's", async () => {
    for (const code of [
      "export const morph={};",
      `export const morph={};${sentinelStatement(START, "f".repeat(32))}`,
    ]) {
      expect(
        (await refusal(
          build({
            server: [DEFAULT_SERVER[0]!, { file: "assets/sdk.js", code, modules: [START_FILE] }],
          }),
        )),
      ).toMatch(
        /the ssr environment imports @morph\/sdk\/start \(src\/morph\/content\.ts\), but the code the build wrote for it does not reach Morph's copy of it/,
      );
    }
  });

  it("refuses a consumer redirected after bundling while Morph's copy sits in an unreached chunk (renderChunk)", async () => {
    expect(
      (await refusal(
        build({
          server: [
            {
              file: "index.js",
              code: 'import "./assets/fake.js";export default {};',
              modules: [CONTENT],
              isEntry: true,
            },
            { file: "assets/fake.js", code: "export const morph={};", modules: [] },
            DEFAULT_SERVER[1]!,
          ],
        }),
      )),
    ).toMatch(/does not reach Morph's copy of it/);
  });

  it("holds a plugin-made importer's chunk to the same reachability, by its own id", async () => {
    // The plugin records a virtual importer by its id ("\0..."), in the edge
    // and in the chunk that holds it (native-start-proof.bundler.test.ts).
    const VIRTUAL = "\0virtual:sdk-reader";
    const reader = (code: string): Chunk => ({
      file: "assets/reader.js",
      code,
      modules: [VIRTUAL],
    });
    const server = (readerCode: string): Chunk[] => [
      {
        file: "index.js",
        code: 'import "./assets/reader.js";import "./assets/sdk.js";export default {};',
        modules: [CONTENT],
        isEntry: true,
      },
      reader(readerCode),
      DEFAULT_SERVER[1]!,
    ];
    const serverEdges = [edge(), edge({ importer: VIRTUAL })];
    expect(
      (await refusal(build({ server: server('import "./sdk.js";export const r=1;'), serverEdges }))),
    ).toBeNull();
    expect(
      (await refusal(build({ server: server("export const r=1;"), serverEdges }))),
    ).toBe(
      "NATIVE_PROOF_SDK_RESOLUTION: the ssr environment imports @morph/sdk/start (virtual:sdk-reader), but the code the build wrote for it does not reach Morph's copy of it. A Vite plugin replaces or drops that module, or redirects the import; remove it.",
    );
  });

  it("refuses a chunk rewritten or removed after the bundle was generated (writeBundle)", async () => {
    expect(
      (await refusal(
        build({
          server: [
            DEFAULT_SERVER[0]!,
            { ...DEFAULT_SERVER[1]!, onDisk: "export const morph={};" },
          ],
        }),
      )),
    ).toMatch(/assets\/sdk\.js in the ssr output is not the code the bundler emitted/);
    expect(
      (await refusal(build({ server: [DEFAULT_SERVER[0]!, { ...DEFAULT_SERVER[1]!, onDisk: null }] }))),
    ).toMatch(/emitted assets\/sdk\.js, but the build did not write it/);
  });

  it("follows the import async kind: a static edge needs a static path, a dynamic one may be lazy", async () => {
    const lazy: Chunk[] = [
      {
        file: "index.js",
        code: 'const m=()=>import("./assets/sdk.js");export default {m};',
        modules: [CONTENT],
        isEntry: true,
      },
      DEFAULT_SERVER[1]!,
    ];
    const dynamicSource = {
      [CONTENT]: 'export const read = () => import("@morph/sdk/start");\n',
    };
    expect(
      (await refusal(
        build({ server: lazy, serverEdges: [edge({ kind: "dynamic" })], sources: dynamicSource }),
      )),
    ).toBeNull();
    expect((await refusal(build({ server: lazy })))).toMatch(/does not reach Morph's copy of it/);
  });

  it("does not require a dynamic import the bundler removed as dead, and does require a static one", async () => {
    const dynamicSource = {
      [CONTENT]: 'export const read = () => import("@morph/sdk/start");\n',
    };
    expect(
      (await refusal(
        build({
          server: NO_SDK_SERVER,
          serverEdges: [edge({ kind: "dynamic" })],
          sources: dynamicSource,
        }),
      )),
    ).toBeNull();
    expect((await refusal(build({ server: NO_SDK_SERVER })))).toMatch(
      /imports @morph\/sdk\/start in the ssr environment, but Morph's copy of it is in no chunk the deployed code reaches/,
    );
  });

  it("refuses a Theme source whose SDK import a transform removed from the Worker's code", async () => {
    expect((await refusal(build({ serverEdges: [], server: NO_SDK_SERVER })))).toBe(
      "NATIVE_PROOF_SDK_RESOLUTION: src/morph/content.ts imports @morph/sdk/start, but the code the ssr environment built from it does not. A Vite plugin rewrites that import; remove it.",
    );
    // Types only: TypeScript drops the import, so no edge is expected.
    expect(
      (await refusal(
        build({
          serverEdges: [],
          server: NO_SDK_SERVER,
          sources: {
            [CONTENT]:
              'import { MorphPage } from "@morph/sdk";\nimport type { Morph } from "@morph/sdk/start";\nexport let page: MorphPage | null = null;\nexport type M = Morph;\n',
          },
        }),
      )),
    ).toBeNull();
  });

  it("refuses a missing record of either kind, another pass's, a foreign file, an empty nonce and a bundle without entries", async () => {
    for (const omit of [
      "resolution.client",
      "resolution.ssr",
      "bundle.client",
      "bundle.ssr",
    ] as const) {
      expect((await refusal(build({ omit: [omit] }))), omit).toMatch(
        /the build wrote no (SDK resolution|bundle) record for its (browser|Worker) output/,
      );
    }
    expect((await refusal(build({ serverRecord: { nonce: "0".repeat(32) } })))).toMatch(
      /resolution\.ssr\.json was not written by this build/,
    );
    expect((await refusal(build({ serverBundle: { nonce: "0".repeat(32) } })))).toMatch(
      /bundle\.ssr\.json was not written by this build/,
    );
    expect((await refusal(build({ extraOutputs: { ".morph/records/other.json": "{}" } })))).toMatch(
      /\.morph\/records\/other\.json, which is not one of Morph's records/,
    );
    await expect(async () => verify(build(), "")).rejects.toThrow(/this build pass has no nonce/);
    // A record that leaves out what was shipped vouches for none of it.
    expect((await refusal(build({ serverBundle: { chunks: [] } })))).toMatch(
      /runtime\/server\/(index|assets\/sdk)\.js is not code the bundler emitted/,
    );
  });

  it("requires the project's lockfile before accepting Vite 7.3.1", async () => {
    expect(
      await refusal(
        build({
          clientRecord: { vite: "7.3.1" },
          serverRecord: { vite: "7.3.1" },
        }),
      ),
    ).toContain("only a lockfile that installs it");
  });

  it("requires the project's lockfile for Vite 8.4 and one Vite across outputs", async () => {
    expect(await refusal(build({ clientRecord: { vite: "8.4.0" }, serverRecord: { vite: "8.4.0" } })))
      .toContain("only a lockfile that installs it");
    expect(await refusal(build({ serverRecord: { vite: "8.3.3" } })))
      .toContain("different Vite versions");
  });

  it("refuses code it cannot read, a computed SDK specifier, a name that is not an entry, and an uncertified Vite", async () => {
    expect((await refusal(build({ serverRecord: { unparsed: ["src/routes/x.tsx"] } })))).toMatch(
      /src\/routes\/x\.tsx names @morph\/sdk in code Morph cannot read/,
    );
    expect(
      (await refusal(
        build({ serverRecord: { computed: [{ importer: "src/routes/x.tsx", kind: "dynamic" }] } }),
      )),
    ).toMatch(/src\/routes\/x\.tsx imports @morph\/sdk through a specifier computed at run time/);
    expect((await refusal(build({ serverEdges: [edge({ specifier: "@morph/sdk/other" })] })))).toMatch(
      /imports "@morph\/sdk\/other", which is not a Morph SDK entry/,
    );
    expect((await refusal(build({ serverRecord: { vite: "8.0.0" } })))).toMatch(
      "ran Vite 8.0.0, not the certified 8.3.8",
    );
  });
});

describe("a Theme source's SDK imports, as compiled code keeps them", () => {
  it("keeps value, side-effect, re-export and dynamic imports, and drops type-only ones in TypeScript", () => {
    expect(
      sourceSdkImports(
        "src/a.tsx",
        [
          'import { morph } from "@morph/sdk/start";',
          'import { MorphPage } from "@morph/sdk";',
          'import type { Morph } from "@morph/sdk/astro";',
          'import "@morph/sdk/section-gate";',
          'export { createMorph } from "@morph/sdk";',
          "export const a = (p: MorphPage) => <p>{String(morph)}</p>;",
          'export const b = () => import("@morph/sdk/start");',
        ].join("\n"),
      ),
    ).toEqual([
      { specifier: "@morph/sdk/section-gate", kind: "static" },
      { specifier: "@morph/sdk", kind: "static" },
      { specifier: "@morph/sdk/start", kind: "static" },
      { specifier: "@morph/sdk/start", kind: "dynamic" },
    ]);
  });

  it("keeps an unused value import in JavaScript, which nothing drops", () => {
    expect(
      sourceSdkImports("src/a.js", 'import { morph } from "@morph/sdk/start";\n'),
    ).toEqual([{ specifier: "@morph/sdk/start", kind: "static" }]);
  });

  it("drops type-only re-exports, which TypeScript erases, and keeps a re-export with one value", () => {
    expect(
      sourceSdkImports(
        "src/a.ts",
        [
          'export { type MorphPage } from "@morph/sdk";',
          'export type { Morph } from "@morph/sdk/start";',
          'export type * from "@morph/sdk/astro";',
        ].join("\n"),
      ),
    ).toEqual([]);
    expect(
      sourceSdkImports("src/a.ts", 'export { type MorphPage, isMorphError } from "@morph/sdk";'),
    ).toEqual([{ specifier: "@morph/sdk", kind: "static" }]);
  });

  it("reads dynamic template specifiers as the shipped-code check does", () => {
    expect(
      sourceSdkImports(
        "src/a.ts",
        "export const a = () => import(`@morph/sdk/start`);\nconst n = 'start';\nexport const b = () => import(`@morph/sdk/${n}`);\n",
      ),
    ).toEqual([
      { specifier: "@morph/sdk/start", kind: "dynamic" },
      { specifier: COMPUTED_SPECIFIER, kind: "dynamic" },
    ]);
  });

  it("is null for a file it cannot parse", () => {
    expect(sourceSdkImports("src/a.ts", "import {")).toBeNull();
  });
});

describe("the native Start build's SDK copy", () => {
  it("is the platform's copy, with one sentinel statement appended to each reserved entry", () => {
    const platform = themeMorphSdkFiles();
    const native = nativeStartSdkFiles(NONCE);
    expect(native.map((file) => file.path)).toEqual(platform.map((file) => file.path));
    const entries = new Set(Object.values(THEME_MORPH_SDK_MODULES));
    for (const [index, file] of native.entries()) {
      const original = platform[index]!;
      if (!entries.has(file.path)) {
        expect(file.content).toBe(original.content);
        continue;
      }
      expect(file.content.startsWith(original.content)).toBe(true);
      const specifier = Object.entries(THEME_MORPH_SDK_MODULES).find(
        ([, path]) => path === file.path,
      )![0];
      expect(file.content.slice(original.content.length)).toContain(
        `Reflect.set(globalThis, Symbol.for("morph.sdk.sentinel"), ${JSON.stringify(nativeSdkSentinel(NONCE, specifier))});`,
      );
    }
    expect(entries.size).toBe(4);
  });

  it("names a different sentinel for each entry and each pass", () => {
    const names = Object.keys(THEME_MORPH_SDK_MODULES).map((specifier) =>
      nativeSdkSentinel(NONCE, specifier),
    );
    expect(new Set(names).size).toBe(names.length);
    expect(nativeSdkSentinel(NONCE, START)).toBe(`morph-sdk:start:${NONCE}:start`);
    expect(nativeSdkSentinel("b".repeat(32), START)).not.toBe(
      nativeSdkSentinel(NONCE, START),
    );
  });
});

describe("the resolution record plugin's identity", () => {
  it("is pinned: change NATIVE_PROOF_VERSION with the plugin once released, and record the hash", () => {
    expect({
      version: NATIVE_PROOF_VERSION,
      sha256: hash(nativeResolutionPluginSource()),
    }).toEqual({ version: "np-5", sha256: PLUGIN_SHA256 });
  });
});

describe("static HTML in a native artifact", () => {
  it("is listed with where it came from, by the public directory the build used", () => {
    const artifactFiles = new Map<string, string>([
      ["runtime/client/about/index.html", "<html>"],
      ["runtime/client/legal.HTM", "<html>"],
      ["runtime/client/_shell.html", "<html>"],
      ["runtime/client/assets/app.js", ""],
    ]);
    const outputs = new Map<string, string>([["static/legal.HTM", "<html>"]]);
    expect(nativeHtmlAssets({ artifactFiles, outputs, publicDir: "static" })).toEqual([
      { path: "runtime/client/_shell.html", source: "spa-shell" },
      { path: "runtime/client/about/index.html", source: "prerender" },
      { path: "runtime/client/legal.HTM", source: "public" },
    ]);
  });
});

const PROOF = {
  version: NATIVE_PROOF_VERSION,
  sdk: {
    environments: [
      { name: "client", output: "client", specifiers: [], edges: 0, sentinelFiles: [] },
      {
        name: "ssr",
        output: "server",
        specifiers: [START],
        edges: 1,
        sentinelFiles: ["runtime/server/assets/sdk.js"],
      },
    ],
  },
  toolchain: { vite: THEME_START_TOOLCHAIN.vite },
  html: [],
};
const withServer = (patch: Record<string, unknown>) => ({
  ...PROOF,
  sdk: {
    environments: [
      PROOF.sdk.environments[0],
      { ...PROOF.sdk.environments[1], ...patch },
    ],
  },
});

describe("a manifest's nativeProof, read back", () => {
  it("is the proof Morph wrote", () => {
    expect(readNativeBuildProof(JSON.parse(JSON.stringify(PROOF)))).toEqual(PROOF);
  });

  it.each([
    ["none", undefined],
    ["another version", { ...PROOF, version: "np-0" }],
    ["another Vite", { ...PROOF, toolchain: { vite: "8.0.0" } }],
    ["no Worker part", { ...PROOF, sdk: { environments: [PROOF.sdk.environments[0]] } }],
    [
      "two Worker parts",
      {
        ...PROOF,
        sdk: { environments: [...PROOF.sdk.environments, PROOF.sdk.environments[1]] },
      },
    ],
    ["an SDK edge with no sentinel file", withServer({ sentinelFiles: [] })],
    ["fewer edges than entries", withServer({ edges: 0 })],
    [
      "a sentinel file that is not JavaScript",
      withServer({ sentinelFiles: ["runtime/server/assets/app.css"] }),
    ],
    [
      "a sentinel file of the other part",
      withServer({ sentinelFiles: ["runtime/client/assets/sdk.js"] }),
    ],
    ["a name that is not an SDK entry", withServer({ specifiers: ["@morph/sdk/other"] })],
    ["a sentinel file without an entry", withServer({ specifiers: [], edges: 0 })],
    ["edges without the names they import", withServer({ specifiers: [], edges: 2, sentinelFiles: [] })],
    ["an HTML entry outside the assets", { ...PROOF, html: [{ path: "x.html", source: "public" }] }],
  ])("is null for %s", (_label, value) => {
    expect(readNativeBuildProof(value)).toBeNull();
  });
});

/**
 * The proof a release sealed before 2026-12-10 carries: schema np-1, from
 * the react-start 1.168.61 toolchain on Vite 7.3.5. Its bytes are in R2 and
 * never change, whatever the toolchain is today.
 */
const SEALED_VITE7_PROOF = {
  ...PROOF,
  version: "np-1",
  toolchain: { vite: "7.3.5" },
};

describe("a proof sealed under an earlier toolchain", () => {
  it("today's tuple is not the sealed one: the schema and the certified Vite both moved", () => {
    expect(NATIVE_PROOF_VERSION).not.toBe("np-1");
    expect(THEME_START_TOOLCHAIN.vite).not.toBe("7.3.5");
    expect(SEALED_NATIVE_PROOF_TUPLES["np-1"]).toEqual(["7.3.5"]);
    expect(SEALED_NATIVE_PROOF_TUPLES["np-2"]).toEqual(["8.3.3", "8.3.8"]);
    expect(SEALED_NATIVE_PROOF_TUPLES["np-3"]).toEqual(["8.3.3", "8.3.8", "8.4.0", "7.3.1"]);
    // Today's tuple is a sealed one too: a release made now is rolled back
    // to later by the same list.
    expect(SEALED_NATIVE_PROOF_TUPLES[NATIVE_PROOF_VERSION]).toContain(
      THEME_START_TOOLCHAIN.vite,
    );
  });

  it("reads the alternate Bun proof only under the current schema", () => {
    const proof = { ...PROOF, toolchain: { vite: "8.4.0" } };
    expect(readNativeBuildProof(proof)).toEqual(proof);
    expect(readNativeBuildProof(proof, "sealed")).toEqual(proof);
    expect(readNativeBuildProof({ ...proof, version: "np-2" }, "sealed")).toBeNull();
  });

  it("reads a project's own Vite 8 only where today's checks bound it to a lockfile", () => {
    const proof = { ...PROOF, toolchain: { vite: "8.5.1" } };
    expect(readNativeBuildProof(proof)).toEqual(proof);
    expect(readNativeBuildProof(proof, "sealed")).toEqual(proof);
    expect(readNativeBuildProof({ ...proof, version: "np-4" }, "sealed")).toBeNull();
    for (const vite of ["8.3.6", "9.0.0", "8.5.1-beta.0"]) {
      expect(readNativeBuildProof({ ...PROOF, toolchain: { vite } })).toBeNull();
    }
  });

  it("the toolchain's Vite of a patch ago is still today's: a Theme's own packages may hold it", () => {
    const patched = { ...PROOF, toolchain: { vite: "8.3.3" } };
    expect(THEME_START_TOOLCHAIN.vite).not.toBe("8.3.3");
    expect(readNativeBuildProof(patched)).toEqual(patched);
    expect(readNativeBuildProof(patched, "sealed")).toEqual(patched);
  });

  it("is not evidence for a new build or a new publication", () => {
    expect(readNativeBuildProof(SEALED_VITE7_PROOF)).toBeNull();
    expect(readNativeBuildProof(SEALED_VITE7_PROOF, "current")).toBeNull();
    expect(
      nativeProductionAdmission({
        runtime: { nativeProof: SEALED_VITE7_PROOF },
        files: [
          { path: "runtime/server/index.js" },
          { path: "runtime/server/assets/sdk.js" },
        ],
      })?.code,
    ).toBe("NATIVE_PROOF_MISSING");
  });

  it("is read as what it was sealed with when its release is activated again", () => {
    expect(readNativeBuildProof(SEALED_VITE7_PROOF, "sealed")).toEqual(
      SEALED_VITE7_PROOF,
    );
    expect(readNativeBuildProof(PROOF, "sealed")).toEqual(PROOF);
    expect(
      nativeProductionAdmission(
        {
          runtime: { nativeProof: SEALED_VITE7_PROOF },
          files: [
            { path: "runtime/server/index.js" },
            { path: "runtime/server/assets/sdk.js" },
          ],
        },
        "sealed",
      ),
    ).toBeNull();
  });

  it.each([
    ["a schema Morph never sealed", { ...SEALED_VITE7_PROOF, version: "np-0" }],
    [
      "a Vite never certified under that schema",
      { ...SEALED_VITE7_PROOF, toolchain: { vite: "7.3.4" } },
    ],
    [
      "today's Vite under the earlier schema",
      { ...SEALED_VITE7_PROOF, toolchain: { vite: THEME_START_TOOLCHAIN.vite } },
    ],
    [
      "the earlier Vite under today's schema",
      { ...PROOF, toolchain: { vite: "7.3.5" } },
    ],
    [
      "a sealed tuple whose proof is inconsistent",
      {
        ...SEALED_VITE7_PROOF,
        sdk: { environments: [SEALED_VITE7_PROOF.sdk.environments[0]] },
      },
    ],
  ])("still refuses %s, sealed or not", (_label, value) => {
    expect(readNativeBuildProof(value, "sealed")).toBeNull();
    expect(readNativeBuildProof(value, "current")).toBeNull();
  });

  it("keeps the rest of the admission for a sealed release: its files and no static HTML", () => {
    expect(
      nativeProductionAdmission(
        {
          runtime: { nativeProof: SEALED_VITE7_PROOF },
          files: [{ path: "runtime/server/index.js" }],
        },
        "sealed",
      )?.message,
    ).toContain(
      "it names runtime/server/assets/sdk.js, which the artifact does not hold",
    );
    expect(
      nativeProductionAdmission(
        {
          runtime: { nativeProof: SEALED_VITE7_PROOF },
          files: [
            { path: "runtime/server/index.js" },
            { path: "runtime/server/assets/sdk.js" },
            { path: "runtime/client/about/index.html" },
          ],
        },
        "sealed",
      )?.code,
    ).toBe("NATIVE_HTML_ASSET_UNAVAILABLE");
  });
});

describe("the native production admission", () => {
  const files = (...extra: string[]) =>
    [
      "runtime/server/index.js",
      "runtime/server/assets/sdk.js",
      "runtime/client/assets/main.js",
      ...extra,
    ].map((path) => ({ path }));

  it("requires the SPA classification, native compiler, registration and file hash together", () => {
    const path = "runtime/client/_shell.html";
    const sha256 = "a".repeat(64);
    const manifest = {
      compilerId: "tanstack-start-native",
      files: [...files(), { path, sha256 }],
      runtime: {
        clientAssetsDirectory: "runtime/client",
        nativeProof: { ...PROOF, html: [{ path, source: "spa-shell" }] },
        staticPages: [
          {
            path: "/_shell.html",
            artifactPath: path,
            sha256,
            spaRoutes: ["/", "/deep"],
          },
        ],
      },
    };
    expect(nativeProductionAdmission(manifest)).toBeNull();
    expect(
      nativeProductionAdmission({ ...manifest, compilerId: "astro-native" }),
    ).not.toBeNull();
    expect(
      nativeProductionAdmission({
        ...manifest,
        files: [...files(), { path, sha256: "b".repeat(64) }],
      }),
    ).not.toBeNull();
    expect(
      nativeProductionAdmission({
        ...manifest,
        runtime: {
          ...manifest.runtime,
          nativeProof: { ...PROOF, html: [{ path, source: "prerender" }] },
        },
      }),
    ).not.toBeNull();
    expect(
      nativeProductionAdmission({
        ...manifest,
        files: [...manifest.files, { path: "runtime/client/_shell", sha256 }],
      }),
    ).not.toBeNull();
  });

  it("admits only exact registered prerender outputs with verified hashes", () => {
    const path = "runtime/client/about/index.html";
    const sha256 = "a".repeat(64);
    const manifest = {
      files: [...files(), { path, sha256 }],
      runtime: {
        clientAssetsDirectory: "runtime/client",
        nativeProof: { ...PROOF, html: [{ path, source: "prerender" }] },
        staticPages: [{ path: "/about", artifactPath: path, sha256 }],
      },
    };
    expect(nativeProductionAdmission(manifest)).toBeNull();
    const mixed = (asset: string, publicHtml = [asset]) => nativeProductionAdmission({
      ...manifest,
      files: [...manifest.files, { path:asset, sha256 }],
      runtime: {...manifest.runtime, publicHtml, nativeProof:{...PROOF,html:[
        {path,source:"prerender"}, {path:asset,source:"public"},
      ]}},
    });
    expect(mixed("runtime/client/google1234.html")).toBeNull();
    expect(mixed("runtime/client/contact.html", [])).not.toBeNull();
    expect(mixed("runtime/client/about.html")).not.toBeNull();
    expect(mixed("runtime/client/_shell.html")).not.toBeNull();
    for (const source of ["spa-shell", "public"]) {
      expect(
        nativeProductionAdmission({
          ...manifest,
          runtime: {
            ...manifest.runtime,
            nativeProof: { ...PROOF, html: [{ path, source }] },
          },
        }),
      ).not.toBeNull();
    }
    expect(
      nativeProductionAdmission({
        ...manifest,
        files: [...files(), { path, sha256: "b".repeat(64) }],
      }),
    ).not.toBeNull();
  });

  it("admits a consistent proof with its files and no HTML", () => {
    expect(
      nativeProductionAdmission({ runtime: { nativeProof: PROOF }, files: files() }),
    ).toBeNull();
  });

  it("refuses a missing or inconsistent proof, or one naming a file the artifact lacks", () => {
    for (const nativeProof of [undefined, withServer({ sentinelFiles: [] })]) {
      expect(
        nativeProductionAdmission({ runtime: { nativeProof }, files: files() })?.code,
      ).toBe("NATIVE_PROOF_MISSING");
    }
    expect(
      nativeProductionAdmission({
        runtime: { nativeProof: PROOF },
        files: [{ path: "runtime/server/index.js" }],
      })?.message,
    ).toContain(
      "it names runtime/server/assets/sdk.js, which the artifact does not hold",
    );
  });

  it("refuses static HTML at any depth and case, naming the file and the path it would be served at", () => {
    expect(
      nativeProductionAdmission({
        runtime: { nativeProof: PROOF },
        files: files("runtime/client/a/B.HTM"),
      }),
    ).toEqual({
      code: "NATIVE_HTML_ASSET_UNAVAILABLE",
      message:
        "NATIVE_HTML_ASSET_UNAVAILABLE: The build would serve runtime/client/a/B.HTM as /a/B.HTM. Only verified fixed pages can be published as static HTML. Check the prerender configuration or remove the conflicting HTML file.",
    });
  });
});

/** sha256 of `nativeResolutionPluginSource()`. */
const PLUGIN_SHA256 =
  "68593d9dfda0ebda40c74c0c702790b249ec0025524beee4a71ae64864d16fcf";

it("rejects a Nitro Worker that consumed a different SSR service chunk", async () => {
  const dir = "node_modules/.nitro/vite/services/ssr";
  const entry = dir + "/index.js";
  const outputs = build({
    server: [{ file: "index.js", code: "export default {}", modules: [], isEntry: true }],
    serverEdges: [],
    serverRecord: { outDir: dir, vite: "8.0.3" },
    serverBundle: { outDir: dir },
    clientRecord: { outDir: ".output/public", vite: "8.0.3" },
  });
  const nitro = { environment: "nitro", nonce: NONCE, outDir: "dist" };
  outputs.set(".morph/records/resolution.nitro.json", JSON.stringify({
    ...nitro, consumer: "server", vite: "8.0.3", publicDir: "public",
    modules: [entry], edges: [], unparsed: [], computed: [],
    serviceHashes: { [entry]: hash("different code") },
  }));
  outputs.set(".morph/records/bundle.nitro.json", JSON.stringify({
    ...nitro, chunks: [{
      fileName: "index.mjs", isEntry: true, isDynamicEntry: false,
      modules: [entry], sha256: hash("export default {}"),
    }],
  }));
  await expect(verifyNativeStartSdkProof({
    outputs, nonce: NONCE,
    directories: { client: ".output/public", server: ".output/server" },
    workerEntry: ".output/server/index.mjs",
    sources: new Map(),
  })).rejects.toThrow("Nitro consumed a changed or unverified SSR service chunk");
});
