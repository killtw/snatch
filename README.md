# snatch

Save a URL to your inbox, read the article, and move it to Later or Archive. Search the stored text in English or Traditional Chinese. See [SPEC.md](SPEC.md) for the full roadmap.

## Start the reader

1. Copy the blank settings in `.env.example` to `.env`.
2. Set `POSTGRES_PASSWORD` to a random URL-safe string. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the first account.
3. Run `docker compose up -d --build`. The first start creates the database schema and seeds the admin.
4. Open <http://localhost:3000> and sign in. Save a URL to start reading.

Compose binds the app to loopback. Put an HTTPS reverse proxy in front of it for remote access. The database and browser have separate internal networks. PostgreSQL stores articles, progress, sessions, tokens, and queued jobs in the `postgres-data` volume.

## Configure access

Single-user mode disables signup. Set `AUTO_LOGIN_SINGLE_USER=true` only when everyone with network access should have the admin's access. For separate libraries, set `SINGLE_USER_MODE=false`. Set `ALLOW_SIGNUP=true` to accept new accounts.

Keep `ALLOW_PRIVATE_FETCH=false` unless your users are trusted to fetch services on the app's network. The reader checks each resolved destination. If plain HTTP extraction fails or returns fewer than 200 characters, the worker retries with Chromium. If extraction still fails, open the saved item and paste the text.

## Read feeds and newsletters

Open Sources to subscribe to an RSS or Atom URL, import an OPML file, or export your subscriptions. New subscriptions poll immediately, then every 30 minutes. Failed polls back off. Articles arrive in Feed unless you enable inbox routing for that source. Unsubscribing preserves articles already saved.

Set `INBOUND_EMAIL_DOMAIN` to the domain that receives your newsletters. Copy the generated address from Sources into the newsletter signup form. Regenerating the address invalidates the previous one. Each sender appears as a source with its own inbox routing setting.

Configure one email provider:

- For Cloudflare Email Routing, deploy the [Email Worker](examples/cloudflare-email-worker/) and set its shared secret to the same value as `CLOUDFLARE_EMAIL_WEBHOOK_SECRET` in the app.
- For Mailgun, forward parsed inbound messages to `https://YOUR-HOST/api/webhooks/email/mailgun` and set `MAILGUN_SIGNING_KEY` to the account's HTTP webhook signing key.

## Read books

Upload or drop a PDF or EPUB, or import its HTTP(S) URL. Open the book from Inbox. The worker extracts searchable text, title, author and available cover. The reader restores the PDF page or EPUB CFI when you reopen it.

`MAX_UPLOAD_MB` defaults to 100 and applies to URL imports and uploads. Configure the same request size at your reverse proxy. Compose stores originals and covers in the `book-data` volume. Include it alongside PostgreSQL in backups. Outside Compose, set `STORAGE_DIR` to a directory writable by the API account and install Poppler's command-line tools.

## Develop and verify

Use Node.js 24 and pnpm 10.32.1. Run `pnpm install --frozen-lockfile`, then `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database with permission to create schemas and the `pg_trgm` extension to run the database tests.

The CI workflow also builds the three Compose services and saves a JavaScript-rendered article through the HTTP API. It runs `scripts/smoke.mjs` inside the disposable app container so the worker can reach its loopback fixture. The smoke test uses multi-tenant signup and private fetching.

For an HTTPS reverse proxy, preserve the public Host header and overwrite X-Forwarded-Proto with the scheme used by the client. The API uses it for secure cookies and origin checks.

With signup disabled in multi-tenant mode, run `docker compose exec -T app node dist/create-user.js reader@example.org` with the new password on standard input. Signed-in users can create a PAT with `POST /api/tokens` and a JSON body containing `name` and `scope`. The response includes the token once. Use `GET /api/tokens` to list tokens and `DELETE /api/tokens/:id` to revoke one.
