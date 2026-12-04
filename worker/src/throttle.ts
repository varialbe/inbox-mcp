export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export const FAILURES_PER_WINDOW = 5;
export const WINDOW_MS = 15 * 60_000;
export const BLOCK_MS = 15 * 60_000;
const MAX_CLIENTS = 5000;

export function clientKey(address: string | null): string {
  const text = (address ?? "").trim().toLowerCase();
  if (!text) return "unknown";
  if (!text.includes(":")) return text.slice(0, 45);
  const [head, tail = ""] = text.split("::", 2);
  const left = head ? head.split(":") : [];
  const right = text.includes("::") && tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right] : left;
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "").slice(0, 4)).join(":") + "::/64";
}

export class FailedAuthThrottle {
  private readonly failures = new Map<string, number[]>();
  private readonly blocked = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  retryAfter(client: string): number {
    const until = this.blocked.get(client);
    if (until === undefined) return 0;
    const left = until - this.now();
    if (left > 0) return Math.ceil(left / 1000);
    this.blocked.delete(client);
    return 0;
  }

  async fail(client: string, limiter?: Limiter): Promise<boolean> {
    const now = this.now();
    const recent = (this.failures.get(client) ?? []).filter((at) => now - at < WINDOW_MS);
    recent.push(now);
    this.failures.delete(client);
    this.failures.set(client, recent);
    let exceeded = recent.length >= FAILURES_PER_WINDOW;
    if (!exceeded && limiter) {
      try {
        exceeded = !(await limiter.limit({ key: client })).success;
      } catch {
        exceeded = false;
      }
    }
    if (exceeded) {
      this.failures.delete(client);
      this.blocked.delete(client);
      this.blocked.set(client, now + BLOCK_MS);
    }
    for (const map of [this.failures, this.blocked]) {
      while (map.size > MAX_CLIENTS) map.delete(map.keys().next().value as string);
    }
    return exceeded;
  }
}
