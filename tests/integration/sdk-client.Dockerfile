# Test fixture only. External SDKs and the replay reader stay out of service images.
ARG TEST_WORLD_IMAGE=3dbox4agent-local:world
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${TEST_WORLD_IMAGE} AS tested
FROM ${NODE_IMAGE} AS sdk
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/agent/package.json ./packages/agent/package.json
COPY packages/console/package.json ./packages/console/package.json
COPY packages/control/package.json ./packages/control/package.json
COPY packages/world/package.json ./packages/world/package.json
COPY packages/scene-core/package.json ./packages/scene-core/package.json
COPY packages/scene-service/package.json ./packages/scene-service/package.json
RUN --mount=type=cache,id=3dbox-npm-downloads,target=/root/.npm,sharing=locked \
    npm ci --no-audit --no-fund --omit=dev --workspace @42tr/3dbox4agent-agent --workspace @42tr/3dbox4agent-world
COPY sdk/python ./sdk/python
COPY packages/control-server/gateways ./packages/control-server/gateways
ENV PATH="/opt/client/bin:${PATH}" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN --mount=type=cache,id=3dbox-test-python,target=/root/.cache/pip,sharing=locked \
    python3 -m venv /opt/client && pip install './sdk/python[grpc-stream]'
# The legacy SDK records the source signatures of its client-side helpers.
COPY src ./src
COPY scripts/parse-scene-stdin.js scripts/validate-scheduled-plan-stdin.js ./scripts/
COPY packages/world/scripts ./packages/world/scripts
COPY server/world-server.js ./server/
COPY examples/scenes ./examples/scenes
RUN ln -s packages/control/proto proto
COPY packages/agent/python ./packages/agent/python
COPY packages/control ./packages/control
COPY packages/world/src ./packages/world/src
COPY packages/world/scenes ./packages/world/scenes
COPY --from=tested /usr/local/bin/threebox-backend /usr/local/bin/
USER 1000:1000

# Optional comparison of the old Node supervisor with the deployed Rust binary.
# Only this development stage includes the old server code and process tools.
FROM sdk AS benchmark
USER root
RUN apt-get update && apt-get install -y --no-install-recommends procps \
    && rm -rf /var/lib/apt/lists/*
COPY server ./server
COPY packages/scene-core ./packages/scene-core
COPY packages/world/server ./packages/world/server
COPY packages/world/experiments ./packages/world/experiments
COPY tests/reference/world ./tests/reference/world
COPY tests/fixtures/reference-supervisor.js ./tests/fixtures/
COPY scripts/benchmark-backend.js ./scripts/
USER 1000:1000
ENV BOX_BACKEND_BIN=/usr/local/bin/threebox-backend
ENTRYPOINT ["node", "scripts/benchmark-backend.js"]

FROM sdk AS sdk-client
