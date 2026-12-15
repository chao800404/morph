import type { Page, Request, Response } from "@playwright/test";

// Never log URLs, request data, response bodies or browser error messages.
export async function diagnoseAction(
  page: Page,
  action: "sign-in" | "starter-review",
  matches: (url: string) => boolean,
  run: () => Promise<void>,
) {
  const start = Date.now();
  const events: string[] = [];
  function record(event: string) {
    if (events.length < 16) events.push(`${Date.now() - start}ms ${event}`);
  }
  function request(req: Request) {
    if (matches(req.url())) record(`sent ${req.resourceType()}`);
    else if (req.isNavigationRequest()) record("navigation");
  }
  function response(res: Response) {
    if (matches(res.url())) record(`status ${res.status()}`);
  }
  function failed(req: Request) {
    if (matches(req.url())) record("request failed");
  }
  function finished(req: Request) {
    if (matches(req.url())) record("finished");
  }
  const pageError = () => record("page error");
  page.on("request", request);
  page.on("response", response);
  page.on("requestfailed", failed);
  page.on("requestfinished", finished);
  page.on("pageerror", pageError);
  try {
    await run();
  } catch (error) {
    console.error("[action-failed]", {
      action,
      elapsedMs: Date.now() - start,
      onSignIn: new URL(page.url()).pathname.startsWith("/sign-in"),
      events,
    });
    throw error;
  } finally {
    page.off("request", request);
    page.off("response", response);
    page.off("requestfailed", failed);
    page.off("requestfinished", finished);
    page.off("pageerror", pageError);
  }
}
