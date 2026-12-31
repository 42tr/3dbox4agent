ARG NODE_IMAGE=node:22-bookworm-slim
ARG RUST_IMAGE=rust:1.90-slim-bookworm
ARG RUNTIME_IMAGE=debian:bookworm-slim

# JavaScript and the UI packer run at build time only.
FROM ${NODE_IMAGE} AS web-build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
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
COPY packages/console ./packages/console
COPY packages/control ./packages/control
COPY packages/world/src ./packages/world/src
COPY packages/world/server/camera-renderer.js ./packages/world/server/camera-renderer.js
COPY packages/world/scenes ./packages/world/scenes
COPY packages/world/experiments ./packages/world/experiments
COPY packages/scene-core ./packages/scene-core
COPY examples ./examples
COPY docs/agent-evaluation/example ./docs/agent-evaluation/example
RUN npm run build

# All production services link the same Rust implementation of World and Control.
FROM ${RUST_IMAGE} AS backend-build
WORKDIR /build
ARG TARGETARCH
ARG CARGO_BUILD_JOBS=2
ENV CARGO_HOME=/var/cache/box-cargo
COPY packages/backend/Cargo.toml packages/backend/Cargo.lock packages/backend/build.rs ./packages/backend/
COPY packages/backend/src ./packages/backend/src
COPY packages/control-server/Cargo.toml ./packages/control-server/
COPY packages/control-server/src ./packages/control-server/src
COPY packages/control/schemas ./packages/control/schemas
COPY packages/control/src/invitation-client.js ./packages/control/src/invitation-client.js
COPY sdk/python/box_agent/invitation.py ./sdk/python/box_agent/invitation.py
COPY packages/control/proto ./packages/control/proto
COPY packages/console/static ./packages/console/static
COPY packages/world/native/physics ./packages/world/native/physics
# Include the corresponding client digests in legacy SDK report metadata.
COPY package-lock.json ./
COPY packages/world/src/world-core.js packages/world/src/recording-context.js packages/world/src/navigation.js packages/world/src/sensors.js packages/world/src/elevation.js packages/world/src/thermal.js packages/world/src/materials.js packages/world/src/relay.js ./packages/world/src/
COPY packages/world/server/physics.js packages/world/server/rust-navigation.js packages/world/server/world-server.js ./packages/world/server/
COPY packages/world/scenes ./packages/world/scenes
COPY packages/world/experiments ./packages/world/experiments
COPY packages/world/src/drone-training/hall.json ./packages/world/src/drone-training/hall.json
COPY scripts/collect-native-licenses.sh ./collect-native-licenses.sh
# A checkout can be older than objects in this shared target cache. Rebuild
# the local crates whenever their COPY layers change, keeping dependencies.
RUN --mount=type=cache,id=3dbox-backend-registry,target=/var/cache/box-cargo,sharing=locked \
    --mount=type=cache,id=3dbox-backend-target-${TARGETARCH},target=/build/packages/backend/target,sharing=locked \
    set -eu; \
    find package-lock.json packages -name target -prune -o -type f -print0 | sort -z | xargs -0 sha256sum > /tmp/inputs; \
    if ! cmp -s /tmp/inputs packages/backend/target/.inputs; then \
        cargo clean --release --manifest-path packages/backend/Cargo.toml -p box-physics -p threebox-control-server -p threebox-backend; \
    fi; \
    cargo build --release --locked --jobs "${CARGO_BUILD_JOBS}" --manifest-path packages/backend/Cargo.toml \
    && cp /tmp/inputs packages/backend/target/.inputs \
    && cp packages/backend/target/release/threebox-backend /build/ \
    && sh ./collect-native-licenses.sh /build/native-licenses /build/packages/backend/Cargo.lock

FROM ${RUNTIME_IMAGE} AS runtime
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/42tr/3dbox4agent" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="3DBox multi-agent simulator and MCP evaluation console"
COPY LICENSE /usr/share/doc/threebox-backend/LICENSE
COPY --from=backend-build /build/threebox-backend /usr/local/bin/threebox-backend
COPY --from=backend-build /build/native-licenses /usr/share/doc/threebox-backend/crates
RUN ln -s threebox-backend /usr/local/bin/threebox-control-server \
    && ln -s threebox-backend /usr/local/bin/threebox-mcp-stdio \
    && install -d -o 1000 -g 1000 -m 0700 /app/.3dbox /var/lib/3dbox \
      /var/lib/3dbox-control /var/lib/3dbox-runner-auth /var/lib/3dbox-console /var/lib/3dbox-scene
USER 1000:1000

FROM runtime AS world
COPY examples/experiments/policy-acceptance-*.json ./examples/experiments/
ENV WORLD_BIND=0.0.0.0 WORLD_PORT=8787 BOX_WORLD_API_ONLY=1 BOX_EVENT_JOURNAL_DIR=/app/.3dbox/event-journals BOX_REPLAY_JOURNAL=1
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 CMD ["threebox-backend", "healthcheck", "world"]
CMD ["threebox-backend", "world"]

# Retain the old target names for existing build and release scripts.
FROM world AS world-rust

FROM runtime AS control
ENV CONTROL_BIND=0.0.0.0:8789 BOX_RUNNER_DATA_DIR=/var/lib/3dbox-control
EXPOSE 8789
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 CMD ["threebox-backend", "healthcheck", "control"]
CMD ["threebox-backend", "control"]

FROM runtime AS scene
ENV SCENE_BIND=0.0.0.0 SCENE_PORT=8791 BOX_SCENE_DATA_DIR=/var/lib/3dbox-scene
EXPOSE 8791
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 CMD ["threebox-backend", "healthcheck", "scene"]
CMD ["threebox-backend", "scene"]

FROM runtime AS runner
ENV BOX_RUNNER_BIND=0.0.0.0 BOX_RUNNER_PORT=8790
EXPOSE 8790
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 CMD ["threebox-backend", "healthcheck", "runner"]
CMD ["threebox-backend", "runner"]

FROM runtime AS console-files
COPY deployment-info.json ./
COPY --from=web-build /app/packages/console/dist ./packages/console/dist
COPY third_party ./third_party
ENV CONSOLE_BIND=0.0.0.0 CONSOLE_PORT=8787
EXPOSE 8787

FROM console-files AS console
ENV BOX_CONSOLE_DATA_DIR=/var/lib/3dbox-console
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 CMD ["threebox-backend", "healthcheck", "console"]
CMD ["threebox-backend", "console"]

FROM console-files AS standalone-rust
COPY examples/experiments/policy-acceptance-*.json ./examples/experiments/
ENV BOX_DATA_DIR=/var/lib/3dbox
ENV BOX_DEPLOYMENT_DRAIN_FILE=/tmp/3dbox-deployment-drain
VOLUME ["/var/lib/3dbox"]
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 CMD ["threebox-backend", "healthcheck"]
CMD ["threebox-backend", "standalone"]

FROM standalone-rust AS standalone
