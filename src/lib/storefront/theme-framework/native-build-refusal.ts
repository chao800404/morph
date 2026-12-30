/** Why a native build cannot run. */
export type NativeBuildRefusal = Readonly<{
  ok: false;
  code: string;
  message: string;
}>;

/** A notice that does not stop the build (for example, an ignored file). */
export type NativeBuildWarning = Readonly<{
  code: string;
  message: string;
  /** Workspace-relative path the notice is about, when there is one. */
  path?: string;
}>;

export const refuseNativeBuild = (
  code: string,
  message: string,
): NativeBuildRefusal => ({
  ok: false,
  code,
  message: `${code}: ${message}`,
});
