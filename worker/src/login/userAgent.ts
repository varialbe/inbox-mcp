import { setPageUserAgent } from "../accountSites";

/** Reads the login browser's User-Agent from CDP /json/version and uses it for all cookie-bearing requests. */
export async function syncPageUserAgent(cdpUrl: string | undefined, fetcher: typeof fetch = fetch): Promise<boolean> {
  const base = (cdpUrl || "http://browser-internal:9222").replace(/\/+$/, "");
  try {
    const response = await fetcher(`${base}/json/version`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const data = await response.json() as Record<string, unknown>;
    return setPageUserAgent(typeof data["User-Agent"] === "string" ? data["User-Agent"] : null);
  } catch {
    return false;
  }
}
