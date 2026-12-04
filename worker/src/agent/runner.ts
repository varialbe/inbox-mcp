import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAgentPrompt } from "./prompt";
import { isAgentBackend, validateAgentResult, type AgentBackend, type AgentPlatform, type AgentSchemaName, type JsonSchemaObject } from "./schemas";

export interface RunnerJobPayload {
  id: string;
  platform: AgentPlatform;
  task: string;
  schema_name: AgentSchemaName;
  backend: AgentBackend;
  timeout_seconds: number;
  schema: JsonSchemaObject;
}

export interface BackendCommandSpec {
  command: string;
  args: string[];
  outputPath?: string;
}

const ALLOWED_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TZ",
  "CODEX_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
] as const;

/** Strips runner/server secrets and forwards only safe runtime vars + the single-job token to the agent child process. */
export function buildChildEnv(
  sourceEnv: Record<string, string | undefined>,
  job: { baseUrl: string; jobId: string; jobToken: string },
): Record<string, string> {
  const child: Record<string, string> = {};
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val) child[key] = val;
  }
  child.SAFE_BROWSE_URL = job.baseUrl.replace(/\/+$/, "");
  child.SAFE_BROWSE_JOB_ID = job.jobId;
  child.SAFE_BROWSE_JOB_TOKEN = job.jobToken;
  child.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return child;
}

export function buildBackendCommand(params: {
  backend: AgentBackend;
  prompt: string;
  schemaPath: string;
  outPath: string;
  timeoutSeconds: number;
}): BackendCommandSpec {
  const timeoutSec = Math.max(10, Math.min(300, Math.floor(params.timeoutSeconds)));
  if (params.backend === "agy") {
    return {
      command: process.env.AGY_BIN || "agy",
      args: [
        "-p",
        params.prompt,
        "--model",
        "gemini-4-hydrogen-high",
        "--output-format",
        "json",
        "--json-schema",
        params.schemaPath,
        "--print-timeout",
        `${timeoutSec}s`,
        "--mode",
        "plan",
        "--sandbox",
      ],
    };
  }
  return {
    command: process.env.CODEX_BIN || "codex",
    args: [
      "exec",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="high"',
      "-s",
      "read-only",
      "--skip-git-repo-check",
      "--ephemeral",
      "--output-schema",
      params.schemaPath,
      "-o",
      params.outPath,
      params.prompt,
    ],
    outputPath: params.outPath,
  };
}

export function parseBackendOutput(
  backend: AgentBackend,
  schemaName: AgentSchemaName,
  stdout: string,
  outFileText?: string,
): unknown {
  if (backend === "codex") {
    const raw = (outFileText && outFileText.trim()) ? outFileText.trim() : stdout.trim();
    if (!raw) throw new Error("Codex produced empty output.");
    const parsed = JSON.parse(raw);
    return validateAgentResult(schemaName, parsed);
  }
  const envelope = JSON.parse(stdout.trim()) as Record<string, unknown>;
  if (envelope.status && envelope.status !== "SUCCESS") {
    throw new Error(typeof envelope.error === "string" ? envelope.error : `agy exited with status ${String(envelope.status)}`);
  }
  const candidate = envelope.structured_output !== undefined
    ? envelope.structured_output
    : (typeof envelope.response === "string" ? JSON.parse(envelope.response) : envelope.response);
  return validateAgentResult(schemaName, candidate);
}

async function execSpec(
  spec: BackendCommandSpec,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    const MAX_CAPTURE = 512 * 1024;
    let timedOut = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_CAPTURE) {
        outChunks.push(chunk);
        outBytes += chunk.byteLength;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_CAPTURE) {
        errChunks.push(chunk);
        errBytes += chunk.byteLength;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        code,
        timedOut,
      });
    });
  });
}

async function postJson(url: string, bearer: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { ok: response.ok, status: response.status, json };
}

async function runSingleJob(baseUrl: string, job: RunnerJobPayload, jobToken: string, defaultBackend: AgentBackend): Promise<void> {
  const backend: AgentBackend = isAgentBackend(job.backend) ? job.backend : defaultBackend;
  const workDir = join("/tmp", `work-${job.id}`);
  const schemaPath = join("/tmp", `${job.id}-schema.json`);
  const outPath = join("/tmp", `${job.id}-out.json`);
  mkdirSync(workDir, { recursive: true });
  writeFileSync(schemaPath, JSON.stringify(job.schema), "utf8");

  try {
    const prompt = buildAgentPrompt(job.platform, job.task, job.schema_name);
    const spec = buildBackendCommand({
      backend,
      prompt,
      schemaPath,
      outPath,
      timeoutSeconds: job.timeout_seconds,
    });
    const childEnv = buildChildEnv(process.env, { baseUrl, jobId: job.id, jobToken });
    const timeoutMs = Math.max(10_000, Math.min(300_000, job.timeout_seconds * 1000));
    const execResult = await execSpec(spec, childEnv, workDir, timeoutMs);
    if (execResult.timedOut) {
      await postJson(`${baseUrl}/jobs/${encodeURIComponent(job.id)}/fail`, jobToken, { error: "Agent process timed out." });
      return;
    }
    if (execResult.code !== 0) {
      const msg = execResult.stderr.trim().slice(0, 300) || `Agent exited with code ${execResult.code}`;
      await postJson(`${baseUrl}/jobs/${encodeURIComponent(job.id)}/fail`, jobToken, { error: msg });
      return;
    }
    const outFileText = spec.outputPath && existsSync(spec.outputPath) ? readFileSync(spec.outputPath, "utf8") : undefined;
    const validated = parseBackendOutput(backend, job.schema_name, execResult.stdout, outFileText);
    await postJson(`${baseUrl}/jobs/${encodeURIComponent(job.id)}/complete`, jobToken, { result: validated });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Agent execution failed.";
    await postJson(`${baseUrl}/jobs/${encodeURIComponent(job.id)}/fail`, jobToken, { error: message }).catch(() => undefined);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(schemaPath, { force: true });
    rmSync(outPath, { force: true });
  }
}

async function pollLoop(): Promise<void> {
  const baseUrl = (process.env.MCP_INTERNAL_URL || "http://mcp-server:8787/internal/agent").replace(/\/+$/, "");
  const runnerToken = (process.env.AGENT_RUNNER_TOKEN || "").trim();
  const pollMs = Math.max(500, Number(process.env.AGENT_POLL_MS || 2000));
  const defaultBackend: AgentBackend = process.env.AGENT_BACKEND && isAgentBackend(process.env.AGENT_BACKEND)
    ? process.env.AGENT_BACKEND
    : "codex";

  if (runnerToken.length < 32) {
    console.log("AGENT_RUNNER_TOKEN not configured (requires >= 32 chars); agent-runner idle.");
    setInterval(() => undefined, 60_000);
    return;
  }

  console.log(`agent-runner polling ${baseUrl} (default backend=${defaultBackend})`);
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; });
  process.on("SIGINT", () => { stopping = true; });

  while (!stopping) {
    try {
      const res = await postJson(`${baseUrl}/claim`, runnerToken, {});
      if (res.ok && res.json.job && typeof res.json.job_token === "string") {
        await runSingleJob(baseUrl, res.json.job as RunnerJobPayload, res.json.job_token, defaultBackend);
        continue;
      }
    } catch (error) {
      console.error("agent-runner poll error:", error instanceof Error ? error.message : "unknown");
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function isMainEntry(): boolean {
  try {
    if (!process.argv[1]) return false;
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  pollLoop().catch((error) => {
    console.error("agent-runner fatal error:", error instanceof Error ? error.message : "unknown");
    process.exit(1);
  });
}
