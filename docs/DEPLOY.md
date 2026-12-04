# Deployment (Apache Reverse Proxy + Docker Compose)

`mcp-server` binds only to `127.0.0.1:8787` and sits behind Apache with TLS termination.

## Apache VirtualHost Rules

Apache **must** hard-block `/internal` and forward **only** the public MCP, OAuth, login, and download paths (`/mcp`, `/oauth*`, `/.well-known/*`, `/authorize`, `/token`, `/register`, `/login*`, `/dl/*`). Deny all other paths by default.

```apache
<VirtualHost *:443>
    ServerName inbox.example.org

    SSLEngine on
    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"

    # Hard-block internal runner/job API before any ProxyPass rule.
    <Location /internal>
        Require all denied
    </Location>

    # Default deny; allow only the documented public routes.
    <Location />
        Require all denied
    </Location>

    <LocationMatch "^/(mcp|oauth.*|\.well-known/.*|authorize(/.*)?|token|register|login(/.*)?|dl/.*)$">
        Require all granted
    </LocationMatch>

    # WebSocket tunnel for noVNC (/login/vnc)
    ProxyPass /login/vnc ws://127.0.0.1:8787/login/vnc
    ProxyPassReverse /login/vnc ws://127.0.0.1:8787/login/vnc

    ProxyPass /mcp http://127.0.0.1:8787/mcp
    ProxyPassReverse /mcp http://127.0.0.1:8787/mcp

    ProxyPass /oauth http://127.0.0.1:8787/oauth
    ProxyPassReverse /oauth http://127.0.0.1:8787/oauth

    ProxyPass /.well-known/ http://127.0.0.1:8787/.well-known/
    ProxyPassReverse /.well-known/ http://127.0.0.1:8787/.well-known/

    ProxyPass /authorize http://127.0.0.1:8787/authorize
    ProxyPassReverse /authorize http://127.0.0.1:8787/authorize

    ProxyPass /token http://127.0.0.1:8787/token
    ProxyPassReverse /token http://127.0.0.1:8787/token

    ProxyPass /register http://127.0.0.1:8787/register
    ProxyPassReverse /register http://127.0.0.1:8787/register

    ProxyPass /login http://127.0.0.1:8787/login
    ProxyPassReverse /login http://127.0.0.1:8787/login

    ProxyPass /dl/ http://127.0.0.1:8787/dl/
    ProxyPassReverse /dl/ http://127.0.0.1:8787/dl/
</VirtualHost>
```

Required Apache modules: `proxy`, `proxy_http`, `proxy_wstunnel`, `headers`, `ssl`.

## Network & Secret Notes

- Requests arriving via Apache + `127.0.0.1:8787` enter `mcp-server` with the Docker bridge gateway IP (`172.16.0.0/12`) and `X-Forwarded-For` headers.
- `mcp-server` rejects `/internal/*` whenever proxy headers are present OR the peer IP is outside `INTERNAL_NET_CIDRS`.
- `docker-compose.yml` isolates `agent-runner` on `agentnet` (`172.30.99.0/24`, `internal: true`) and pins `INTERNAL_NET_CIDRS=172.30.99.0/24`. The code default for `INTERNAL_NET_CIDRS` is empty (fail closed).
- `AGENT_RUNNER_TOKEN` must be at least 32 characters (e.g. `openssl rand -hex 32`); otherwise `/internal/agent/*` is completely disabled.
