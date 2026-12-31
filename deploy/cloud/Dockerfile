FROM node:22.22.0-bookworm-slim

WORKDIR /opt/agentroam
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global bun@1.3.10
COPY package.json bun.lock tsconfig.json ./
COPY packages ./packages
RUN --mount=type=cache,id=agentroam-workspace-bun,target=/root/.bun/install/cache \
    ln -s /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js /usr/local/bin/node-gyp \
    && npm_config_nodedir=/usr/local bun install --frozen-lockfile
COPY scripts/dev-mobile-pairing.mjs scripts/prepare-source-remote-helper.mjs ./scripts/
RUN bun run build:workspaces \
    && bun run --cwd packages/webapp build \
    && (cd packages/server \
        && export AGENT_DATA_DIR=/tmp/agentroam-build \
        && node --input-type=module -e 'import {getDatabase} from "@agent/core"; getDatabase(process.env.AGENT_DATA_DIR).close()' \
        && bun run build) \
    && rm -rf /tmp/agentroam-build
# Workspaces can run as a host UID other than the image's node user.
RUN find ./packages -type d ! -perm -005 -exec chmod o+rx {} + \
    && find ./packages -type f ! -perm -004 -exec chmod o+r {} + \
    && install -d -m 0750 -o node -g node /data /workspace

ENV NODE_ENV=production \
    NEXT_DIST_DIR=.next \
    HOST=0.0.0.0 \
    PORT=3000 \
    HOME=/data \
    AGENTROAM_CLOUD_MODE=1 \
    AGENT_DATA_DIR=/data \
    AGENTROAM_DISCOVERY_DIR=/tmp/agentroam-services \
    AGENT_NATIVE_RUNTIME_DIR=/tmp/agentroam-runtime \
    AGENT_TRUST_TUNNEL_PROXY=1 \
    AGENT_FILE_ROOTS=/workspace \
    AGENT_WEB_ROOTS=/workspace \
    AGENT_WORKING_DIRECTORY=/workspace
WORKDIR /opt/agentroam/packages/server
USER 1000:1000
CMD ["node", "ws-server.mjs"]
