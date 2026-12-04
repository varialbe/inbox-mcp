import { expect, test } from "vitest";
import { registerAccountTools } from "../src/accountTools";
import { fakeD1 } from "./helpers/d1";

function registered(writeEnabled?: string) {
  const tools = new Map<string, { config: any; handler: (args: any) => Promise<any> }>();
  const server = { registerTool: (name: string, config: any, handler: (args: any) => Promise<any>) => tools.set(name, { config, handler }) } as any;
  const calls: unknown[] = [];
  const service = {
    reply: async (...args: unknown[]) => (calls.push(args), { sent: true }),
    contact: async (...args: unknown[]) => (calls.push(args), { sent: true }),
  } as any;
  const db = fakeD1();
  registerAccountTools(server, service, { probeAllowed: false, writeEnabled, db: db.db });
  return { tools, calls, db };
}

test("write tools are renamed and dry-run without platform calls while auditing", async () => {
  const s = registered();
  expect(s.tools.has("reply_to_conversation")).toBe(false);
  expect(s.tools.has("send_message")).toBe(true);
  const result = await s.tools.get("send_message")!.handler({ site: "wggesucht", id: "conv-1", text: "hello", confirm: true });
  expect(s.calls).toEqual([]);
  const payload = JSON.parse(result.content[0].text);
  expect(payload).toMatchObject({ dry_run: true, sent: false, site: "wggesucht", target: "conv-1", text: "hello" });
  expect(s.db.raw.prepare("SELECT tool, platform, target, text, result FROM audit_log").all()).toEqual([
    { tool: "send_message", platform: "wggesucht", target: "conv-1", text: "hello", result: "dry_run" },
  ]);
});

test("writes still require confirm and write annotations identify destructive actions", async () => {
  const s = registered("true");
  const result = await s.tools.get("contact_listing")!.handler({ site: "kleinanzeigen", ad: "1234567890", text: "hello", confirm: false, contact_fields: {} });
  expect(result.isError).toBe(true);
  expect(s.calls).toEqual([]);
  expect((s.db.raw.prepare("SELECT result FROM audit_log").get() as any).result).toBe("rejected");
  expect(s.tools.get("send_message")!.config.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
});

test("enabled writes call the service and audit the sent outcome", async () => {
  const s = registered("true");
  await s.tools.get("send_message")!.handler({ site: "wggesucht", id: "conv-2", text: "approved", confirm: true });
  expect(s.calls).toHaveLength(1);
  expect((s.db.raw.prepare("SELECT result FROM audit_log").get() as any).result).toBe("sent");
});

test("WRITE_ENABLED must be exactly true to allow platform writes", async () => {
  for (const setting of ["TRUE", "1", "", undefined]) {
    const s = registered(setting);
    const result = await s.tools.get("send_message")!.handler({ site: "wggesucht", id: "conv-3", text: "dry run", confirm: true });
    expect(s.calls, String(setting)).toEqual([]);
    expect(JSON.parse(result.content[0].text), String(setting)).toMatchObject({ dry_run: true, sent: false });
    expect((s.db.raw.prepare("SELECT result FROM audit_log").get() as any).result).toBe("dry_run");
  }
});
