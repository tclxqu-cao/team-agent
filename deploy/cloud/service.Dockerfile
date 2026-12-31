FROM node:22.22.0-bookworm-slim AS build
WORKDIR /opt/agentroam
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global bun@1.3.10
COPY package.json bun.lock tsconfig.json ./
COPY packages ./packages
COPY deploy/cloud ./deploy/cloud
RUN --mount=type=cache,id=agentroam-workspace-bun,target=/root/.bun/install/cache \
    ln -s /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js /usr/local/bin/node-gyp \
    && npm_config_nodedir=/usr/local bun install --frozen-lockfile
RUN npm --prefix deploy/cloud run build \
    && cd deploy/cloud/dist \
    && npm_config_nodedir=/usr/local npm ci --omit=dev --no-audit --no-fund

FROM node:22.22.0-bookworm-slim
WORKDIR /opt/agentroam-cloud
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates docker.io \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /opt/agentroam/deploy/cloud/dist ./
ENV NODE_ENV=production
USER node
ENTRYPOINT ["node", "service.mjs"]
