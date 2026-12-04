# Squid Egress Proxy (`egress-proxy`)

The `agent-runner` container sits exclusively on the `internal` Docker network (`internal: true`) and has no direct internet route. Its only outbound path is through this Squid proxy (`http://egress-proxy:3128`).

## Allowlist Policy

Only HTTPS (`CONNECT` on port `443`) to model/authentication endpoints is allowed. Private/loopback/metadata IP ranges are denied (`to_private`) and query strings are stripped from logs (`strip_query_terms on`).

Platform domains (`wg-gesucht.de`, `kleinanzeigen.de`, `immobilienscout24.de`) are **not** on the allowlist; the agent can only inspect platforms through the read-only `safebrowse` MCP bridge via `mcp-server`.

### Codex endpoints
- `.chatgpt.com` (covers `chatgpt.com`)
- `.openai.com` (covers `auth.openai.com`, `api.openai.com`, and subdomains)

### Antigravity CLI (`agy`) endpoints
Determined from official Antigravity documentation (`https://antigravity.google/docs/enterprise`, `https://antigravity.google/docs/install`) and inspection of the `agy` binary (`v1.5.24`):
- OAuth / identity: `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`, `sts.googleapis.com`, `iamcredentials.googleapis.com`
- Antigravity / Gemini backend & model catalog: `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `generativelanguage.googleapis.com`, `aicode.googleapis.com`, `antigravity.google`
- Gemini Enterprise / Vertex AI regional & global endpoints: `aiplatform.googleapis.com`, `aiplatform.us.rep.googleapis.com`, `aiplatform.eu.rep.googleapis.com`, `businessaicode.googleapis.com`, `businessaicode.us.rep.googleapis.com`, `businessaicode.eu.rep.googleapis.com`, `discoveryengine.googleapis.com`, `us-discoveryengine.googleapis.com`, `eu-discoveryengine.googleapis.com`

Auto-updates are disabled (`AGY_CLI_DISABLE_AUTO_UPDATE=true`), so the updater domain (`*.run.app`) is omitted.
