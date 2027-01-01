# Working on Snatch

Never read or print .env files, credentials, tokens, or production data. Never connect to production databases.

## Fresh worktree

Run `devbox install` and enter `devbox shell`. Then run `pnpm install --frozen-lockfile`.
`devbox.json` provides Node 24, pnpm, and poppler-utils (pdftotext).
Never hardcode `/nix/store/...` paths. Docker is separate and required for Compose.

Run `pnpm build:rust-api` before standalone API contracts. From the repository root run
`SNATCH_RUST_API_BINARY="$PWD/apps/api-rust/target/release/snatch-api" node --test scripts/test/*.test.mjs`.
In the pinned legacy CI checkout, build `@snatch/ingest` before running API tsc or tsx.

## SQLite

Use Rust SQLite in the API and Node 24 built-in `node:sqlite` in test tools and the importer.
Isolate tests with `:memory:` or a temporary file. The API and create-user use
`SNATCH_RUST_API_DATABASE_PATH`. Use the transaction helper
for read-modify-write operations. Keep network calls outside transactions. Only the offline
importer uses the development dependency `pg`. Run it against synthetic fixtures in tests.

## Code and tests

Before editing `apps/web`, read `DESIGN.md` and `.agents/skills/snatch-design-system/SKILL.md`.
Use the shared design tokens and inspect desktop and mobile Chromium screenshots after UI changes.

- `packages/article-extractor` provides article extraction, feed parsing and transport.
- `apps/api-rust` serves HTTP requests and runs background jobs, including isolated Chromium.
- Rust and the offline importer share the SQL in `packages/sqlite-migrations/migrations`.
- `apps/web` contains the reader UI and Chromium tests in `apps/web/test`.
- `scripts/smoke.mjs` checks article ingestion, metadata filtering, and feeds through HTTP inside the disposable app container.
- `examples/cloudflare-email-worker` forwards newsletters to the email webhook. See `index.test.js` there.

## Before committing

- Reuse the browser suites and smoke script above. Do not create an ad hoc `ui-smoke.mjs`.
- Wait for process exit or use longer yields. Avoid shell busy-wait loops and repeated short `write_stdin` polls.
- Run `pnpm lint` (`oxlint --deny-warnings apps packages deploy scripts`).
- Stage only the intended files and run `git diff --cached --check`.
