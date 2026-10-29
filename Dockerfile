# syntax=docker/dockerfile:1.6

# ---- Stage 1: build ---------------------------------------------------------
# Install every dependency (dev + prod), generate the Prisma client, and
# compile TS → JS into dist/. This stage is heavy; we only ship the
# artefacts to the runtime stage.
FROM node:20-bookworm-slim AS builder

WORKDIR /app

# OpenSSL is required by Prisma engines on Debian slim.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install deps first so the layer caches across code changes.
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci

# Compile.
COPY tsconfig*.json nest-cli.json ./
COPY src ./src

# Bump Node heap for the TS compile — the project has 25+ feature
# modules and ts-loader peaks well above the default 1.7 GB. Generous
# margin; only applies to the build stage, not runtime.
ENV NODE_OPTIONS=--max-old-space-size=4096
RUN npx prisma generate \
    && npx nest build

# ---- Stage 2: production deps ----------------------------------------------
# Re-resolve only the runtime dependency tree so the final image doesn't
# carry NestJS CLI, TS compiler, or any dev tooling.
FROM node:20-bookworm-slim AS prod-deps

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev \
    && npx prisma generate

# ---- Stage 3: runtime -------------------------------------------------------
FROM node:20-bookworm-slim AS runtime

WORKDIR /app

# OpenSSL + tini for proper PID-1 signal handling (graceful shutdown on
# `docker stop`). Without tini, SIGTERM doesn't propagate cleanly and
# Prisma can leak connections on rolling deploys.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 nodejs \
    && useradd --system --uid 1001 --gid nodejs --shell /usr/sbin/nologin nestjs \
    && mkdir -p /app/uploads /app/backups \
    && chown -R nestjs:nodejs /app

# Copy compiled output, the pruned prod node_modules, and the prisma
# folder (schema + migrations) so `prisma migrate deploy` works at boot.
COPY --chown=nestjs:nodejs --from=builder   /app/dist           ./dist
COPY --chown=nestjs:nodejs --from=prod-deps /app/node_modules   ./node_modules
COPY --chown=nestjs:nodejs --from=prod-deps /app/package.json   ./package.json
COPY --chown=nestjs:nodejs --from=builder   /app/prisma         ./prisma

USER nestjs

ENV NODE_ENV=production \
    PORT=3000

EXPOSE 3000

# Apply outstanding migrations, then start the API. `migrate deploy` is
# the prod-safe variant — it never prompts, never resets, just applies
# anything pending. Wrap with tini so SIGTERM forwards properly to node.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]
