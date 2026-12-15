# syntax=docker/dockerfile:1

# Kingdoms of Avarice — single-container image.
# The server serves the built client, the HTTP/REST API, and the game WebSocket
# on one port, backed by a local Turso/libSQL database file. See docker-compose.yml
# for the configured/persistent setup and the README for the ephemeral `docker run`.

# ---------------------------------------------------------------------------
# Stage 1: builder — install all deps and compile shared + server + client.
# Uses the full (non-slim) image so the native @tursodatabase/database module
# can install/build if a prebuilt binary is unavailable.
# ---------------------------------------------------------------------------
FROM node:26-trixie AS builder
WORKDIR /app

# Install dependencies first for better layer caching. Copy every workspace's
# manifest so `npm ci` can resolve the workspace graph.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/client/package.json packages/client/
COPY packages/server/package.json packages/server/
RUN npm ci

# Copy the rest of the source and build everything.
COPY . .
RUN npm run build:shared \
 && npm run build:server \
 && npm run build:client

# Drop devDependencies — the runtime runs compiled JS with node, so tsx,
# typescript, vite, and @types are not needed.
RUN npm prune --omit=dev

# Empty .env keeps the dotenv load quiet, and an empty /data gives the volume
# its ownership; created here because the runtime image has no shell.
RUN touch /app/.env && mkdir /data-skel

# ---------------------------------------------------------------------------
# Stage 2: runtime - Google's distroless Node image (Debian 13): only Node and
# the libraries it needs, with no shell, package manager or other OS tools, so
# far fewer CVEs and a smaller image. Alpine is not an option: the native
# @tursodatabase/database engine ships glibc binaries only, no musl.
# Rebuild with --pull regularly to pick up base-image security fixes.
# ---------------------------------------------------------------------------
FROM gcr.io/distroless/nodejs26-debian13 AS runtime
WORKDIR /app

# PORT and the local DB path. TURSO_PATH points at /data, which is a VOLUME:
# mount it (compose) for persistence, or leave it unmounted (`docker run`) for an
# ephemeral instance that is wiped when the container is removed.
ENV PORT=3001 \
    TURSO_PATH=/data/data.db \
    NODE_ENV=

# Production dependency tree (incl. the native DB module) + built artifacts.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json /app/.env ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/dist ./packages/server/dist
# The migration runner intentionally reads the schema from src/db/turso at runtime.
COPY --from=builder /app/packages/server/src/db/turso/schema.sql ./packages/server/src/db/turso/schema.sql
# Built client (served by the server) and documentation.
COPY --from=builder /app/packages/client/dist ./packages/client/dist
COPY --from=builder /app/Documentation ./Documentation
# Game content, imported on first boot. Owned by the app user (uid 1000)
# because the admin "Export Game Data" action writes here.
COPY --from=builder --chown=1000:1000 /app/data ./data
COPY --from=builder --chown=1000:1000 /data-skel /data
COPY docker-entrypoint.mjs ./docker-entrypoint.mjs

EXPOSE 3001
VOLUME ["/data"]

# The start period covers the schema + content import on first boot.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 3001}/`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# No USER here on purpose: the entrypoint starts as root only to fix ownership of
# the data volume, then drops to uid/gid 1000 before running any application code.
ENTRYPOINT ["/nodejs/bin/node", "/app/docker-entrypoint.mjs"]
