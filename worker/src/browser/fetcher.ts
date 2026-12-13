import type { Fetcher } from "../accountSites";
import { BrowserBusy, isPlatformUrl } from "./contract";
import { shouldAllowRequest } from "./core";
import { pacePlatformNavigation } from "./limiter";

export type BrowserFetcher = Fetcher & { (input: RequestInfo | URL, init?: RequestInit & { allowWrite?: boolean }): Promise<Response> };

export interface BrowserFetcherOptions {
  cdpUrl?: string;
  isBusy?: () => Promise<boolean> | boolean;
  connect?: (url: string) => Promise<any>;
}

const DEFAULT_CDP_URL = "http://browser-internal:9222";
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
type SerializedBody = null | string | { kind: "bytes"; base64: string } | { kind: "form"; entries: Array<[string, string] | [string, { base64: string; type: string; filename: string }]> };

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function serializeBody(body: BodyInit | null | undefined, headers: Headers): Promise<SerializedBody> {
  if (body == null) return null;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return body.toString();
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    headers.delete("content-type"); // The browser must add the multipart boundary.
    const formEntries: Array<[string, string] | [string, { base64: string; type: string; filename: string }]> = [];
    for (const [name, value] of body.entries()) {
      if (typeof value === "string") formEntries.push([name, value]);
      else formEntries.push([name, { base64: toBase64(new Uint8Array(await value.arrayBuffer())), type: value.type, filename: value.name }]);
    }
    return { kind: "form", entries: formEntries };
  }
  if (body instanceof ArrayBuffer) return { kind: "bytes", base64: toBase64(new Uint8Array(body)) };
  if (body instanceof Uint8Array) return { kind: "bytes", base64: toBase64(body) };
  throw new TypeError(`Unsupported browser fetch body type: ${Object.prototype.toString.call(body)}`);
}

export function createBrowserFetcher(options: BrowserFetcherOptions = {}): BrowserFetcher {
  let browser: any = null;
  const connect = options.connect ?? ((url: string) => import("playwright-core").then(({ chromium }) => chromium.connectOverCDP(url)));
  return async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!isPlatformUrl(url)) throw new TypeError("Browser fetch refused a non-platform URL");
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!ALLOWED_METHODS.has(method)) throw new TypeError("Browser fetch refused this method");
    const allowWrite = (init as RequestInit & { allowWrite?: boolean }).allowWrite === true;
    if (method !== "GET" && !allowWrite) throw new TypeError("Browser fetch write requires allowWrite=true");
    if (await options.isBusy?.()) throw new BrowserBusy("Login läuft gerade");
    await pacePlatformNavigation(url);
    try {
      if (browser && typeof browser.isConnected === "function" && !browser.isConnected()) browser = null;
      browser ??= await connect(options.cdpUrl || DEFAULT_CDP_URL);
      const context = browser.contexts()[0];
      if (!context) throw new Error("CDP browser has no active context (closed)");
      const page = await context.newPage();
      try {
        const requestHeaders = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(init.headers).forEach((value, name) => requestHeaders.set(name, value));
        let body: BodyInit | null | undefined = init.body;
        if (body === undefined && input instanceof Request && input.body) body = new Uint8Array(await input.clone().arrayBuffer());
        const serializedBody = await serializeBody(body, requestHeaders);
        await page.route("**/*", (route: any) => {
          const request = route.request();
          const isAllowedWrite = allowWrite && request.url() === url && request.method().toUpperCase() === method;
          if (isAllowedWrite || shouldAllowRequest(request.method(), request.url(), false)) return route.continue();
          return route.abort();
        });
        await page.goto(new URL(url).origin + "/robots.txt", { waitUntil: "domcontentloaded", timeout: 25_000 });
        if (!isPlatformUrl(page.url())) throw new TypeError("Browser fetch navigation left platform domains");
        const result = await page.evaluate(async ({ requestUrl, requestMethod, headers, body: requestBody }: any) => {
          let bodyInit: BodyInit | undefined;
          if (typeof requestBody === "string") bodyInit = requestBody;
          else if (requestBody?.kind === "bytes") {
            const binary = atob(requestBody.base64);
            bodyInit = Uint8Array.from(binary, (char) => char.charCodeAt(0));
          } else if (requestBody?.kind === "form") {
            const form = new FormData();
            for (const [name, value] of requestBody.entries) {
              if (typeof value === "string") form.append(name, value);
              else {
                const binary = atob(value.base64);
                const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
                form.append(name, new File([bytes], value.filename, { type: value.type }));
              }
            }
            bodyInit = form;
          }
          const response = await fetch(requestUrl, {
            method: requestMethod, headers, body: bodyInit, credentials: "include", redirect: "follow",
          } as any);
          // ArrayBuffers do not survive page.evaluate serialization, so the body travels as base64.
          const bytes = new Uint8Array(await response.arrayBuffer());
          let binary = "";
          for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
          return { status: response.status, statusText: response.statusText, url: response.url, headers: [...response.headers.entries()], bodyBase64: btoa(binary) };
        }, { requestUrl: url, requestMethod: method, headers: Object.fromEntries(requestHeaders.entries()), body: serializedBody });
        if (result.status === 0) throw new Error("Browser fetch returned an opaque redirect response (status 0)");
        if (!isPlatformUrl(result.url)) throw new TypeError("Browser fetch redirect left platform domains");
        const responseBody = Buffer.from(String(result.bodyBase64 ?? ""), "base64");
        const nullBody = [101, 204, 205, 304].includes(result.status);
        return new Response(nullBody ? null : responseBody, { status: result.status, statusText: result.statusText, headers: result.headers });
      } finally {
        await page.close().catch(() => undefined);
      }
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof BrowserBusy)) {
        browser = null;
      }
      throw error;
    }
  };
}
