# Owner authentication

## Initialize the owner

From `worker/`, run `npm run owner:init` in a private interactive terminal. Enter a password with at least 14 characters. The command prints `OWNER_PASSWORD_HASH` and `OWNER_TOTP_SECRET` values and an `otpauth://` URI for an authenticator app. Add the two environment variables to the server's private environment. Treat the URI and secret like a password; do not paste them into chat or commit them. No owner account is created until both values are configured.

OAuth sign-in at `/authorize` asks for the password and the current six-digit authenticator code. A code can only be used once. Five failed sign-ins from one address block that address for 15 minutes.

## Redirect URI allowlist

Dynamic Client Registration only accepts these defaults:

- `https://chatgpt.com/connector_platform_oauth_redirect`
- `https://chatgpt.com/connector/oauth/` (that prefix, including the connector ID path)
- `https://claude.ai/api/mcp/auth_callback`
- `https://claude.com/api/mcp/auth_callback`
- HTTP loopback callbacks on `localhost` or `127.0.0.1`, any port (for Claude Code and MCP Inspector)

Set `OAUTH_REDIRECT_ALLOWLIST` to a comma-separated replacement list when needed. Client ID Metadata Documents are enabled for `https://chatgpt.com/oauth/client.json` and `https://claude.ai/...` hosts by default; `CIMD_ALLOWED_HOSTS` can replace that host list.

## Connect ChatGPT or Claude

Add the server's public HTTPS `/mcp` URL as a custom MCP connector/server. ChatGPT uses its CIMD document; Claude can use CIMD or Dynamic Client Registration. The client opens the owner sign-in page in a browser. Enter the owner password and authenticator code, then return to the client to complete OAuth. PKCE S256 is required. Access tokens are bound to the server's `/mcp` resource; refresh tokens rotate.

Writes are disabled unless `WRITE_ENABLED=true`. When enabled, sending still requires `confirm: true` after approval of the exact recipient and message. Every `send_message` and `contact_listing` attempt is recorded in `audit_log`.
