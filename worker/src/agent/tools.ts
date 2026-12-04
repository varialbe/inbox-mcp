import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  AgentJobStore,
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_WAIT_MS,
  JOB_ID_PATTERN,
  MAX_WAIT_MS,
  type PublicJobView,
} from "./jobs";
import {
  AGENT_BACKENDS,
  AGENT_PLATFORMS,
  AGENT_SCHEMA_NAMES,
  AGENT_UNTRUSTED_NOTICE,
  type AgentBackend,
  type AgentPlatform,
  type AgentSchemaName,
  type AgentSchemaOutputMap,
} from "./schemas";

export class AgentToolError extends Error {}

export interface RunAgentTierOptions {
  db: D1Database;
  owner: string;
  platform: AgentPlatform;
  task: string;
  schemaName: AgentSchemaName;
  backend?: AgentBackend;
  waitMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export type AgentLookupOutcome =
  | {
      status: "completed";
      job_id: string;
      platform: AgentPlatform;
      schema_name: AgentSchemaName;
      backend: AgentBackend;
      source_tier: "agent";
      untrusted_content: true;
      untrusted_notice: string;
      data: AgentSchemaOutputMap[AgentSchemaName];
    }
  | {
      status: "pending" | "running";
      job_id: string;
      platform: AgentPlatform;
      schema_name: AgentSchemaName;
      backend: AgentBackend;
      source_tier: "agent";
      message: string;
    }
  | {
      status: "failed" | "timeout";
      job_id: string;
      platform: AgentPlatform;
      schema_name: AgentSchemaName;
      backend: AgentBackend;
      source_tier: "agent";
      error: string;
    };

const TERMINAL = new Set(["completed", "failed", "timeout"]);

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

function formatJobView(view: PublicJobView): AgentLookupOutcome {
  if (view.status === "completed" && view.result !== null) {
    return {
      status: "completed",
      job_id: view.id,
      platform: view.platform,
      schema_name: view.schema_name,
      backend: view.backend,
      source_tier: "agent",
      untrusted_content: true,
      untrusted_notice: AGENT_UNTRUSTED_NOTICE,
      data: view.result,
    };
  }
  if (view.status === "failed" || view.status === "timeout") {
    return {
      status: view.status,
      job_id: view.id,
      platform: view.platform,
      schema_name: view.schema_name,
      backend: view.backend,
      source_tier: "agent",
      error: view.error ?? `Agent job ${view.status}.`,
    };
  }
  return {
    status: view.status === "running" ? "running" : "pending",
    job_id: view.id,
    platform: view.platform,
    schema_name: view.schema_name,
    backend: view.backend,
    source_tier: "agent",
    message: "Agent job is still running; call agent_result(job_id) to retrieve the result.",
  };
}

/**
 * Tier-3 ("agent") entry point for src/tiers.ts (Task E1) and the agent_lookup MCP tool.
 * Enqueues an isolated agent job, waits up to waitMs (default 120s), and returns either the
 * Zod-validated untrusted result, a pending job_id handle, or a terminal error outcome.
 */
export async function runAgentTier(options: RunAgentTierOptions): Promise<AgentLookupOutcome> {
  const now = options.now ?? Date.now;
  const store = new AgentJobStore(options.db, now);
  const created = await store.createJob({
    owner: options.owner,
    platform: options.platform,
    task: options.task,
    schemaName: options.schemaName,
    backend: options.backend ?? "codex",
    timeoutMs: options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
  });

  const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, options.waitMs ?? DEFAULT_WAIT_MS));
  const pollMs = Math.max(10, Math.min(5_000, options.pollMs ?? 500));
  const deadline = Date.now() + waitMs;

  let view = await store.getJob(created.id, options.owner);
  while (view && !TERMINAL.has(view.status) && Date.now() < deadline && !options.signal?.aborted) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), options.signal);
    view = await store.getJob(created.id, options.owner);
  }

  if (!view) {
    return {
      status: "failed",
      job_id: created.id,
      platform: options.platform,
      schema_name: options.schemaName,
      backend: created.backend,
      source_tier: "agent",
      error: "Agent job disappeared.",
    };
  }
  return formatJobView(view);
}

export async function fetchAgentJobResult(
  db: D1Database,
  owner: string,
  jobId: string,
  now: () => number = Date.now,
): Promise<AgentLookupOutcome> {
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new AgentToolError("Invalid job_id format.");
  }
  const store = new AgentJobStore(db, now);
  const view = await store.getJob(jobId, owner);
  if (!view) {
    throw new AgentToolError("Agent job not found.");
  }
  return formatJobView(view);
}

export const agentToolInputs = {
  lookup: z.object({
    platform: z.enum(AGENT_PLATFORMS).describe("Target platform: kleinanzeigen, wggesucht, or immoscout."),
    task: z.string().min(1).max(2000).describe("Read-only lookup instruction for the sandboxed browser agent."),
    schema_name: z.enum(AGENT_SCHEMA_NAMES).describe("Predefined output schema: conversation_list, conversation, listing, or attachments."),
  }),
  result: z.object({
    job_id: z.string().regex(JOB_ID_PATTERN).describe("Job ID returned by agent_lookup when the job took longer than 120 seconds."),
  }),
};

function toolResponse(work: () => Promise<AgentLookupOutcome>) {
  return async () => {
    try {
      const outcome = await work();
      if (outcome.status === "failed" || outcome.status === "timeout") {
        return {
          content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(outcome) }],
      };
    } catch (error) {
      if (error instanceof AgentToolError) {
        return { content: [{ type: "text" as const, text: error.message }], isError: true };
      }
      console.error("agent tool failed:", error instanceof Error ? error.name : "unknown");
      return { content: [{ type: "text" as const, text: "The server hit an internal error." }], isError: true };
    }
  };
}

export interface RegisterAgentToolsOptions {
  db: D1Database;
  owner: string;
  defaultBackend?: AgentBackend;
  waitMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
}

export function registerAgentTools(server: McpServer, options: RegisterAgentToolsOptions): void {
  const defaultBackend: AgentBackend = options.defaultBackend && (AGENT_BACKENDS as readonly string[]).includes(options.defaultBackend)
    ? options.defaultBackend
    : "codex";

  server.registerTool(
    "agent_lookup",
    {
      title: "Read-only sandboxed agent lookup (tier 3 fallback)",
      description: "Starts an isolated read-only browser agent for kleinanzeigen, wggesucht, or immoscout when API and direct browser fetch fail. "
        + "Accepts only predefined output schemas (conversation_list, conversation, listing, attachments). "
        + "Waits up to 120 seconds and returns either the untrusted validated result or a job_id for agent_result. "
        + AGENT_UNTRUSTED_NOTICE,
      inputSchema: agentToolInputs.lookup,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ platform, task, schema_name }) =>
      toolResponse(() =>
        runAgentTier({
          db: options.db,
          owner: options.owner,
          platform,
          task,
          schemaName: schema_name,
          backend: defaultBackend,
          waitMs: options.waitMs ?? DEFAULT_WAIT_MS,
          timeoutMs: options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
          pollMs: options.pollMs,
          now: options.now,
        }),
      )(),
  );

  server.registerTool(
    "agent_result",
    {
      title: "Get agent lookup job result",
      description: "Retrieves the status or validated untrusted result of an agent_lookup job by job_id. " + AGENT_UNTRUSTED_NOTICE,
      inputSchema: agentToolInputs.result,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ job_id }) =>
      toolResponse(() => fetchAgentJobResult(options.db, options.owner, job_id, options.now))(),
  );
}
