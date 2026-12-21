import type { DurableStore, LinkIndex } from "../../src/setup";

export function memoryStorage(): DurableStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
    async delete(key: string) { return data.delete(key); },
    async list({ prefix }: { prefix: string }) { return new Map([...data].filter(([k]) => k.startsWith(prefix))); },
  };
}

export function memoryIndex(): LinkIndex & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async get(key: string) { return data.get(key) ?? null; },
    async put(key: string, value: string) { data.set(key, value); },
    async delete(key: string) { data.delete(key); },
  };
}

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

export interface Answer {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  setCookies?: string[];
}

export function scriptedFetch(answers: (call: Call) => Answer | Error): { fetcher: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher = (async (input: any, init: any = {}) => {
    const call: Call = {
      method: init.method ?? "GET", url: String(input), headers: { ...(init.headers ?? {}) },
      body: typeof init.body === "string" && init.body ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const answer = answers(call);
    if (answer instanceof Error) throw answer;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    const headers = new Headers({ "content-type": answer.json === undefined ? "text/html" : "application/json", ...(answer.headers ?? {}) });
    for (const line of answer.setCookies ?? []) headers.append("set-cookie", line);
    return new Response(text, { status: answer.status ?? 200, headers });
  }) as typeof fetch;
  return { fetcher, calls };
}

export const fakeJwt = (claims: Record<string, unknown>): string =>
  `h.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.s`;
