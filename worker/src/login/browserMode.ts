export interface BrowserModeClient {
  getStatus(): Promise<{ mode: "login" | "service" | "stopped" }>;
  setMode(mode: "login" | "service"): Promise<unknown>;
}

/** Restore service mode once the last temporary login session has expired. */
export async function reconcileBrowserMode(
  browser: BrowserModeClient,
  hasValidLoginSession: (now: number) => Promise<boolean>,
  now: () => number = Date.now,
): Promise<"login" | "service" | "stopped"> {
  const status = await browser.getStatus();
  if (status.mode === "login" && !(await hasValidLoginSession(now()))) {
    await browser.setMode("service");
    return "service";
  }
  return status.mode;
}
