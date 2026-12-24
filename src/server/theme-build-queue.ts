import { storefrontThemeDependencyDal } from "@/lib/storefront/dal/storefront-theme-dependency.dal";
import { createServerThemeBuildService } from "@/lib/storefront/service/theme-build-service.factory";
import type { StorefrontThemeBuildDTO } from "@/lib/storefront/dto/storefront-theme-build.dto";
import type { ThemeBuildService } from "@/lib/storefront/service/theme-build.service";
import {
  createThemeBuildQueueMessage,
  parseStorefrontQueueMessage,
  type ThemeBuildQueue,
} from "@/lib/storefront/service/theme-build-queue";
import { runThemePackagesAhead } from "@/lib/storefront/service/theme-packages-ahead";
import { runReleasePreviewCapture } from "./release-preview-capture";
import { isTerminalThemeBuildStatus } from "@/lib/storefront/theme-build-status";

type QueueMessage = {
  body: unknown;
  ack?: () => void;
};

type ThemeBuildQueueBatch = {
  messages: QueueMessage[];
};

/**
 * The cron's sweep: builds a cut consumer left "building" are failed
 * (`failAbandonedBuilds`), and the dependency request of each is told, as
 * the consumer tells it of any failed build.
 */
export async function sweepAbandonedThemeBuilds(): Promise<number> {
  const failed = await createServerThemeBuildService().failAbandonedBuilds();
  for (const build of failed) {
    try {
      await storefrontThemeDependencyDal.markBuildResult(
        build.id,
        "failed",
        build.errorMessage ?? undefined,
      );
    } catch (error) {
      console.error("Abandoned build's dependency request not updated:", error);
    }
  }
  if (failed.length > 0) {
    console.warn(
      `Failed ${failed.length} abandoned Theme build(s): ${failed.map((build) => build.id).join(", ")}`,
    );
  }
  return failed.length;
}

/** Tells the dependency request behind a build, if any, how it ended. */
async function recordBuildResult(build: StorefrontThemeBuildDTO) {
  if (build.status === "succeeded") {
    await storefrontThemeDependencyDal.markBuildResult(build.id, "ready");
  } else if (build.status === "failed") {
    await storefrontThemeDependencyDal.markBuildResult(
      build.id,
      "failed",
      build.errorMessage ?? undefined,
    );
  }
}

/**
 * Hands a new build to the queue and, meanwhile, does it here if it needs no
 * container (`executeBuildFromPublicFiles`): such a build is over in about
 * the time a message takes to be delivered. Whichever starts it first builds
 * it; the message of a build done here finds it so and is acknowledged.
 *
 * Answers the build as far as it is known. Throws only when nobody has it:
 * it could not be queued, and was not done here either.
 */
export async function dispatchThemeBuild(options: {
  build: StorefrontThemeBuildDTO;
  queue: ThemeBuildQueue;
  service: Pick<ThemeBuildService, "executeBuildFromPublicFiles">;
  /** Keeps the work alive if the browser that asked for it is gone. */
  waitUntil(work: Promise<unknown>): void;
}): Promise<StorefrontThemeBuildDTO> {
  const { build, queue, service } = options;
  const { storefrontId, themeId, sourceRevisionId } = build;
  const here = async () => {
    try {
      const built = await service.executeBuildFromPublicFiles({
        storefrontId,
        themeId,
        buildId: build.id,
        sourceRevisionId,
      });
      if (built) await recordBuildResult(built);
      return built;
    } catch (error) {
      console.warn("Theme build left to the queue:", error);
      return null;
    }
  };
  const work = here();
  options.waitUntil(work);
  const [sent, built] = await Promise.allSettled([
    queue.send(
      createThemeBuildQueueMessage({
        storefrontId,
        themeId,
        buildId: build.id,
      }),
    ),
    work,
  ]);
  const done = built.status === "fulfilled" ? built.value : null;
  if (!done && sent.status === "rejected") throw sent.reason;
  return done ?? build;
}

/** Process one immutable build message at a time. Throwing asks Cloudflare
 * Queues to retry the message instead of acknowledging a transient failure. */
export async function processThemeBuildQueue(
  batch: ThemeBuildQueueBatch,
): Promise<void> {
  const service = createServerThemeBuildService();
  for (const message of batch.messages) {
    let payload;
    try {
      payload = parseStorefrontQueueMessage(message.body);
    } catch {
      // Invalid messages are permanently malformed and must not poison the
      // queue. Acknowledge them after validation fails.
      message.ack?.();
      continue;
    }

    if (payload.type === "release-preview") {
      // A capture is decoration for a release that already exists. Its result
      // is acknowledged either way: retrying a rate-limited screenshot would
      // spend the daily browser budget re-failing, and the page falls back to
      // a placeholder on its own.
      try {
        await runReleasePreviewCapture(payload);
      } catch (error) {
        console.error("Release preview capture threw:", error);
      }
      message.ack?.();
      continue;
    }

    if (payload.type === "theme-packages") {
      // Never retried: a build that needs the packages installs them itself.
      try {
        await runThemePackagesAhead(payload);
      } catch (error) {
        console.error("Installing a Theme's packages ahead threw:", error);
      }
      message.ack?.();
      continue;
    }

    // A build cancelled while still queued is already terminal. Running it
    // would spend a Sandbox on work whose result may never be written, since
    // the runner's completion write loses to the cancellation.
    const existing = await service.getThemeBuild(payload);
    if (existing && isTerminalThemeBuildStatus(existing.status)) {
      message.ack?.();
      continue;
    }

    await recordBuildResult(await service.executeQueuedBuild(payload));
  }
}
