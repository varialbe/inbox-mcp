import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

import { verifyLoginSessionCookie, type LoginStore } from "./links";

export const DEFAULT_VNC_HOST = "browser";
export const DEFAULT_VNC_PORT = 6080;

export interface VncProxyDeps {
  store: LoginStore;
  expectedOrigin: string;
  vncHost?: string;
  vncPort?: number;
  now?: () => number;
}

const FORWARDED_WS_HEADERS = [
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
] as const;

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore write errors on closing socket
  }
  socket.destroy();
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

export async function handleVncUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: VncProxyDeps,
): Promise<boolean> {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (path !== "/login/vnc") return false;

  const expected = normalizeOrigin(deps.expectedOrigin);
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  if (!expected || !origin || origin !== expected) {
    rejectUpgrade(socket, "403 Forbidden");
    return true;
  }

  const cookieHeader = typeof req.headers.cookie === "string" ? req.headers.cookie : undefined;
  const ok = await verifyLoginSessionCookie(deps.store, cookieHeader, (deps.now ?? Date.now)());
  if (!ok) {
    rejectUpgrade(socket, "401 Unauthorized");
    return true;
  }

  const host = deps.vncHost || DEFAULT_VNC_HOST;
  const port = deps.vncPort ?? DEFAULT_VNC_PORT;
  const upstream = connect(port, host);

  const cleanup = () => {
    socket.destroy();
    upstream.destroy();
  };

  upstream.on("error", () => rejectUpgrade(socket, "502 Bad Gateway"));
  socket.on("error", cleanup);

  upstream.once("connect", () => {
    const lines = ["GET /websockify HTTP/1.1", `Host: ${host}:${port}`];
    for (const name of FORWARDED_WS_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string" && value) lines.push(`${name}: ${value}`);
    }
    lines.push("", "");
    upstream.write(lines.join("\r\n"));
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on("close", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
  return true;
}
