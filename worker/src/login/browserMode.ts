export interface BrowserModeClient {
  getStatus(): Promise<{ mode: "login" | "service" | "stopped" }>;
  setMode(mode: "login" | "service"): Promise<unknown>;
}

export async function hasActiveLoginSession(db: D1Database, now: number): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 FROM login_sessions WHERE expires_at > ? LIMIT 1").bind(now).first());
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

/** Checks whether the remote browser is currently reserved for an active owner login session. */
export async function isBrowserLoginBusy(
  browser: BrowserModeClient,
  db: D1Database,
  now: () => number = Date.now,
): Promise<boolean> {
  return (await reconcileBrowserMode(browser, (at) => hasActiveLoginSession(db, at), now)) === "login";
}
