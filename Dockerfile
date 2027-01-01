FROM node:24-bookworm-slim AS pnpm-base
WORKDIR /opt/snatch
RUN npm install -g pnpm@10.32.1
COPY pnpm-lock.yaml pnpm-workspace.yaml ./

FROM pnpm-base AS node-dependencies
COPY package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/ingest/package.json packages/ingest/package.json
RUN pnpm install --frozen-lockfile

FROM node-dependencies AS build
COPY apps apps
COPY packages packages
RUN pnpm build
RUN pnpm --filter @snatch/api --prod deploy --legacy /prod/api

FROM pnpm-base AS offline-importer
COPY packages/offline-importer/package.json packages/offline-importer/package.json
RUN pnpm --filter @snatch/offline-importer install --frozen-lockfile
COPY packages/offline-importer/tsconfig.json packages/offline-importer/tsconfig.json
COPY packages/offline-importer/src packages/offline-importer/src
COPY packages/sqlite-migrations/migrations packages/sqlite-migrations/migrations
CMD ["pnpm", "--filter", "@snatch/offline-importer", "run", "import"]

FROM pnpm-base AS reader-build
COPY apps/web/package.json apps/web/package.json
RUN pnpm --filter @snatch/web install --frozen-lockfile
COPY apps/web apps/web
RUN pnpm --filter @snatch/web build

FROM rust:1.101.0-bookworm AS rust-build
RUN apt-get update && apt-get install -y --no-install-recommends cmake libssl-dev pkg-config \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/snatch
COPY apps/api-rust apps/api-rust
COPY packages/article-extractor packages/article-extractor
COPY packages/sqlite-migrations packages/sqlite-migrations
RUN cargo build --locked --release --manifest-path apps/api-rust/Cargo.toml --bin snatch-api

FROM debian:bookworm-slim AS rust-app
ENV SNATCH_WEB_ROOT=/opt/snatch/apps/web/dist \
    SNATCH_RUST_API_HOST=0.0.0.0 \
    SNATCH_RUST_API_PORT=3000 \
    SNATCH_RUST_API_STORAGE_DIR=/data \
    SNATCH_RUST_API_DATABASE_PATH=/data/snatch.db \
    SNATCH_RUST_API_DATABASE_WRITE=true
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 poppler-utils util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 snatch && useradd --uid 1000 --gid snatch --no-create-home snatch \
 && install -d -o snatch -g snatch /data
COPY --from=rust-build /opt/snatch/apps/api-rust/target/release/snatch-api /usr/local/bin/snatch-api
COPY --from=reader-build /opt/snatch/apps/web/dist /opt/snatch/apps/web/dist
COPY --chmod=755 deploy/rust-start.sh /usr/local/bin/snatch-rust-start
USER snatch
EXPOSE 3000
CMD ["/usr/local/bin/snatch-rust-start"]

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
COPY --from=build /opt/snatch/packages/sqlite-migrations/migrations /opt/snatch/packages/sqlite-migrations/migrations
COPY --from=build /opt/snatch/apps/web/dist /opt/snatch/apps/web/dist
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]

FROM rust-app AS rust-app-chromium
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
ENV SNATCH_RUST_API_INGESTION_WORKER=true \
    SNATCH_RUST_API_CHROMIUM=/usr/lib/chromium/chromium
USER snatch
