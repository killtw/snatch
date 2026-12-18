# snatch — Specification (v2)

Self-hosted Readwise Reader alternative: web articles, RSS, email newsletters, PDF and EPUB in one reader, with BYOK AI, an MCP server for agents, and outbound webhooks. Multi-tenant architecture, single-user by default, deployed with Docker Compose.

This document is authoritative. Decisions below are locked; change them only by editing this file in a reviewed PR.

## 1. Tech stack and deployment

- TypeScript full-stack monorepo (pnpm workspaces).
  - Frontend: React + Vite.
  - Backend: Hono on Node.js.
  - MCP: `@modelcontextprotocol/sdk`.
- Database: PostgreSQL.
  - Full-text search (`tsvector`) plus `pg_trgm` for CJK / Traditional Chinese substring and fuzzy search.
  - `pgvector` optional, used only when a tenant configures an embedding model (Phase 3).
  - Background jobs run on a DB-backed queue (`pg-boss` or a transactional job table). No Redis.
- File storage: a storage adapter interface. V1 implementation is the local filesystem on a Docker volume; the interface must allow an S3/R2 adapter later.
- Docker Compose runs exactly three services:
  - `app` — API, web UI, MCP, workers.
  - `postgres` — with `pg_trgm` (and `pgvector` available).
  - `browser` — headless Chromium sidecar on the internal network only (e.g. `browserless/chromium` or a Playwright browser server). Not exposed to the host.

## 2. Multi-tenancy and auth

- Every domain table carries `tenant_id`; every query is tenant-scoped. Initially 1 user = 1 tenant; the schema must allow multi-member workspaces later.
- `SINGLE_USER_MODE=true` (default): on boot, seed one admin account from `ADMIN_EMAIL` / `ADMIN_PASSWORD`; signup routes disabled.
- Default auth: email + password, HttpOnly session cookie.
- `AUTO_LOGIN_SINGLE_USER=true` (default `false`): skip login in single-user mode, for trusted private / Tailscale networks.
- Multi-tenant mode (`SINGLE_USER_MODE=false`): `ALLOW_SIGNUP=true|false` controls self-signup vs admin-created accounts.
- Personal Access Tokens (PATs): per-tenant bearer tokens, scope `read_write` or `read_only`, used for the REST API and MCP. Store only a hash.

## 3. Reading model and UI (Readwise Reader core)

- Two tracks:
  - **Library** with locations `inbox`, `later`, `archive`. Manually saved URLs and uploaded / imported PDF and EPUB land in `inbox`.
  - **Feed**: RSS and email newsletter items land in `feed` with read / unread state, and can be moved to Library `inbox` or `later` in one action. Each source has a setting to auto-route new items straight into Library `inbox`.
- The Inbox view lists unread items from both `inbox` and `feed`. Opening an RSS article marks it read and keeps it in the reader. Other item types are marked read manually.
- Feed and RSS source views offer **Mark all read**. Feed covers all items in `feed`. A source view covers that source's items in Feed, Inbox, and Later.
- Lists can sort by publication time (falling back to save time), newest or oldest first, or by title. The web app remembers the selection.
- Tags on items; full-text search across items.
- Desktop: three panes — left nav (locations, tags, feeds), middle item list, right reader with a collapsible AI panel. Keyboard shortcuts at minimum: `j`/`k` next / previous, `e` archive, `l` later, `/` search.
- Mobile: responsive single-pane layout plus PWA manifest (works when added to the iPhone Safari home screen).
- Reader controls: font size, line width, and Kami / Light / Dark / Sepia themes; reading progress persisted per item. Kami is the default workspace theme and uses system serif fonts.

### Out of scope (do not build)

Highlights, notes, spaced repetition, MOBI / AZW3, YouTube transcripts, X thread scraping, TTS, browser extension.

## 4. Content ingestion

### Web URL

- Default path: plain HTTP fetch → Mozilla Readability → sanitized HTML plus Markdown (both stored).
- Fallback to the `browser` sidecar when the fetch fails or the extracted body is shorter than 200 characters (suspected SPA / anti-bot). Concurrency-limited, 20 s timeout.
- Manual "Re-fetch with browser" action on any item.
- If both fail: keep metadata (title, URL) and let the user paste the content manually.
- SSRF protection on every outbound fetch (including the browser path): block private, loopback, link-local, CGNAT / Tailscale (`100.64.0.0/10`) and equivalent IPv6 ranges, checked after DNS resolution and on every redirect. `ALLOW_PRIVATE_FETCH=true` (default `false`) disables the block.
- External images stay as original URLs rendered with `referrerpolicy="no-referrer"`; they are not downloaded. The volume holds only PDF / EPUB originals and covers.

### RSS

- Subscribe / unsubscribe, OPML import and export.
- When subscribing without a custom title, resolve RSS or Atom alternate links from a website and use the feed title, site title, or hostname. Each fetch uses the application SSRF policy.
- Poll every 30 minutes with `ETag` / `Last-Modified` conditional requests and exponential backoff on errors.

### Email newsletters

- Inbound webhooks:
  - `POST /api/webhooks/email/cloudflare` — verified by `X-Webhook-Secret` header. Ship a deployable Cloudflare Email Worker template in `examples/cloudflare-email-worker/`.
  - `POST /api/webhooks/email/mailgun` — verified with the Mailgun HMAC signing key.
- Each tenant gets a regenerable inbound address `snatch-<random>@<INBOUND_EMAIL_DOMAIN>`; regenerating invalidates the old one.
- Store sanitized HTML that preserves layout, images and links (confirm-subscription buttons must work).

### Ebooks — PDF and EPUB only

- PDF rendered with PDF.js; EPUB rendered with epub.js or foliate-js.
- Drag-and-drop upload and import by URL. Keep the original file for download.
- Extract cover, title, author and metadata.
- Persist reading progress (page for PDF, CFI for EPUB).
- Background plain-text extraction into Postgres for search and AI.
- Max upload size 100 MB by default (`MAX_UPLOAD_MB`).

## 5. Search and BYOK AI

- Search: Postgres FTS + `pg_trgm` by default. Hybrid semantic search with `pgvector` turns on only when the tenant sets an embedding model.
- BYOK: per-tenant OpenAI-compatible provider config — `base_url`, chat model, optional embedding model, API key encrypted at rest with AES-256-GCM using `APP_ENCRYPTION_KEY`. Works with OpenAI, OpenRouter, Magpie / LiteLLM, self-hosted models, or compatible agent endpoints.
- Features: article summary, single-article Q&A, auto-tag suggestions.
- Triggering: manual by default. Optional per-tenant toggle to auto-summarize / auto-tag items entering Library `inbox`. Never auto-run on Feed items.

## 6. Agent integration

### MCP server

- Streamable HTTP at `/mcp`, authenticated with a per-tenant PAT (`read_write` or `read_only`).
- Read tools: `search_items`, `list_items`, `get_item`, `list_tags`, `list_feeds`.
  - `get_item` returns metadata plus clean Markdown and supports chunked / page-range / chapter reading for long articles, PDFs and EPUBs.
- Write tools (require `read_write`): `save_url`, `update_item` (location, read state, add / remove tags), `delete_item`, `subscribe_feed`, `unsubscribe_feed`.

### Outbound webhooks

- Per-tenant targets: URL, system-generated HMAC-SHA256 signing secret, enabled toggle.
- Events: `item.created`, `item.updated`, `item.archived`; filterable by location, source type and tag.
- Lightweight payload: `id`, `title`, `url`, `source_type`, `location`, `tags`, `excerpt`. Agents fetch full text through MCP `get_item`.
- Delivered asynchronously through the job queue, up to 3 retries with exponential backoff, with a delivery log.
- SSRF protection on targets; `ALLOW_PRIVATE_WEBHOOKS=true` (default `false`) allows internal targets.

## 7. Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | — | Postgres connection |
| `APP_ENCRYPTION_KEY` | — | AES-256-GCM key for BYOK secrets |
| `SINGLE_USER_MODE` | `true` | Single-user vs multi-tenant |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | — | Seeded admin in single-user mode |
| `AUTO_LOGIN_SINGLE_USER` | `false` | Skip login on trusted networks |
| `ALLOW_SIGNUP` | `false` | Self-signup in multi-tenant mode |
| `BROWSER_URL` | internal | Chromium sidecar endpoint |
| `ALLOW_PRIVATE_FETCH` | `false` | Disable SSRF block for content fetches |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Allow internal webhook targets |
| `INBOUND_EMAIL_DOMAIN` | — | Domain for tenant inbound addresses |
| `CLOUDFLARE_EMAIL_WEBHOOK_SECRET` | — | Cloudflare Email Worker shared secret |
| `MAILGUN_SIGNING_KEY` | — | Mailgun webhook verification |
| `MAX_UPLOAD_MB` | `100` | Upload size limit |
| `STORAGE_DIR` | `/data` | Local storage adapter root |

## 8. Phased delivery

Each phase ships as its own PR against `main` with passing typecheck, lint, tests and build. PRs are reviewed before merge.

### Phase 1 — skeleton and core reading loop

- Monorepo scaffold; Docker Compose with `app` + `postgres` + `browser`.
- Postgres schema and migrations: all core tables with `tenant_id`, `pg_trgm` enabled, job queue.
- Auth: single-user mode, multi-tenant mode, sessions, PATs.
- Web URL ingestion: HTTP + Readability, Chromium sidecar fallback, manual browser re-fetch, SSRF protection.
- Library (`inbox`/`later`/`archive`) and Feed triage; tags.
- FTS + `pg_trgm` search.
- Desktop three-pane and mobile PWA reader UI: typography controls, Light / Dark / Sepia, keyboard shortcuts, reading progress.
- Automated tests plus build / typecheck verification.

### Phase 2 — more sources and ebooks

- RSS, OPML import / export, 30-minute polling.
- Cloudflare and Mailgun email webhooks plus the Worker template; per-tenant inbound addresses.
- PDF and EPUB upload, URL import, reader, progress, text extraction and indexing.

### Phase 3 — AI, agents, end-to-end

- BYOK AI: encrypted provider config, summary, single-article Q&A, auto-tag, optional `pgvector`.
- Streamable HTTP `/mcp` with the 10 tools and chunked reading.
- Outbound webhooks.
- End-to-end Docker Compose verification.
