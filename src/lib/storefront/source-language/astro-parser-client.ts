/**
 * Core's side of the `.astro` parser Workers (packages/astro-parser-worker):
 * one call over the service binding of the compiler the Theme's toolchain
 * compiles with, and an answer Core can trust or a typed refusal. Never an
 * exception.
 *
 * One parser Worker per `@astrojs/compiler-rs` version, each behind its own
 * binding (`ASTRO_PARSER_0_6_0` for 0.6.0). Which one a call uses is decided
 * once, from the Theme's toolchain (`astroParserForToolchain`, or
 * `astroParserForFiles` for a snapshot of its source), and travels with the
 * call as an `AstroParserBinding`: the binding together with the compiler it
 * must answer from. There is no fallback to another version's binding.
 *
 * Fail-closed by construction. A Theme on a toolchain with no compiler Morph
 * reads (`toolchain-unsupported`), no binding for its compiler
 * (`binding-missing`), a binding that throws or answers without the JSON
 * type (`binding-failed`), a JSON answer that is malformed, not the
 * contract's or about some other source (`invalid-response`): all of them
 * are `unavailable`, and an unavailable parse gives no Design capability.
 * The parser's own refusals arrive as codes in its payload, because an error
 * that crosses a binding keeps only its message.
 *
 * `parseAstroTemplate` is the entry for analysis (contract v2 `template`):
 * it accepts an answer only from the compiler the binding was chosen for and
 * only for a source without diagnostics, and sorts every refusal into the M2
 * plan's failure classes (`AstroParserFailureClass`). None of them is
 * "controlled by code": that is the analysis's verdict on a source it did
 * read. The client gives the class and a reason code; wording is the
 * caller's. It never falls back to any other reading of the source.
 */
import {
  ASTRO_PARSE_CONTRACT_VERSION_REASON,
  ASTRO_PARSER_ERROR_STATUS,
  ASTRO_PARSER_LIMITS,
  ASTRO_PARSER_REQUEST_ID_HEADER,
  ASTRO_PARSER_REQUEST_ID_PATTERN,
  astroParseRequestPath,
  astroParserBindingName,
  astroParserWorkerName,
  checkAstroParseResponse,
  type AstroParseDiagnostics,
  type AstroParseRequest,
  type AstroParseSuccess,
  type AstroParseTemplate,
  type AstroParserErrorCode,
} from "@morph/astro-parser-worker/contract";

import {
  lockedAstroVersion,
  sameAstroMinor,
  selectThemeToolchain,
} from "../theme-framework/theme-toolchain-selection";
import {
  themeToolchainById,
  unregisteredToolchainRefusal,
  type ThemeToolchain,
} from "../theme-framework/theme-toolchains";
import { astroToolchainCompiler } from "./astro-compiler-version";

/** The part of a service binding (`Fetcher`) this client uses. */
export interface AstroParserFetcher {
  fetch(input: string, init: RequestInit): Promise<Response>;
}

/**
 * The parser one call uses, chosen from the Theme's toolchain:
 *
 * - `bound`: the binding of the compiler-rs version the toolchain compiles
 *   with (`compiler`), under `bindingName`;
 * - `unbound`: why there is none. `toolchain-unsupported` when the toolchain
 *   is not a registered Astro one with a compiler Morph reads (a retired or
 *   unknown toolchain included), `binding-missing` when this environment
 *   does not bind that compiler's parser. Every call with it is refused
 *   with the same code and detail.
 */
export type AstroParserBinding =
  | Readonly<{
      status: "bound";
      compiler: string;
      bindingName: string;
      fetcher: AstroParserFetcher;
    }>
  | Readonly<{
      status: "unbound";
      code: "toolchain-unsupported" | "binding-missing";
      detail: string;
    }>;

export type AstroParserUnavailableCode =
  | AstroParserErrorCode
  /** The Theme's toolchain has no compiler-rs Morph reads `.astro` with. */
  | "toolchain-unsupported"
  /** The environment does not bind the parser of the Theme's compiler. */
  | "binding-missing"
  /** The binding is there but nothing answered in the protocol: the call
   * threw (the connection broke), or the reply is not typed as JSON, such
   * as the dev registry's HTTP 503 page when no parser is running behind the
   * binding. */
  | "binding-failed"
  /** A JSON-typed answer that is malformed, not the contract's, or not about
   * the source sent. */
  | "invalid-response"
  /** An answer from a Worker on another contract version. */
  | "contract-mismatch";

export type AstroParseOutcome =
  | { status: "parsed"; result: AstroParseSuccess }
  | {
      status: "unavailable";
      code: AstroParserUnavailableCode;
      detail: string;
    };

function fetcherIn(env: unknown, name: string): AstroParserFetcher | null {
  if (typeof env !== "object" || env === null) return null;
  const candidate = (env as Record<string, unknown>)[name];
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as { fetch?: unknown }).fetch === "function"
  ) {
    return candidate as AstroParserFetcher;
  }
  return null;
}

/**
 * A parser for exactly `compiler`, over `fetcher`. What
 * `astroParserForToolchain` returns when the environment binds it; tests
 * use it to put a local parser behind the client.
 */
export function boundAstroParser(
  fetcher: AstroParserFetcher,
  compiler: string,
): AstroParserBinding {
  return {
    status: "bound",
    compiler,
    bindingName: astroParserBindingName(compiler),
    fetcher,
  };
}

/**
 * The parser of the compiler-rs `toolchain` compiles with, from a Worker
 * `env`. Never another version's: a toolchain with no such compiler is
 * `toolchain-unsupported`, an environment without its binding
 * `binding-missing`.
 */
export function astroParserForToolchain(
  env: unknown,
  toolchain: ThemeToolchain,
): AstroParserBinding {
  const compiler = astroToolchainCompiler(toolchain);
  if (!compiler.ok) {
    return {
      status: "unbound",
      code: "toolchain-unsupported",
      detail: `Morph has no .astro parser for this Theme: ${compiler.detail}`,
    };
  }
  const bindingName = astroParserBindingName(compiler.version);
  const fetcher = fetcherIn(env, bindingName);
  if (!fetcher) {
    return {
      status: "unbound",
      code: "binding-missing",
      detail: `no ${bindingName} service binding in this environment (the .astro parser Worker ${astroParserWorkerName(compiler.version)} for @astrojs/compiler-rs ${compiler.version}, which this Theme's Astro ${toolchain.directDependencies.astro ?? ""} toolchain compiles with)`,
    };
  }
  return { status: "bound", compiler: compiler.version, bindingName, fetcher };
}

/**
 * The parser of a recorded toolchain (a build's `toolchainId`): a retired or
 * unknown identity is `toolchain-unsupported`, never the current toolchain's
 * parser.
 */
export function astroParserForToolchainId(
  env: unknown,
  toolchainId: string | null | undefined,
): AstroParserBinding {
  if (!toolchainId) {
    return {
      status: "unbound",
      code: "toolchain-unsupported",
      detail:
        "Morph has no .astro parser for this build: it records no toolchain",
    };
  }
  const toolchain = themeToolchainById(toolchainId);
  if (!toolchain) {
    return {
      status: "unbound",
      code: "toolchain-unsupported",
      detail: `Morph has no .astro parser for this build: ${unregisteredToolchainRefusal(toolchainId).detail}`,
    };
  }
  return astroParserForToolchain(env, toolchain);
}

/**
 * The parser for a snapshot of an Astro Theme's source: its toolchain chosen
 * from these files by `selectThemeToolchain`, as a new build and a Live
 * Preview of the same files choose it. `files` must be the whole snapshot
 * the call reads (its package.json and package-lock.json decide).
 *
 * Stricter than the selection in one case: a lockfile that installs an
 * `astro` minor with no toolchain of its own. The selection then names the
 * nearest toolchain, for the install to refuse; its compiler is not the one
 * that Astro compiles with, so the parser is `toolchain-unsupported`.
 */
export function astroParserForFiles(
  env: unknown,
  files: readonly Readonly<{ path: string; content?: unknown }>[],
): AstroParserBinding {
  const toolchain = selectThemeToolchain("astro", files);
  const locked = lockedAstroVersion(files);
  const toolchainAstro = toolchain.directDependencies.astro ?? "";
  if (locked !== null && !sameAstroMinor(locked, toolchainAstro)) {
    return {
      status: "unbound",
      code: "toolchain-unsupported",
      detail: `Morph has no .astro parser for this Theme: its package-lock.json installs astro ${locked}, and no registered Astro toolchain is on that minor`,
    };
  }
  return astroParserForToolchain(env, toolchain);
}

/**
 * The detail of an `invalid-response` for a source with a leading UTF-8 BOM,
 * a known limitation: the parser's decoder strips the BOM, so its answer's
 * `source.length` (and every position) is one short of the string sent.
 */
export const SOURCE_BOM_DETAIL =
  "source: leading UTF-8 BOM, which the parser's decoder strips (known limitation)";

const unavailable = (
  code: AstroParserUnavailableCode,
  detail: string,
): AstroParseOutcome => ({ status: "unavailable", code, detail });

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Reads the answer with the parser's own response cap: a well-behaved parser
 * never sends more, so more is not an answer. Null for that, or for bytes
 * that are not UTF-8.
 */
async function readCapped(
  response: Response,
  cap: number,
): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Parses one `.astro` source through the binding. `source` is the file as
 * Core read it from the Theme workspace; the answer is checked against it
 * (hash, size, every position in range) before it is returned.
 */
export async function parseAstroSource(
  binding: AstroParserBinding | null | undefined,
  source: string,
  request: AstroParseRequest,
  options: { requestId?: string } = {},
): Promise<AstroParseOutcome> {
  if (!binding) {
    return unavailable(
      "binding-missing",
      "no .astro parser was chosen for this call",
    );
  }
  if (binding.status === "unbound")
    return unavailable(binding.code, binding.detail);
  try {
    const bytes = new TextEncoder().encode(source);
    if (bytes.byteLength > ASTRO_PARSER_LIMITS.maxSourceBytes) {
      // The parser would refuse it the same way; no reason to send it.
      return unavailable(
        "source-too-large",
        `${bytes.byteLength} bytes; the parser takes at most ${ASTRO_PARSER_LIMITS.maxSourceBytes}`,
      );
    }
    const sourceSha256 = await sha256Hex(bytes);
    const headers: Record<string, string> = {
      "content-type": "text/plain; charset=utf-8",
    };
    if (
      options.requestId &&
      ASTRO_PARSER_REQUEST_ID_PATTERN.test(options.requestId)
    ) {
      headers[ASTRO_PARSER_REQUEST_ID_HEADER] = options.requestId;
    }

    let response: Response;
    try {
      response = await binding.fetcher.fetch(
        `https://astro-parser${astroParseRequestPath(request)}`,
        { method: "POST", headers, body: bytes },
      );
    } catch (error) {
      return unavailable(
        "binding-failed",
        error instanceof Error ? error.message : String(error),
      );
    }

    // Every answer the parser sends, refusals included, is JSON with this
    // type. Anything else did not come from the parser's protocol: when no
    // parser runs behind the binding, the local dev registry answers HTTP
    // 503 with a plain-text page. That is the binding failing, not a
    // malformed answer.
    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      await response.body?.cancel().catch(() => {});
      return unavailable(
        "binding-failed",
        `not a parser answer (HTTP ${response.status}, content-type "${contentType}")`,
      );
    }
    const text = await readCapped(
      response,
      ASTRO_PARSER_LIMITS.maxResponseBytes,
    );
    if (text === null) {
      return unavailable(
        "invalid-response",
        "answer over the response cap, or not UTF-8",
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return unavailable(
        "invalid-response",
        `not JSON (HTTP ${response.status})`,
      );
    }
    const check = checkAstroParseResponse(payload, {
      request,
      sourceSha256,
      sourceBytes: bytes.byteLength,
      sourceLength: source.length,
    });
    if (!check.ok) {
      if (check.reason === ASTRO_PARSE_CONTRACT_VERSION_REASON)
        return unavailable("contract-mismatch", check.reason);
      // Known limitation (contract.ts, "leading UTF-8 BOM"): the parser's
      // decoder strips a BOM, so its length is one short and the answer is
      // not about this string. Still `invalid-response`, never the author's
      // syntax; the source is not stripped here, which would move every
      // offset and change the hash.
      if (check.reason === "source" && source.charCodeAt(0) === 0xfeff)
        return unavailable("invalid-response", SOURCE_BOM_DETAIL);
      return unavailable("invalid-response", check.reason);
    }

    const answer = check.response;
    if (!answer.ok) {
      const { code, detail } = answer.error;
      if (response.status !== ASTRO_PARSER_ERROR_STATUS[code]) {
        return unavailable(
          "invalid-response",
          `${code} with HTTP ${response.status}`,
        );
      }
      return unavailable(code, detail);
    }
    if (response.status !== 200) {
      return unavailable(
        "invalid-response",
        `a result with HTTP ${response.status}`,
      );
    }
    return { status: "parsed", result: answer };
  } catch (error) {
    return unavailable(
      "binding-failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

// ------------------------------------------------------------------ template

/**
 * The M2 plan's failure classes (plan v2 6.2 with the review's point 3). All
 * of them refuse writes; they differ in what the author is told.
 *
 * - `temporarily-unconfirmable`: the platform could not confirm this source
 *   now; the source itself is not at fault.
 * - `capability-limit`: legal source this version cannot handle, such as a
 *   file or an answer over a size limit.
 * - `author-syntax`: the compiler reported diagnostics for this source.
 */
export type AstroParserFailureClass =
  "temporarily-unconfirmable" | "capability-limit" | "author-syntax";

/** The plan's reason codes for refusals that come from the parser call. */
export type AstroParserFailureReason =
  | "parser-binding-missing"
  /** The Theme's toolchain has no compiler-rs Morph reads `.astro` with
   * (retired, unknown, or not Astro): no parser of another version stands
   * in for it. */
  | "parser-toolchain-unsupported"
  | "parser-binding-failed"
  | "parser-invalid-response"
  | "parser-contract-mismatch"
  | "parser-version-mismatch"
  | "parser-busy"
  | "parser-wait-timeout"
  | "parser-trapped"
  | "parser-unavailable"
  /** The Worker reports a fault on its side: `internal`, `invalid-request`,
   * `not-found`, `source-not-utf8`, `source-read-timeout`. Core sends a
   * well-formed request with UTF-8 it encoded itself, so none of these is
   * the source's fault. */
  | "parser-fault"
  | "source-too-large"
  | "result-too-large"
  | "author-syntax";

/** Why a template answer was refused: the transport codes plus two of its own. */
export type AstroTemplateRefusalCode =
  | AstroParserUnavailableCode
  /** The answer names a compiler other than the one the binding was chosen
   * for (the Theme's toolchain's). */
  | "version-mismatch"
  /** The compiler reported diagnostics for the source. */
  | "author-syntax";

export interface AstroParserFailure {
  class: AstroParserFailureClass;
  reason: AstroParserFailureReason;
}

/** Sorts a refusal code into its class and the plan's reason code. */
export function classifyAstroParserRefusal(
  code: AstroTemplateRefusalCode,
): AstroParserFailure {
  const temporarily = (
    reason: AstroParserFailureReason,
  ): AstroParserFailure => ({
    class: "temporarily-unconfirmable",
    reason,
  });
  switch (code) {
    case "binding-missing":
      return temporarily("parser-binding-missing");
    case "toolchain-unsupported":
      return {
        class: "capability-limit",
        reason: "parser-toolchain-unsupported",
      };
    case "binding-failed":
      return temporarily("parser-binding-failed");
    case "invalid-response":
      return temporarily("parser-invalid-response");
    case "contract-mismatch":
      return temporarily("parser-contract-mismatch");
    case "version-mismatch":
      return temporarily("parser-version-mismatch");
    case "parser-busy":
    case "parser-wait-timeout":
    case "parser-trapped":
    case "parser-unavailable":
      return temporarily(code);
    case "internal":
    case "invalid-request":
    case "not-found":
    case "source-not-utf8":
    case "source-read-timeout":
      return temporarily("parser-fault");
    case "source-too-large":
    case "result-too-large":
      return { class: "capability-limit", reason: code };
    case "author-syntax":
      return { class: "author-syntax", reason: "author-syntax" };
  }
}

export type AstroTemplateOutcome =
  | { status: "confirmed"; result: AstroParseTemplate }
  | ({
      status: "refused";
      code: AstroTemplateRefusalCode;
      detail: string;
      /** The compiler's diagnostics, for `author-syntax` only. */
      diagnostics?: AstroParseDiagnostics;
    } & AstroParserFailure);

function refused(
  code: AstroTemplateRefusalCode,
  detail: string,
  diagnostics?: AstroParseDiagnostics,
): AstroTemplateOutcome {
  return {
    status: "refused",
    code,
    detail,
    ...classifyAstroParserRefusal(code),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

/**
 * Asks the parser for the template ranges of one `.astro` source (contract
 * v2 `template`) and accepts the answer only if all of this holds:
 *
 * 1. it passes every check `parseAstroSource` makes: the contract version,
 *    the source's hash, byte size and length, every range inside the source
 *    and every index consistent;
 * 2. its `compiler` is `binding.compiler`, the version the Theme's Astro
 *    toolchain compiles with, since ranges from another compiler need not
 *    match what is built: a binding pointed at the wrong Worker is caught
 *    here. `compiler` is the version in the compiler binding's own
 *    package.json, bundled with the `.wasm` the Worker loads; the Wasm does
 *    not report a version at runtime;
 * 3. `diagnostics.total` is 0.
 *
 * In that order: an answer from another compiler is not trusted for its
 * diagnostics either. Anything else is `refused`, with its class.
 *
 * Known limitation: a source with a leading UTF-8 BOM is refused as
 * `invalid-response` (`temporarily-unconfirmable`, detail
 * `SOURCE_BOM_DETAIL`), never as `author-syntax`, and is not stripped here.
 * See the BOM note in the contract.
 */
export async function parseAstroTemplate(
  binding: AstroParserBinding | null | undefined,
  source: string,
  options: { requestId?: string } = {},
): Promise<AstroTemplateOutcome> {
  const outcome = await parseAstroSource(
    binding,
    source,
    { mode: "template" },
    options,
  );
  if (outcome.status === "unavailable")
    return refused(outcome.code, outcome.detail);
  const result = outcome.result;
  if (result.mode !== "template") {
    // `checkAstroParseResponse` already holds the mode to the request.
    return refused("invalid-response", `a ${result.mode} answer`);
  }
  // `parsed` comes only through a bound parser.
  const expected = binding?.status === "bound" ? binding.compiler : null;
  if (result.compiler !== expected) {
    return refused(
      "version-mismatch",
      `compiler ${result.compiler}; this Theme's toolchain compiles with ${expected}`,
    );
  }
  if (result.diagnostics.total > 0) {
    return refused(
      "author-syntax",
      `${result.diagnostics.total} diagnostic(s)`,
      result.diagnostics,
    );
  }
  return { status: "confirmed", result };
}
