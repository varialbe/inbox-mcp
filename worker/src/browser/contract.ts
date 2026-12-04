// Contract between feat/browse-tiers (implements BrowseCore on the logged-in Chrome via CDP)
// and feat/agent-fallback (exposes it to the sandboxed agent through the safe-browse MCP).
// Everything a BrowseCore returns is UNTRUSTED page content.

export const PLATFORM_DOMAINS = ["wg-gesucht.de", "kleinanzeigen.de", "immobilienscout24.de"] as const;

/** https only, host equal to or a subdomain of one of the three platform domains, no credentials, default port. */
export function isPlatformUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return PLATFORM_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export interface PageLink {
  index: number;
  text: string;
  href: string;
}

export interface PageSnapshot {
  /** Final URL after redirects (always a platform URL, otherwise the call fails). */
  url: string;
  title: string;
  /** Visible text, whitespace-collapsed, truncated (see truncated). */
  text: string;
  truncated: boolean;
  /** Same-platform <a href> links only. */
  links: PageLink[];
}

export class BrowseRefused extends Error {}
export class BrowserBusy extends Error {}

export interface BrowseCore {
  /** GET-navigates a fresh tab in the logged-in context, snapshots it, closes the tab. */
  open(url: string): Promise<PageSnapshot>;
  /** Re-opens fromUrl and navigates to the link with that index (must be a platform link). */
  followLink(fromUrl: string, index: number): Promise<PageSnapshot>;
  /** PNG screenshot (viewport, max 1280x2400) of a platform URL. */
  screenshot(url: string): Promise<Uint8Array>;
}
