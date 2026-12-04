import { timingSafeEqual } from "node:crypto";
import {
  getAgentJsonSchema,
  isAgentBackend,
  isAgentPlatform,
  isAgentSchemaName,
  validateAgentResult,
  type AgentBackend,
  type AgentPlatform,
  type AgentSchemaName,
  type AgentSchemaOutputMap,
  type JsonSchemaObject,
} from "./schemas";

export const DEFAULT_JOB_TIMEOUT_MS = 300_000;
export const MAX_JOB_TIMEOUT_MS = 300_000;
export const DEFAULT_WAIT_MS = 120_000;
export const MAX_WAIT_MS = 120_000;
export const MAX_AGENT_STEPS = 25;
export const MAX_ERROR_CHARS = 500;
const JOB_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type AgentJobStatus = "pending" | "running" | "completed" | "failed" | "timeout";

export interface AgentJobRow {
  id: string;
  owner: string;
  platform: AgentPlatform;
  task: string;
  schema_name: AgentSchemaName;
  backend: AgentBackend;
  status: AgentJobStatus;
  token_sha256: string | null;
  token_expires: number | null;
  created: number;
  started: number | null;
  finished: number | null;
  timeout_at: number;
  result_json: string | null;
  error: string | null;
  steps_used: number;
  current_url: string | null;
}

export interface ClaimedJob {
  job: {
    id: string;
    platform: AgentPlatform;
    task: string;
    schema_name: AgentSchemaName;
    backend: AgentBackend;
    timeout_seconds: number;
    schema: JsonSchemaObject;
  };
  job_token: string;
}

export interface PublicJobView {
  id: string;
  owner: string;
  platform: AgentPlatform;
  schema_name: AgentSchemaName;
  backend: AgentBackend;
  status: AgentJobStatus;
  created: number;
  started: number | null;
  finished: number | null;
  timeout_at: number;
  steps_used: number;
  result: AgentSchemaOutputMap[AgentSchemaName] | null;
  error: string | null;
}

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

export const sha256Hex = async (value: string): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

export const mintSecretToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const mintJobId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "job_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function cleanJobError(message: string): string {
  return message.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_ERROR_CHARS) || "Agent job failed.";
}

export class AgentJobStore {
  private readonly now: () => number;

  constructor(private readonly db: D1Database, now: () => number = Date.now) {
    this.now = now;
  }

  async expireOverdue(at = this.now()): Promise<void> {
    await this.db.prepare(
      "UPDATE agent_jobs SET status = 'timeout', finished = ?, token_sha256 = NULL, token_expires = NULL, error = COALESCE(error, 'Agent job timed out.') "
      + "WHERE status IN ('pending', 'running') AND timeout_at <= ?",
    ).bind(at, at).run();
  }

  async createJob(input: {
    owner: string;
    platform: AgentPlatform;
    task: string;
    schemaName: AgentSchemaName;
    backend?: AgentBackend;
    timeoutMs?: number;
  }): Promise<{ id: string; status: "pending"; timeout_at: number; backend: AgentBackend }> {
    if (!isAgentPlatform(input.platform)) throw new Error("Unsupported platform");
    if (!isAgentSchemaName(input.schemaName)) throw new Error("Unsupported schema_name");
    const backend: AgentBackend = input.backend && isAgentBackend(input.backend) ? input.backend : "codex";
    const task = input.task.trim().slice(0, 2000);
    if (!task) throw new Error("Task must not be empty");
    const now = this.now();
    await this.expireOverdue(now);
    const timeoutMs = Math.max(1000, Math.min(MAX_JOB_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS));
    const timeoutAt = now + timeoutMs;
    const id = mintJobId();
    await this.db.prepare(
      "INSERT INTO agent_jobs (id, owner, platform, task, schema_name, backend, status, created, timeout_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    ).bind(id, input.owner, input.platform, task, input.schemaName, backend, now, timeoutAt).run();
    return { id, status: "pending", timeout_at: timeoutAt, backend };
  }

  async claimNextJob(): Promise<ClaimedJob | null> {
    const now = this.now();
    await this.expireOverdue(now);
    const candidate = await this.db.prepare(
      "SELECT id FROM agent_jobs WHERE status = 'pending' AND timeout_at > ? ORDER BY created ASC LIMIT 1",
    ).bind(now).first<{ id: string }>();
    if (!candidate) return null;

    const jobToken = mintSecretToken();
    const tokenHash = await sha256Hex(jobToken);
    const claimed = await this.db.prepare(
      "UPDATE agent_jobs SET status = 'running', started = ?, token_sha256 = ?, token_expires = timeout_at "
      + "WHERE id = ? AND status = 'pending' AND timeout_at > ? "
      + "RETURNING id, platform, task, schema_name, backend, timeout_at",
    ).bind(now, tokenHash, candidate.id, now).first<{
      id: string;
      platform: AgentPlatform;
      task: string;
      schema_name: AgentSchemaName;
      backend: AgentBackend;
      timeout_at: number;
    }>();
    if (!claimed) return null;

    const remainingSeconds = Math.max(1, Math.ceil((claimed.timeout_at - now) / 1000));
    return {
      job: {
        id: claimed.id,
        platform: claimed.platform,
        task: claimed.task,
        schema_name: claimed.schema_name,
        backend: claimed.backend,
        timeout_seconds: remainingSeconds,
        schema: getAgentJsonSchema(claimed.schema_name),
      },
      job_token: jobToken,
    };
  }

  async authenticateJobToken(jobId: string, token: string): Promise<AgentJobRow | null> {
    if (!JOB_ID_PATTERN.test(jobId) || !JOB_TOKEN_PATTERN.test(token)) return null;
    const now = this.now();
    await this.expireOverdue(now);
    const row = await this.db.prepare(
      "SELECT * FROM agent_jobs WHERE id = ?",
    ).bind(jobId).first<AgentJobRow>();
    if (!row || row.status !== "running" || !row.token_sha256 || !row.token_expires) return null;
    if (now >= row.token_expires || now >= row.timeout_at) {
      await this.expireOverdue(now);
      return null;
    }
    const candidateHash = await sha256Hex(token);
    if (!constantTimeEqualHex(candidateHash, row.token_sha256)) return null;
    return row;
  }

  async recordStep(jobId: string, currentUrl: string, maxSteps = MAX_AGENT_STEPS): Promise<{ ok: true; steps: number } | { ok: false }> {
    const updated = await this.db.prepare(
      "UPDATE agent_jobs SET steps_used = steps_used + 1, current_url = ? "
      + "WHERE id = ? AND status = 'running' AND steps_used < ? RETURNING steps_used",
    ).bind(currentUrl.slice(0, 2048), jobId, maxSteps).first<{ steps_used: number }>();
    if (!updated) return { ok: false };
    return { ok: true, steps: updated.steps_used };
  }

  async completeJob(
    jobId: string,
    token: string,
    rawResult: unknown,
  ): Promise<{ ok: true; result: AgentSchemaOutputMap[AgentSchemaName] } | { ok: false; status: 401 | 400; error: string }> {
    const job = await this.authenticateJobToken(jobId, token);
    if (!job) return { ok: false, status: 401, error: "Invalid, expired, or already used job token." };

    const now = this.now();
    let validated: AgentSchemaOutputMap[AgentSchemaName];
    try {
      validated = validateAgentResult(job.schema_name, rawResult);
    } catch (error) {
      const reason = cleanJobError(error instanceof Error ? `Result schema validation failed: ${error.message}` : "Result schema validation failed.");
      await this.db.prepare(
        "UPDATE agent_jobs SET status = 'failed', finished = ?, error = ?, token_sha256 = NULL, token_expires = NULL WHERE id = ? AND status = 'running'",
      ).bind(now, reason, jobId).run();
      return { ok: false, status: 400, error: reason };
    }

    const updated = await this.db.prepare(
      "UPDATE agent_jobs SET status = 'completed', finished = ?, result_json = ?, error = NULL, token_sha256 = NULL, token_expires = NULL "
      + "WHERE id = ? AND status = 'running' RETURNING id",
    ).bind(now, JSON.stringify(validated), jobId).first<{ id: string }>();
    if (!updated) return { ok: false, status: 401, error: "Job is no longer active." };
    return { ok: true, result: validated };
  }

  async failJob(jobId: string, token: string, errorMessage: string): Promise<boolean> {
    const job = await this.authenticateJobToken(jobId, token);
    if (!job) return false;
    const now = this.now();
    const updated = await this.db.prepare(
      "UPDATE agent_jobs SET status = 'failed', finished = ?, error = ?, token_sha256 = NULL, token_expires = NULL "
      + "WHERE id = ? AND status = 'running' RETURNING id",
    ).bind(now, cleanJobError(errorMessage), jobId).first<{ id: string }>();
    return Boolean(updated);
  }

  async getJob(jobId: string, owner?: string): Promise<PublicJobView | null> {
    if (!JOB_ID_PATTERN.test(jobId)) return null;
    await this.expireOverdue(this.now());
    const row = owner
      ? await this.db.prepare("SELECT * FROM agent_jobs WHERE id = ? AND owner = ?").bind(jobId, owner).first<AgentJobRow>()
      : await this.db.prepare("SELECT * FROM agent_jobs WHERE id = ?").bind(jobId).first<AgentJobRow>();
    if (!row) return null;

    let result: AgentSchemaOutputMap[AgentSchemaName] | null = null;
    let error = row.error;
    if (row.status === "completed" && row.result_json) {
      try {
        result = validateAgentResult(row.schema_name, JSON.parse(row.result_json));
      } catch {
        return {
          id: row.id,
          owner: row.owner,
          platform: row.platform,
          schema_name: row.schema_name,
          backend: row.backend,
          status: "failed",
          created: row.created,
          started: row.started,
          finished: row.finished,
          timeout_at: row.timeout_at,
          steps_used: row.steps_used,
          result: null,
          error: "Stored result failed schema validation.",
        };
      }
    }
    return {
      id: row.id,
      owner: row.owner,
      platform: row.platform,
      schema_name: row.schema_name,
      backend: row.backend,
      status: row.status,
      created: row.created,
      started: row.started,
      finished: row.finished,
      timeout_at: row.timeout_at,
      steps_used: row.steps_used,
      result,
      error,
    };
  }
}
