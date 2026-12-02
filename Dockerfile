ARG NODE_IMAGE=node:22-bookworm-slim
ARG RUST_IMAGE=rust:1.90-slim-bookworm

FROM ${NODE_IMAGE} AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS dependencies
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY} NPM_CONFIG_REPLACE_REGISTRY_HOST=always \
    NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
COPY package.json package-lock.json ./
COPY packages/agent/package.json ./packages/agent/package.json
COPY packages/console/package.json ./packages/console/package.json
COPY packages/control/package.json ./packages/control/package.json
COPY packages/world/package.json ./packages/world/package.json
COPY packages/scene-core/package.json ./packages/scene-core/package.json
COPY packages/scene-service/package.json ./packages/scene-service/package.json
RUN --mount=type=cache,id=3dbox-npm-downloads,target=/root/.npm,sharing=locked npm ci

FROM dependencies AS web-build
COPY packages/console ./packages/console
COPY packages/control ./packages/control
COPY packages/world ./packages/world
COPY packages/scene-core ./packages/scene-core
COPY examples ./examples
RUN npm run build

FROM dependencies AS production-dependencies
RUN --mount=type=cache,id=3dbox-npm-downloads,target=/root/.npm,sharing=locked npm prune --omit=dev

FROM base AS python-build
ARG TARGETARCH
ARG PIP_INDEX_URL=https://pypi.org/simple
ENV PIP_INDEX_URL=${PIP_INDEX_URL} PIP_DISABLE_PIP_VERSION_CHECK=1
COPY sdk/python ./sdk/python
RUN --mount=type=cache,id=3dbox-python-downloads-${TARGETARCH},target=/root/.cache/pip,sharing=locked \
    python3 -m venv /opt/box-agent \
    && /opt/box-agent/bin/pip install --retries 5 --timeout 180 './sdk/python[grpc-stream]'

FROM ${RUST_IMAGE} AS control-build
WORKDIR /build
ARG TARGETARCH
COPY packages/control-server/Cargo.toml packages/control-server/Cargo.lock ./control-server/
COPY packages/control-server/src ./control-server/src
COPY packages/control/schemas ./control/schemas
COPY packages/world/scenes/industrial-park-v2.json packages/world/scenes/industrial-park-contention-v1.json ./world/scenes/
COPY packages/world/experiments ./world/experiments
COPY scripts/collect-native-licenses.sh ./collect-native-licenses.sh
RUN --mount=type=cache,id=3dbox-control-cargo-registry,target=/var/cache/box-cargo,sharing=locked \
    --mount=type=cache,id=3dbox-control-cargo-target-${TARGETARCH},target=/build/control-server/target,sharing=locked \
    CARGO_HOME=/var/cache/box-cargo cargo build --release --locked --jobs 1 --manifest-path control-server/Cargo.toml \
    && cp control-server/target/release/threebox-control-server control-server/target/release/threebox-mcp-stdio /build/ \
    && CARGO_HOME=/var/cache/box-cargo sh ./collect-native-licenses.sh /build/control-licenses /build/control-server/Cargo.lock

FROM ${RUST_IMAGE} AS native-build
WORKDIR /build
ARG TARGETARCH
COPY packages/world/native/physics ./physics
COPY scripts/collect-native-licenses.sh ./collect-native-licenses.sh
RUN --mount=type=cache,id=3dbox-cargo-registry,target=/var/cache/box-cargo,sharing=locked \
    --mount=type=cache,id=3dbox-cargo-target-${TARGETARCH},target=/build/physics/target,sharing=locked \
    CARGO_HOME=/var/cache/box-cargo cargo build --release --locked --jobs 1 --manifest-path physics/Cargo.toml \
    && cp physics/target/release/libbox_physics.so /build/box_physics.node \
    && CARGO_HOME=/var/cache/box-cargo sh ./collect-native-licenses.sh /build/native-licenses /build/physics/Cargo.lock

FROM base AS runtime
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=python-build /opt/box-agent /opt/box-agent
COPY --from=control-build /build/threebox-control-server /build/threebox-mcp-stdio /usr/local/bin/
COPY --from=control-build /build/control-licenses /usr/share/doc/threebox-control-server/crates
COPY package.json package-lock.json deployment-info.json ./
COPY packages/agent ./packages/agent
COPY packages/control ./packages/control
COPY packages/world ./packages/world
COPY packages/scene-core ./packages/scene-core
COPY packages/scene-service ./packages/scene-service
COPY packages/console/server ./packages/console/server
COPY --from=web-build /app/packages/console/dist ./packages/console/dist
COPY packages/control-server/gateways ./packages/control-server/gateways
COPY src ./src
COPY server ./server
COPY scripts ./scripts
COPY examples ./examples
COPY third_party ./third_party
RUN ln -s packages/control/proto proto \
    && mkdir -p /var/lib/3dbox/world \
    && chown -R node:node /var/lib/3dbox \
    && chmod 700 /var/lib/3dbox /var/lib/3dbox/world \
    && ln -s /var/lib/3dbox/world /app/.3dbox
ENV PATH="/opt/box-agent/bin:${PATH}" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    CONSOLE_BIND=0.0.0.0 CONSOLE_PORT=8787 BOX_WORLD_WORKERS=2
USER node
EXPOSE 8787
VOLUME ["/var/lib/3dbox"]
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 \
    CMD ["node", "scripts/standalone.js", "--healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/standalone.js"]

FROM runtime AS standalone-rust
COPY --from=native-build /build/box_physics.node ./packages/world/native/physics/target/release/box_physics.node
COPY --from=native-build /build/native-licenses ./third_party/native
ENV BOX_PHYSICS_BACKEND=rust BOX_TASK_BACKEND=rust BOX_COMM_BACKEND=rust BOX_NAV_BACKEND=rust

# The default build matches Compose's JavaScript rules and WASM physics.
FROM runtime AS standalone
