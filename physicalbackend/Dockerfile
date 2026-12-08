# UNBUILT in Phase 2: not referenced by any compose file and never built or run here.
# Standalone image: build context is the physicalbackend folder only.
# After the first `bun install` creates bun.lock, switch to: bun install --frozen-lockfile --production
FROM oven/bun:1.2 AS deps
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --production

FROM oven/bun:1.2 AS production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production
USER bun
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD curl -fsS http://localhost:4100/health || exit 1
CMD ["bun", "run", "src/index.ts"]
