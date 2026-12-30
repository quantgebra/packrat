# syntax=docker/dockerfile:1.7
# the PackRat server image; build from the repository root with docker build -f docker/Dockerfile -t packrat:local .
# Everything PackRat keeps is under /data. Set DATABASE_URL to a postgres:// URL to use Postgres instead of SQLite.

# the build stage compiles the server's TypeScript and its browser scripts
FROM node:24-bookworm-slim AS build
RUN npm install --global pnpm@12.14.0
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packrat-server/package.json packrat-server/
COPY packrat-cli/package.json packrat-cli/
COPY packrat-skills/package.json packrat-skills/
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    NPM_CONFIG_USERCONFIG=/root/.npmrc pnpm install --frozen-lockfile --filter @quantgebra/packrat-server...
COPY packrat-skills packrat-skills
COPY packrat-server packrat-server
RUN pnpm --filter @quantgebra/packrat-skills build && pnpm --filter @quantgebra/packrat-server build
ARG BUILD_VERSION=""
ARG BUILD_COMMIT=""
ARG BUILD_TIME=""
RUN if [ -n "$BUILD_VERSION" ]; then \
        node -e 'const fs = require("node:fs"); fs.writeFileSync("packrat-server/dist/build-info.json", JSON.stringify({ version: process.env.BUILD_VERSION, commit: process.env.BUILD_COMMIT || null, builtAt: process.env.BUILD_TIME || null }, null, 2) + "\n");'; \
    fi

# the runtime stage holds the compiled server, its production dependencies, and the files it serves
FROM node:24-bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini libnss-wrapper \
    && rm -rf /var/lib/apt/lists/* \
    && nss_so="$(echo /usr/lib/*-linux-gnu/libnss_wrapper.so)" \
    && test -f "$nss_so" \
    && ln -sf "$nss_so" /usr/local/lib/libnss_wrapper.so \
    && groupadd --gid 10002 packrat \
    && useradd --uid 10002 --gid 10002 --create-home --shell /usr/sbin/nologin packrat \
    && mkdir -p /data \
    && chown packrat:packrat /data
RUN npm install --global pnpm@12.14.0
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packrat-server/package.json packrat-server/
COPY packrat-cli/package.json packrat-cli/
COPY packrat-skills/package.json packrat-skills/
COPY packrat-skills/skills packrat-skills/skills
COPY --from=build /workspace/packrat-skills/dist packrat-skills/dist
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    NPM_CONFIG_USERCONFIG=/root/.npmrc pnpm install --prod --frozen-lockfile --filter @quantgebra/packrat-server... \
    && npm uninstall --global pnpm
COPY --from=build /workspace/packrat-server/dist packrat-server/dist
COPY packrat-server/ui packrat-server/ui
COPY packrat-server/docs packrat-server/docs
COPY docker/entrypoint.sh /workspace/entrypoint.sh
RUN chmod 0755 /workspace/entrypoint.sh && chmod -R a+rX /workspace

ENV NODE_ENV=production \
    HOME=/tmp \
    HOST=0.0.0.0 \
    PACKRAT_DATA_ROOT=/data \
    PORT=3000
VOLUME /data
EXPOSE 3000
USER packrat:packrat
WORKDIR /workspace/packrat-server

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((response) => { if (!response.ok) { process.exit(1); } }).catch(() => process.exit(1));"]

ENTRYPOINT ["tini", "--", "/workspace/entrypoint.sh"]
CMD ["node", "dist/main.js"]
