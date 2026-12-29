// Only recognize a literal prebuild command. Never forward a shell string,
// package-manager lifecycle hooks or flags to the isolated probe.
export function startAssetScript(
  files: readonly { path: string; content: string }[],
): string | undefined {
  const pkg = files.find((file) => file.path === "package.json");
  if (
    !pkg ||
    files.some((file) => /^astro\.config\.(?:mjs|js|ts|mts)$/.test(file.path))
  )
    return;
  let manifest;
  try {
    manifest = JSON.parse(pkg.content);
  } catch {
    return;
  }
  if (!manifest?.dependencies?.["@tanstack/react-start"]) return;
  const scripts = manifest.scripts;
  if (typeof scripts?.build !== "string") return;
  const name = /^(?:pnpm|npm|bun) run ([\w:-]+) && vite build$/.exec(
    scripts.build,
  )?.[1];
  if (
    !name ||
    !Object.hasOwn(scripts, name) ||
    typeof scripts[name] !== "string"
  )
    return;
  const script = /^tsx (scripts\/[\w-]+\.[cm]?[jt]sx?)$/.exec(
    scripts[name],
  )?.[1];
  if (
    script &&
    files.some(
      (file) =>
        file.path === script &&
        /\bfetch\s*\(\s*['"]https:\/\/fonts\.googleapis\.com\/css2?\?/.test(
          file.content,
        ),
    )
  )
    return script;
}
