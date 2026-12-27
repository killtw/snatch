# Working on Snatch

Never read or print .env files, credentials, tokens, or production data. Never connect to production databases.

## Fresh worktree

Run `devbox install` and enter `devbox shell`. Then run `pnpm install --frozen-lockfile`.
`devbox.json` provides Node 24, pnpm, and poppler-utils (pdftotext).
Never hardcode `/nix/store/...` paths. Docker is separate and required for Compose.

Before running tsc or tsx in `@snatch/api`, run `pnpm --filter @snatch/ingest build`.
Ingest exports JavaScript and declarations from dist. Without them, API typecheck fails with TS2307.
Root `pnpm typecheck` and `pnpm test` already build ingest first.

## SQLite

Use Node 24 built-in `node:sqlite`. Isolate tests with `:memory:` or a temporary file.
The API and create-user use `DATABASE_PATH` or `STORAGE_DIR/snatch.db`. Use the transaction helper
for read-modify-write operations. Keep network calls outside transactions. Only the offline
importer uses the development dependency `pg`. Run it against synthetic fixtures in tests.

## Code and tests

Before editing `apps/web`, read `DESIGN.md` and `.agents/skills/snatch-design-system/SKILL.md`.
Use the shared design tokens and inspect desktop and mobile Chromium screenshots after UI changes.

- `packages/ingest` fetches pages and extracts articles. Tests live in `packages/ingest/test`.
- `apps/api` serves HTTP requests and runs background jobs. See `apps/api/test` and `apps/api/migrations`.
- `apps/web` contains the reader UI. Run `pnpm --filter @snatch/web test:browser` for
  `apps/web/test/phase-two.mjs` and `apps/web/test/phase-three.mjs`.
- `scripts/smoke.mjs` checks article ingestion, metadata filtering, and feeds through HTTP inside the disposable app container.
- `deploy/browser.mjs` launches the Playwright Chromium server for browser rendering.
- `examples/cloudflare-email-worker` forwards newsletters to the email webhook. See `index.test.js` there.

## Before committing

- Reuse the browser suites and smoke script above. Do not create an ad hoc `ui-smoke.mjs`.
- Wait for process exit or use longer yields. Avoid shell busy-wait loops and repeated short `write_stdin` polls.
- Run `pnpm lint` (`oxlint --deny-warnings apps packages deploy scripts`).
- Stage only the intended files and run `git diff --cached --check`.
