FROM node:24-slim AS build
WORKDIR /app/worker
COPY worker/package.json worker/package-lock.json ./
RUN npm ci
COPY worker/src ./src
COPY worker/tsconfig.json worker/tsconfig.build.json ./
RUN mkdir -p /out \
  && npx esbuild src/agent/safeBrowseMcp.ts --bundle --platform=node --format=esm --target=node24 --outfile=/out/safe-browse-mcp.mjs \
  && npx esbuild src/agent/runner.ts --bundle --platform=node --format=esm --target=node24 --outfile=/out/runner.mjs

FROM node:24-slim AS runtime
ARG TARGETARCH=amd64

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex \
  && npm cache clean --force

# Install unmodified Antigravity CLI (agy) from the official manifest with SHA-512 verification.
RUN set -eux; \
  arch="${TARGETARCH:-amd64}"; \
  if [ "$arch" = "x86_64" ]; then arch="amd64"; fi; \
  if [ "$arch" = "aarch64" ]; then arch="arm64"; fi; \
  manifest_url="https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_${arch}.json"; \
  manifest="$(curl -fsSL "$manifest_url")"; \
  dl_url="$(printf '%s' "$manifest" | node -e "const m=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(m.url)")"; \
  sha512="$(printf '%s' "$manifest" | node -e "const m=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(m.sha512)")"; \
  curl -fsSL -o /tmp/agy.tar.gz "$dl_url"; \
  echo "${sha512}  /tmp/agy.tar.gz" | sha512sum -c -; \
  tar -xzf /tmp/agy.tar.gz -C /usr/local/bin antigravity; \
  mv /usr/local/bin/antigravity /usr/local/bin/agy; \
  chmod 0755 /usr/local/bin/agy; \
  rm -f /tmp/agy.tar.gz

RUN useradd --uid 1001 --create-home --home-dir /home/runner --shell /bin/bash runner

WORKDIR /app
COPY --from=build --chown=runner:runner /out/safe-browse-mcp.mjs ./safe-browse-mcp.mjs
COPY --from=build --chown=runner:runner /out/runner.mjs ./runner.mjs

COPY docker/agent-runner/codex-config.toml /etc/agent-runner/codex-config.toml
COPY docker/agent-runner/agy-settings.json /etc/agent-runner/agy-settings.json
COPY docker/agent-runner/agy-mcp-config.json /etc/agent-runner/agy-mcp-config.json
COPY docker/agent-runner/entrypoint.sh /usr/local/bin/agent-entrypoint.sh
RUN chmod 0644 /etc/agent-runner/* && chmod 0755 /usr/local/bin/agent-entrypoint.sh

ENV HOME=/home/runner \
    CODEX_HOME=/home/runner/.codex \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    NODE_ENV=production

USER runner
ENTRYPOINT ["/usr/local/bin/agent-entrypoint.sh"]
CMD ["node", "/app/runner.mjs"]
