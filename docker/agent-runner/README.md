# Agent Runner (`agent-runner`)

Isolated container for tier-3 (`agent`) fallback execution using OpenAI Codex CLI (`@openai/codex`, `gpt-6-luna`) or Google Antigravity CLI (`agy`, `gemini-4-hydrogen-high`).

## Architecture Choice: Polling Runner vs. `docker compose run`

`mcp-server` must **never** receive the Docker socket (`/var/run/docker.sock`), because Docker socket access grants root-equivalent control over the host. Therefore `agent-runner` runs as a locked-down polling service:

1. `agent-runner` polls `POST http://mcp-server:8787/internal/agent/claim` with `AGENT_RUNNER_TOKEN`.
2. When a job is claimed, `mcp-server` mints a single-use, job-bound `job_token` valid only until `timeout_at`.
3. The supervisor spawns `codex` or `agy` with a **stripped child environment** (`AGENT_RUNNER_TOKEN` is removed) and passes only `SAFE_BROWSE_URL`, `SAFE_BROWSE_JOB_ID`, and `SAFE_BROWSE_JOB_TOKEN`.
4. The model interacts exclusively with `/app/safe-browse-mcp.mjs` (`navigate`, `read_page`, `follow_link`, `screenshot_note`).
5. On completion or timeout, `token_sha256` is cleared in SQLite and the result is re-validated with Zod before being returned.

## Antigravity CLI (`agy`) Licensing & Terms

`agy` is proprietary Google software governed by the Google Terms of Service, the Google Antigravity Additional Terms of Service (`https://antigravity.google/terms`), and the Google Privacy Policy (or Google Cloud Terms of Service when linked to Gemini Enterprise / GCP).

Per the official Antigravity FAQ (`https://antigravity.google/docs/faq`):
- Running the **unmodified** `agy` binary in headless mode (`agy -p`) from another harness is permitted.
- Extracting Antigravity OAuth tokens for third-party clients, modifying the runtime, using it as a raw model proxy, or sharing/pooling credentials across multiple users is prohibited.

Because `inbox-mcp` is a private single-owner server running the unmodified `agy` binary under the owner's own Google account, headless execution conforms to the documented terms. Note that Antigravity records interaction metadata while running unless enterprise/GCP terms or account opt-out settings apply.
