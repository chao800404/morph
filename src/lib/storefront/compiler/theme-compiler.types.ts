/**
 * Morph Theme Compiler Contracts & Types (Phase 4A)
 *
 * Establishes a unified compiler interface shared across Preview,
 * Local Dev, and future Cloudflare Sandbox / Production compilation pipelines.
 */

export type ThemeCompilerFile = {
  path: string;
  content: string;
  mimeType?: string;
  isEntry?: boolean;
};

export type ThemeCompilerInput = {
  files: ThemeCompilerFile[];
  /** Files copied as they are, by digest; see `ThemeBuildBinaryFile`. */
  binaryFiles?: ReadonlyArray<{
    path: string;
    digest: string;
    sizeBytes: number;
  }>;
  /** Large UTF-8 text files stored by digest in R2; omitted when empty. */
  textBlobFiles?: ReadonlyArray<{
    path: string;
    digest: string;
    sizeBytes: number;
  }>;
  /** Build-time external assets cached in R2; omitted when empty. */
  externalAssets?: ReadonlyArray<{
    requestUrl: string;
    finalUrl: string;
    kind: string;
    digest: string;
    sizeBytes: number;
    varyUserAgent?: string;
  }>;
  entry?: string;
  /**
   * The framework the input is built for (`ThemeFrameworkId`). Absent and
   * the unrecorded framework (TanStack Start) hash alike; any other
   * framework hashes differently.
   */
  framework?: string;
  /**
   * Absent: the legacy serialization, unchanged. 2: `framework` and
   * `toolchainId` are required and always hashed (theme-compiler-hasher).
   */
  inputHashFormat?: 2;
  toolchainId?: string;
  dependencies?: Readonly<Record<string, string>>;
  /**
   * The Theme's own installed packages, when it installs any
   * (theme-dependency-install.ts); absent, nothing is hashed for it.
   */
  dependencyInstall?: Readonly<{
    policyVersion: number;
    installKey: string;
    rootScripts: readonly string[];
  }>;
  contentSnapshot?: import("../dto/storefront-theme-build.dto").ThemeBuildContentSnapshot;
  sourceGeneration?: number;
  compilerId?: string;
  compilerVersion?: string;
  themeId?: string;
  storefrontId?: string;
};

export type ThemeCompilerDiagnostic = {
  level: "warning" | "error";
  message: string;
  filePath?: string;
  line?: number;
  column?: number;
};

export type ThemeCompilerResult = {
  success: boolean;
  inputHash: string;
  css?: string;
  js?: string;
  diagnostics: ThemeCompilerDiagnostic[];
  sourceGeneration?: number;
  compiledAt: string;
  tokensCount?: number;
};

export interface ThemeCompiler {
  readonly id: string;
  readonly version: string;
  compile(
    input: ThemeCompilerInput,
    options?: { inputHash?: string },
  ): Promise<ThemeCompilerResult>;
}

export type ThemeCompilerCacheEntry = {
  result: ThemeCompilerResult;
  timestamp: number;
  sourceGeneration?: number;
};
