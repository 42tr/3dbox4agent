ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY} NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
COPY package.json package-lock.json ./
COPY packages/agent/package.json ./packages/agent/package.json
COPY packages/console/package.json ./packages/console/package.json
COPY packages/control/package.json ./packages/control/package.json
COPY packages/world/package.json ./packages/world/package.json
COPY packages/scene-core/package.json ./packages/scene-core/package.json
COPY packages/scene-service/package.json ./packages/scene-service/package.json
RUN --mount=type=cache,id=3dbox-npm-downloads,target=/root/.npm,sharing=locked npm ci --omit=dev --workspace @42tr/3dbox4agent-scene-service
COPY packages/scene-core ./packages/scene-core
COPY packages/scene-service ./packages/scene-service
COPY packages/world/src ./packages/world/src
COPY packages/world/scenes ./packages/world/scenes
RUN mkdir -p /var/lib/3dbox-scene && chown node:node /var/lib/3dbox-scene
ENV SCENE_BIND=0.0.0.0 SCENE_PORT=8791 BOX_SCENE_DATA_DIR=/var/lib/3dbox-scene
USER node
EXPOSE 8791
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8791/health',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "packages/scene-service/src/server.js"]
