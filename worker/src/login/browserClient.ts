import type { Fetcher } from "../accountSites";
import type { SiteName } from "../sites";

export const DEFAULT_BROWSER_CONTROL_URL = "http://browser:7000";

const ALLOWED_EXACT_HOSTS = new Set(["accounts.google.com"]);
const ALLOWED_BASE_DOMAINS = ["kleinanzeigen.de", "wg-gesucht.de", "immobilienscout24.de"] as const;

export const PLATFORM_LOGIN_URLS: Record<SiteName, string> = {
  kleinanzeigen: "https://www.kleinanzeigen.de/m-einloggen.html",
  wggesucht: "https://www.wg-gesucht.de/",
  immoscout: "https://www.immobilienscout24.de/",
};

export interface BrowserStatus {
  mode: "login" | "service" | "stopped";
  chrome_pid: number | null;
  running: boolean;
  uptime_seconds: number;
  sandbox?: boolean;
}

export interface BrowserClient {
  setMode(mode: "login" | "service"): Promise<BrowserStatus>;
  getStatus(): Promise<BrowserStatus>;
  openUrl(url: string): Promise<void>;
}

export class BrowserControlError extends Error {}

export function isAllowedBrowserUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  if (ALLOWED_EXACT_HOSTS.has(host)) return parsed.toString();
  for (const base of ALLOWED_BASE_DOMAINS) {
    if (host === base || host.endsWith(`.${base}`)) return parsed.toString();
  }
  return null;
}

export function createBrowserClient(options: {
  controlUrl?: string;
  controlToken?: string;
  fetcher?: Fetcher;
  timeoutMs?: number;
} = {}): BrowserClient {
  const base = (options.controlUrl || DEFAULT_BROWSER_CONTROL_URL).replace(/\/+$/, "");
  const token = options.controlToken ?? "";
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 20_000;

  async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    if (!token) throw new BrowserControlError("BROWSER_CONTROL_TOKEN is not configured.");
    const headers: Record<string, string> = { "X-Control-Token": token };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, init);
    } catch (error) {
      throw new BrowserControlError(`Browser control request failed: ${error instanceof Error ? error.message : "network error"}`);
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }
    if (!response.ok) {
      const msg = typeof json.error === "string" ? json.error : `HTTP ${response.status}`;
      throw new BrowserControlError(`Browser control ${path} failed: ${msg}`);
    }
    return json as T;
  }

  return {
    setMode(mode) {
      return request<BrowserStatus>("POST", "/mode", { mode });
    },
    getStatus() {
      return request<BrowserStatus>("GET", "/status");
    },
    async openUrl(rawUrl) {
      const checked = isAllowedBrowserUrl(rawUrl);
      if (!checked) throw new BrowserControlError("URL is not on the allowlist.");
      await request<{ ok: boolean }>("POST", "/open", { url: checked });
    },
  };
}
