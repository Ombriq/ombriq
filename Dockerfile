# One container: API under /api + the built web app at /, plus the agent packages under /downloads.
# Node 26 runs the TypeScript sources directly (type stripping) and ships node:sqlite.

FROM node:26-slim AS build
WORKDIR /app

COPY backend/package.json backend/package-lock.json backend/
RUN cd backend && npm ci
COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci

COPY backend backend
COPY web web
COPY packages/ombriq-mcp packages/ombriq-mcp
COPY packages/plugin-ombriq packages/plugin-ombriq
RUN cd web && npm run build \
 && cd ../backend && npm run build:sdk && npm run build:mcp \
 # the MCP server and the elizaOS plugin as npm tarballs, served at /downloads (npx -y <site>/downloads/...)
 && mkdir -p ../web/dist/downloads \
 && cd ../packages/ombriq-mcp && npm pack --ignore-scripts --pack-destination ../../web/dist/downloads \
 # the 0.5.0 address is in people's MCP settings and scripts: it keeps working, with the current package
 && cp ../../web/dist/downloads/ombriq-mcp-$(node -p "require('./package.json').version").tgz ../../web/dist/downloads/ombriq-mcp-0.5.0.tgz \
 && cd ../plugin-ombriq && ln -s ../../backend/node_modules node_modules && node build.mjs \
 && npm pack --ignore-scripts --pack-destination ../../web/dist/downloads \
 && cd ../../backend && npm prune --omit=dev

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/backend /app/backend
COPY --from=build /app/web/dist /app/web/dist

# SQLite and its backups live on a persistent volume mounted at /data (see DEPLOY.md).
ENV DB_PATH=/data/blockroom.db \
    WEB_DIST=/app/web/dist \
    PORT=8787
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

WORKDIR /app/backend
# Runs as root so it can write the volume whatever owner the host gave it.
CMD ["node", "src/server.ts"]
