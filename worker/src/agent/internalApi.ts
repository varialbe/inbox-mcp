import { isIP } from "node:net";
import {
  BrowseRefused,
  BrowserBusy,
  isPlatformUrl,
  type BrowseCore,
  type PageSnapshot,
} from "../browser/contract";
import { boundedBody, SECURITY_HEADERS } from "../guard";
import {
  AgentJobStore,
  constantTimeEqualHex,
  MAX_AGENT_STEPS,
  sha256Hex,
} from "./jobs";
import { AGENT_UNTRUSTED_NOTICE } from "./schemas";

export const INTERNAL_PREFIX = "/internal";
export const INTERNAL_AGENT_PREFIX = "/internal/agent/";
export const DEFAULT_INTERNAL_NET_CIDRS = "";
export const MIN_RUNNER_TOKEN_LENGTH = 32;

const PROXY_HEADERS = [
  "x-forwarded-for",
  "forwarded",
  "x-real-ip",
  "x-forwarded-host",
  "x-forwarded-proto",
  "via",
] as const;

export interface InternalAgentEnv {
  DB: D1Database;
  NODE_RUNTIME?: boolean;
  AGENT_RUNNER_TOKEN?: string;
  INTERNAL_NET_CIDRS?: string;
  BROWSE_CORE?: BrowseCore;
}

const snapshotStore = new Map<string, PageSnapshot>();

function jsonReply(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: SECURITY_HEADERS });
}

function ipv4ToInt(address: string): number | null {
  if (isIP(address) !== 4) return null;
  return address.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

function ipv6ToBigInt(address: string): bigint | null {
  if (isIP(address) !== 6) return null;
  const clean = address.split("%")[0].toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const expandV4 = (parts: string[]): string[] => {
    const last = parts[parts.length - 1];
    if (last && last.includes(".")) {
      const n = ipv4ToInt(last);
      if (n === null) return [];
      return [...parts.slice(0, -1), ((n >>> 16) & 0xffff).toString(16), (n & 0xffff).toString(16)];
    }
    return parts;
  };
  const l = expandV4(left);
  const r = expandV4(right);
  const missing = halves.length === 2 ? 8 - (l.length + r.length) : 0;
  if (missing < 0 || (halves.length === 1 && l.length !== 8)) return null;
  const groups = [...l, ...Array<string>(missing).fill("0"), ...r];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    const part = Number.parseInt(g, 16);
    if (!Number.isInteger(part) || part < 0 || part > 0xffff) return null;
    value = (value << 16n) | BigInt(part);
  }
  return value;
}

export function ipMatchesCidrList(rawIp: string, cidrCsv: string): boolean {
  const ip = rawIp.trim().replace(/^::ffff:/, "");
  if (!isIP(ip)) return false;
  const rules = cidrCsv.split(",").map((s) => s.trim()).filter(Boolean);
  const v4 = ipv4ToInt(ip);
  if (v4 !== null) {
    for (const rule of rules) {
      const [netText, bitsText] = rule.split("/");
      const net = ipv4ToInt(netText);
      if (net === null) continue;
      const bits = bitsText === undefined ? 32 : Number(bitsText);
      if (!Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((v4 & mask) === (net & mask)) return true;
    }
    return false;
  }
  const v6 = ipv6ToBigInt(ip);
  if (v6 === null) return false;
  for (const rule of rules) {
    const [netText, bitsText] = rule.split("/");
    const net = ipv6ToBigInt(netText);
    if (net === null) continue;
    const bits = bitsText === undefined ? 128 : Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0 || bits > 128) continue;
    const shift = BigInt(128 - bits);
    if ((v6 >> shift) === (net >> shift)) return true;
  }
  return false;
}

/** Rejects /internal/* if proxy headers are present, runtime is not Node, or peer IP is outside the configured internal CIDRs (fail-closed if empty). */
export function isInternalRequestAllowed(request: Request, env: Pick<InternalAgentEnv, "NODE_RUNTIME" | "INTERNAL_NET_CIDRS">): boolean {
  if (!env.NODE_RUNTIME) return false;
  for (const header of PROXY_HEADERS) {
    if (request.headers.has(header)) return false;
  }
  const peerIp = request.headers.get("x-internal-peer-ip") ?? "";
  if (!peerIp) return false;
  const cidrs = env.INTERNAL_NET_CIDRS?.trim() || DEFAULT_INTERNAL_NET_CIDRS;
  if (!cidrs) return false;
  return ipMatchesCidrList(peerIp, cidrs);
}

/** Runner API is disabled whenever AGENT_RUNNER_TOKEN is missing, empty, or shorter than 32 characters. */
export function isRunnerApiEnabled(env: Pick<InternalAgentEnv, "AGENT_RUNNER_TOKEN">): boolean {
  return (env.AGENT_RUNNER_TOKEN?.trim() ?? "").length >= MIN_RUNNER_TOKEN_LENGTH;
}

function bearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/.exec(auth.trim());
  return match ? match[1] : null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const bytes = await boundedBody(request, 256 * 1024);
  if (bytes === null) return null;
  if (!bytes.byteLength) return {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

export async function handleInternalAgent(
  request: Request,
  url: URL,
  env: InternalAgentEnv,
  options: { now?: () => number; snapshots?: Map<string, PageSnapshot> } = {},
): Promise<Response> {
  if (!isInternalRequestAllowed(request, env)) {
    return jsonReply(403, { error: "forbidden" });
  }
  if (!isRunnerApiEnabled(env)) {
    return jsonReply(503, { error: "Agent runner API is disabled." });
  }
  if (!url.pathname.startsWith(INTERNAL_AGENT_PREFIX)) {
    return jsonReply(404, { error: "not found" });
  }
  if (request.method !== "POST") {
    return jsonReply(405, { error: "method not allowed" });
  }

  const store = new AgentJobStore(env.DB, options.now);
  const snapshots = options.snapshots ?? snapshotStore;
  const subPath = url.pathname.slice(INTERNAL_AGENT_PREFIX.length);

  if (subPath === "claim") {
    const runnerSecret = env.AGENT_RUNNER_TOKEN?.trim() ?? "";
    const provided = bearerToken(request) ?? "";
    if (runnerSecret.length < MIN_RUNNER_TOKEN_LENGTH || !provided) {
      return jsonReply(401, { error: "unauthorized" });
    }
    const [expectedHash, actualHash] = await Promise.all([sha256Hex(runnerSecret), sha256Hex(provided)]);
    if (!constantTimeEqualHex(expectedHash, actualHash)) {
      return jsonReply(401, { error: "unauthorized" });
    }
    const claimed = await store.claimNextJob();
    return jsonReply(200, claimed ? { job: claimed.job, job_token: claimed.job_token } : { job: null });
  }

  const jobMatch = /^jobs\/([A-Za-z0-9_-]{8,64})\/(navigate|read|follow|screenshot-note|complete|fail)$/.exec(subPath);
  if (!jobMatch) {
    return jsonReply(404, { error: "not found" });
  }
  const [, jobId, action] = jobMatch;
  const token = bearerToken(request);
  if (!token) {
    return jsonReply(401, { error: "unauthorized" });
  }
  const job = await store.authenticateJobToken(jobId, token);
  if (!job) {
    snapshots.delete(jobId);
    return jsonReply(401, { error: "invalid or expired job token" });
  }

  const body = await readJsonBody(request);
  if (body === null) {
    return jsonReply(400, { error: "invalid request body" });
  }

  if (action === "complete") {
    snapshots.delete(jobId);
    const outcome = await store.completeJob(jobId, token, body.result);
    if (!outcome.ok) {
      return jsonReply(outcome.status, { error: outcome.error });
    }
    return jsonReply(200, { ok: true });
  }

  if (action === "fail") {
    snapshots.delete(jobId);
    const message = typeof body.error === "string" ? body.error : "Agent run failed.";
    await store.failJob(jobId, token, message);
    return jsonReply(200, { ok: true });
  }

  if (action === "read") {
    const snap = snapshots.get(jobId);
    if (!snap) return jsonReply(400, { error: "No page opened yet. Call navigate(url) first." });
    if (!isPlatformUrl(snap.url)) return jsonReply(403, { error: "Snapshot URL is outside platform domains." });
    return jsonReply(200, {
      url: snap.url,
      title: snap.title,
      text: snap.text,
      truncated: snap.truncated,
      links: snap.links,
      untrusted_content: true,
      untrusted_notice: AGENT_UNTRUSTED_NOTICE,
    });
  }

  const browseCore = env.BROWSE_CORE;
  if (!browseCore) {
    return jsonReply(503, { error: "BrowseCore is not configured." });
  }

  try {
    if (action === "navigate") {
      const targetUrl = typeof body.url === "string" ? body.url : "";
      if (!isPlatformUrl(targetUrl)) {
        return jsonReply(403, { error: "Only https URLs on kleinanzeigen.de, wg-gesucht.de, or immobilienscout24.de are allowed." });
      }
      const step = await store.recordStep(jobId, targetUrl, MAX_AGENT_STEPS);
      if (!step.ok) {
        return jsonReply(429, { error: "Maximum browser navigation steps exceeded for this job." });
      }
      const snap = await browseCore.open(targetUrl);
      if (!isPlatformUrl(snap.url)) {
        return jsonReply(403, { error: "Navigation redirected outside the allowed platform domains." });
      }
      snapshots.set(jobId, snap);
      return jsonReply(200, {
        url: snap.url,
        title: snap.title,
        text_chars: snap.text.length,
        truncated: snap.truncated,
        links_count: snap.links.length,
        untrusted_content: true,
        untrusted_notice: AGENT_UNTRUSTED_NOTICE,
      });
    }

    if (action === "follow") {
      const snap = snapshots.get(jobId);
      if (!snap) return jsonReply(400, { error: "No page opened yet. Call navigate(url) first." });
      const index = body.index;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
        return jsonReply(400, { error: "Link index must be a non-negative integer." });
      }
      const link = snap.links.find((item) => item.index === index);
      if (!link || !isPlatformUrl(link.href)) {
        return jsonReply(403, { error: `No valid platform link at index ${index}.` });
      }
      const step = await store.recordStep(jobId, link.href, MAX_AGENT_STEPS);
      if (!step.ok) {
        return jsonReply(429, { error: "Maximum browser navigation steps exceeded for this job." });
      }
      const next = await browseCore.followLink(snap.url, index);
      if (!isPlatformUrl(next.url)) {
        return jsonReply(403, { error: "Followed link redirected outside the allowed platform domains." });
      }
      snapshots.set(jobId, next);
      return jsonReply(200, {
        url: next.url,
        title: next.title,
        text_chars: next.text.length,
        truncated: next.truncated,
        links_count: next.links.length,
        untrusted_content: true,
        untrusted_notice: AGENT_UNTRUSTED_NOTICE,
      });
    }

    // screenshot-note
    const snap = snapshots.get(jobId);
    if (!snap) return jsonReply(400, { error: "No page opened yet. Call navigate(url) first." });
    if (!isPlatformUrl(snap.url)) return jsonReply(403, { error: "Snapshot URL is outside platform domains." });
    const bytes = await browseCore.screenshot(snap.url);
    return jsonReply(200, {
      url: snap.url,
      captured: true,
      byte_length: bytes.byteLength,
      note: `Viewport PNG captured (${bytes.byteLength} bytes). Image bytes are withheld from the model.`,
    });
  } catch (error) {
    if (error instanceof BrowseRefused) return jsonReply(403, { error: error.message });
    if (error instanceof BrowserBusy) return jsonReply(503, { error: error.message });
    return jsonReply(502, { error: error instanceof Error ? error.message : "Browser action failed." });
  }
}
