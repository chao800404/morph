export type PackageRefusalNotice = Readonly<{ title: string; detail: string }>;

const VERSION =
  /installs (\S+) (\d+\.\d+\.\d+)\S*, and Morph builds and proves \S+ Themes with \1 (\d+\.\d+\.\d+)\S*\./;
const NAMES: Readonly<Record<string, string>> = {
  astro: "Astro",
  "@tanstack/react-start": "TanStack Start",
  "@tanstack/react-router": "TanStack Router",
  react: "React",
  vite: "Vite",
};

const older = (left: string, right: string) => {
  const [a, b] = [left, right].map((v) => v.split(".").map(Number));
  const at = a!.findIndex((part, index) => part !== b![index]);
  return at >= 0 && a![at]! < b![at]!;
};

/**
 * Why a site's packages are refused (`planThemeDependencyInstall`), for a
 * person who has not opened its code: an old version is called that.
 */
export function packageRefusalNotice(message: string): PackageRefusalNotice {
  const reason = message.replace(/^[A-Z_]+: /, "");
  const [, name, installed, supported] = VERSION.exec(reason) ?? [];
  if (!name || !installed || !supported) {
    return {
      title: "This site cannot be shown or published yet",
      detail: reason,
    };
  }
  const command = /Run (`[^`]+`)/.exec(reason)?.[1];
  return {
    title: `${NAMES[name] ?? name} ${installed} is too ${older(installed, supported) ? "old" : "new"} for Morph`,
    detail: `Morph works with ${supported}. ${command ? `Run ${command} in your project, check that it still works` : "Change the version in your project"}, then choose the files again.`,
  };
}
