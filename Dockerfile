FROM node:24-bookworm-slim AS build
WORKDIR /opt/snatch
RUN npm install -g pnpm@10.32.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/ingest/package.json packages/ingest/package.json
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm build
RUN pnpm --filter @snatch/api --prod deploy --legacy /prod/api

FROM node:24-bookworm-slim AS browser
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/chromium
WORKDIR /opt/render
COPY deploy/browser.mjs ./
RUN npm install --omit=dev playwright-core@1.66.0 \
 && npx --no-install playwright-core install --with-deps chromium --only-shell \
 && rm -rf /var/lib/apt/lists/*
USER node
CMD ["node", "browser.mjs"]

FROM node:24-bookworm-slim AS app
ENV NODE_ENV=production STORAGE_DIR=/data
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils util-linux \
 && rm -rf /var/lib/apt/lists/* && install -d -o node -g node /data
WORKDIR /opt/snatch/apps/api
COPY --from=build /prod/api/node_modules ./node_modules
COPY --from=build /opt/snatch/apps/api/package.json ./
COPY --from=build /opt/snatch/apps/api/dist ./dist
COPY --from=build /opt/snatch/apps/api/migrations ./migrations
COPY --from=build /opt/snatch/apps/web/dist /opt/snatch/apps/web/dist
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
