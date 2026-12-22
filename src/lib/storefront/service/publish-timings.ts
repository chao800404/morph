/**
 * Where one publish's wall time went, as one structured line written however
 * the publish ends. Phases are elapsed times and may nest: `deploymentMs`
 * contains the site's migrations and `publishTemplateMs` the build check.
 */
export type PublishTimings = {
  themeBuildId: string | null;
  releaseId: string | null;
  skippedDeployment: boolean;
  phase<T>(name: string, work: () => Promise<T>): Promise<T>;
};

export async function withPublishTimings<T>(
  ids: Readonly<{ storefrontId: string; themeId: string }>,
  publish: (timings: PublishTimings) => Promise<T>,
  log: (line: string) => void = (line) => console.info(line),
): Promise<T> {
  const startedAt = Date.now();
  const phases: Record<string, number> = {};
  const timings: PublishTimings = {
    themeBuildId: null,
    releaseId: null,
    skippedDeployment: false,
    async phase(name, work) {
      const phaseStartedAt = Date.now();
      try {
        return await work();
      } finally {
        const key = `${name}Ms`;
        phases[key] = (phases[key] ?? 0) + Date.now() - phaseStartedAt;
      }
    },
  };
  try {
    return await publish(timings);
  } finally {
    log(JSON.stringify({
      scope: "storefront.theme.publish.timings",
      storefrontId: ids.storefrontId,
      themeId: ids.themeId,
      themeBuildId: timings.themeBuildId,
      releaseId: timings.releaseId,
      skippedDeployment: timings.skippedDeployment,
      ...phases,
      totalMs: Date.now() - startedAt,
    }));
  }
}
