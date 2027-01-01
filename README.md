# snatch

Save a URL to your inbox, read the article, and move it to Later or Archive. Filter by title, URL or book author. The web list, API `q` and MCP use case-insensitive literal substrings. Article bodies and tags are outside this filter. Use the tag filter for tags. See [SPEC.md](SPEC.md) for the full roadmap.

## Start the reader

1. Prepare the Docker host and load the [Chromium security profiles](#prepare-the-compose-host).
2. Copy the blank settings in `.env.example` to `.env`. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the first account.
3. Run `docker compose up -d --build`. The first start creates the database schema and seeds the admin in single-user mode.
4. Open <http://localhost:3000> and sign in. Save a URL to start reading.

Compose starts one Rust app with isolated Chromium rendering. It binds to loopback. Put an HTTPS reverse proxy in front of it for remote access. The app stores SQLite at `/data/snatch.db` on the `book-data` volume. Use a local filesystem that supports WAL and a single app instance. Back up the whole volume with the app stopped. For online database backups, use SQLite's backup API to include committed WAL changes.

At the repository root, `docker build -t snatch-rust-chromium:latest .` builds the `rust-app-chromium` image by default. Run it with `compose.yaml` on a [prepared Docker host](#prepare-the-compose-host) to apply the Chromium security options, worker settings, and persistent volume. For the Node fallback, `compose.node.yaml` builds the `app` and `browser` targets explicitly.

For an existing SQLite installation, follow [Upgrade from Node to Rust in Compose](#upgrade-from-node-to-rust-in-compose).

## Move an existing installation from PostgreSQL

Merging to `main` triggers Arcane on `machine`. Karl must approve the cutover after validating the import and before merging. Starting the app with an empty database creates a new installation.

1. Rehearse on an isolated restore at PostgreSQL migration `013_ai_full_content`. Record the current app and browser image digests, Compose configuration and actual volume names. Confirm free space for backups, the SQLite file and its WAL.
2. Schedule maintenance. Pause automatic updates, incoming traffic and email forwarding. Stop every old app instance and worker. Leave PostgreSQL available to the importer. Back up PostgreSQL and the entire `book-data` volume, verify the backups and retain the original encryption key separately.
3. Before maintenance, build the importer on the Docker host from the reviewed revision with `docker build --target build -t snatch-import:reviewed .`. Identify the old Compose project's internal database network and create an empty, private staging directory. Run the importer container on that network using the service hostname `postgres` on port 5432. Supply `SOURCE_DATABASE_URL` through the operator's secret manager with read-only access. Set `OLD_DB_NETWORK` and `STAGING_DIR` to that network name and the absolute staging directory. Run `docker run --rm --network "$OLD_DB_NETWORK" -e SOURCE_DATABASE_URL -e TARGET_DATABASE_PATH=/stage/snatch.db -v "$STAGING_DIR:/stage" snatch-import:reviewed pnpm --filter @snatch/api exec tsx scripts/migrate-pg-to-sqlite.ts`. For a local rehearsal with direct database access, use Node 24, run `pnpm install --frozen-lockfile` and supply both variables to the same pnpm command. The importer uses the development dependency `pg`. The production image contains only the API runtime.
4. Require a successful exit, matching counts for each retained table, and passing integrity and foreign-key checks. The importer excludes search indexes, vectors, embedding settings and embedding jobs. It copies pending deliveries and AI state with triggers suspended to avoid creating duplicate work. On failure keep traffic paused and retry with a fresh target after correcting the cause.
5. Install the closed database as `snatch.db` at the root of the existing `book-data` volume alongside `books/`. Check for conflicting database or WAL files first. Give the image's `node` user read/write access to the file and directory. Preserve the volume mapping and `APP_ENCRYPTION_KEY`. Update the Arcane stack using the two-service configuration from `compose.node.yaml`. Keep the old PostgreSQL volume and backup for rollback.
6. After approval, merge and allow one deployment of the reviewed images. Check the mounted database path, existing login and sessions, tenant counts, saved items, tags, book files, feeds, inbound mail, AI settings, MCP and webhook queue before reopening traffic. Resume forwarding and updates.
7. For rollback, pause traffic and stop the new app. Archive its complete volume. Reconcile any writes and external deliveries since cutover before restarting the pinned old stack with the original PostgreSQL database and matching books. Verify access before reopening traffic.

## Run published images

Use the [published Rust Chromium image](#use-a-published-rust-chromium-image) for the default stack.

For the Node stack, base your configuration on `compose.node.yaml` and replace each service's entire `build` entry with the corresponding `image` entry. Keep the other service settings, networks, and volumes. Both images support `linux/amd64` and `linux/arm64`.

```yaml
services:
  app:
    image: ghcr.io/killtw/snatch:latest
  browser:
    image: ghcr.io/killtw/snatch-browser:latest
```

Run `docker compose -f compose.node.yaml pull` and `docker compose -f compose.node.yaml up -d --no-build --pull never` with your image-based file. Both images use `latest` for the default branch. To pin a release, use the same version tag on both images. For Git tag `v1.2.3`, use image tag `1.2.3`.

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

Upload or drop a PDF or EPUB, or import its HTTP(S) URL. Open the book from Inbox. The worker extracts text for AI, title, author and available cover. The reader restores the PDF page or EPUB CFI when you reopen it.

`MAX_UPLOAD_MB` defaults to 100 and applies to URL imports and uploads. Configure the same request size at your reverse proxy. Compose stores originals and covers in the `book-data` volume. Outside Compose, set `STORAGE_DIR` to a directory writable by the API account and install Poppler's command-line tools.

## Develop and verify

Use Node.js 24 and pnpm 10.32.1. Run `pnpm install --frozen-lockfile`, then `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`. Tests use isolated SQLite databases. Set `STORAGE_DIR` (default `/data`) to a writable directory for local runs. `DATABASE_PATH` defaults to `snatch.db` in that directory. The app uses `node:sqlite` on Node 24 to avoid native addon builds. Statements run synchronously, so keep transactions short and perform network work outside them.

Ubuntu CI runs `scripts/smoke.mjs` against the native release Rust API with the built Reader and a freshly migrated temporary SQLite database. The API uses the Chromium tests' AppArmor profile and starts its Rust workers. Node runs the HTTP client and loopback fixtures. The smoke test checks Reader assets, signup and login, JavaScript-rendered article ingestion, metadata filtering, RSS, BYOK summaries, signed webhooks, and MCP.

CI also builds the Node app and browser images, starts them with `compose.node.yaml`, and runs the same smoke script inside the Node app container so its worker can reach the loopback fixtures. Both runs enable signup, private fetching, and private webhooks for the test fixtures.

The Ubuntu Docker job checks SQLite persistence across restarts of the lightweight Rust image. It also builds the default image without a target and runs the same smoke script with isolated Chromium.

For an HTTPS reverse proxy, preserve the public Host header and overwrite X-Forwarded-Proto with the scheme used by the client. The API uses it for secure cookies and origin checks.

With signup disabled in multi-tenant mode, run `docker compose exec -T app snatch-api create-user reader@example.org` with the new password on standard input. On Node, use `docker compose -f compose.node.yaml exec -T app node dist/create-user.js reader@example.org`. Signed-in users can create a PAT with `POST /api/tokens` and a JSON body containing `name` and `scope`. The response includes the token once. Use `GET /api/tokens` to list tokens and `DELETE /api/tokens/:id` to revoke one.

### Try the Rust HTTP API (Phase 4e)

From the repository root in Devbox, run `pnpm --filter @snatch/web build`, then `pnpm dev:rust-api`. The Rust server listens on loopback at `http://127.0.0.1:3000` and serves Reader files from `apps/web/dist`. Set `SNATCH_RUST_API_PORT` to use another port or `SNATCH_WEB_ROOT` to serve a different build directory. `pnpm build:rust-api` builds the standalone executable at `apps/api-rust/target/release/snatch-api`.

The development entry point serves `GET /api/health`, static files, and Reader navigation. Set `SNATCH_RUST_API_DATABASE_PATH` to an existing, migrated development SQLite file outside the Reader root. This enables `GET /api/auth/me` and the authenticated Reader queries `GET /api/items`, `GET /api/items/:id`, and `GET /api/tags`. Rust opens the file in read-only mode by default. Reader queries use a read-only connection in both database modes.

Set `SNATCH_RUST_API_DATABASE_WRITE=true` with the database path to enable `POST /api/auth/signup`, `POST /api/auth/login`, and `POST /api/auth/logout`. Use a disposable development database. Node and Rust can both sign in to accounts and use or revoke sessions from that file.

The same switch enables `POST /api/items`, `PATCH /api/items/:id`, and `POST /api/items/mark-all-read` for member sessions and read-write API tokens. It also enables `POST` requests to `/api/items/:id/full-content`, `/api/items/:id/refetch`, and `/api/items/:id/paste`. Run the Node background workers to process ingestion jobs queued in SQLite.

Authenticated readers can fetch their tenant's book details with `GET /api/books/:id` in either database mode. With writes enabled, members and read-write API tokens can save progress with `PATCH /api/books/:id/progress`. Send JSON with a `page` for PDF or a `cfi` for EPUB.

Set `SNATCH_RUST_API_STORAGE_DIR` to the existing development directory used as `STORAGE_DIR` by Node. Keep this directory outside the Reader root. This enables authenticated `GET` and `HEAD` requests to `/api/books/:id/file` and `/api/books/:id/cover` in either database mode. Rust accesses the `books/` directory without following symbolic links.

With database writes and book storage enabled, members and read-write API tokens can upload or import a PDF or EPUB. Send the file as the raw body of `POST /api/books/upload` and set `X-Filename` to the URL-encoded filename. To import from a URL, send JSON with a `url` field to `POST /api/books/import`. Both routes use `MAX_UPLOAD_MB` (100 by default) and share two concurrent transfers. URL imports use the fetch destination policy and a 20-second download deadline. Rust uses Poppler's `pdfinfo` for PDF validation. Run the Node worker against the same storage directory and SQLite file to extract books.

Signed-in members can list their tenant's personal access tokens with `GET /api/tokens` in either database mode. With writes enabled, members can create tokens with `POST /api/tokens` and revoke them with `DELETE /api/tokens/:id`. Node and Rust accept tokens created by either server against the same SQLite file. The plaintext token appears only in the creation response.

Authenticated readers can list RSS and email sources with `GET /api/sources` or `GET /api/feeds` in either database mode. Export RSS subscriptions with `GET /api/feeds/opml`. With writes enabled, members and read-write API tokens can subscribe with `POST /api/feeds`, import OPML with `POST /api/feeds/opml`, update source settings with `PATCH /api/sources/:id` or `PATCH /api/feeds/:id`, and unsubscribe with `DELETE /api/feeds/:id`. Send JSON with a `url` and an optional `title` to subscribe. When you supply a title, the API saves the URL without fetching it. Otherwise, the API reads an RSS or Atom feed or discovers one from an HTML page.

The Rust API's article worker is off by default. Set `SNATCH_RUST_API_INGESTION_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated SQLite database. Rust fetches one article at a time, including full-content RSS jobs, outside SQLite transactions. Each static fetch has a 20-second deadline and a 5 MiB body limit, honors `ALLOW_PRIVATE_FETCH`, and checks every redirect destination before connecting.

By default, Rust skips browser-only jobs and hands off articles it cannot extract statically without using a retry attempt. Run the Node background worker with Chromium against the same SQLite file to process those jobs. Node and Rust share 90-second SQLite leases. On shutdown, Rust finishes the current job. Unset `SNATCH_RUST_API_INGESTION_WORKER` and restart the Rust API to return to Node-only extraction.

To test the handoff, build the Rust API and `@snatch/ingest`, then run `SNATCH_RUST_API_BINARY="$PWD/apps/api-rust/target/release/snatch-api" pnpm --filter @snatch/api exec tsx --test test/worker.test.ts`. The test uses a temporary SQLite file and a loopback HTTP fixture.

On Linux, set `SNATCH_RUST_API_CHROMIUM` to the absolute path of a trusted full Chromium executable to enable rendering in the Rust worker. Rust then claims browser-only jobs and renders static fallbacks, including RSS full-content jobs. Unset `SNATCH_RUST_API_CHROMIUM` and restart the Rust API to restore the Node browser handoff.

Each render starts sandboxed Chromium with a fresh profile, a private CDP pipe, an empty network namespace, and a separate PID namespace. Run the worker as a non-root user on Linux 5.11 or later with util-linux `unshare` at `/usr/bin/unshare` and permission to create nested user namespaces. Rust follows and validates every HTTP redirect and connects to checked addresses. After the initial document, Rust only serves same-origin scripts, stylesheets, fetches, and XHRs with GET or HEAD. The rendering deadline is 20 seconds, with a 5 MiB document limit, 2 MiB per asset, and 16 MiB in aggregate. Chromium downloads are disabled.

Ubuntu CI runs Chromium tests for sandbox status, network isolation, timeout cleanup, and article ingestion into a temporary SQLite file. To run the controller test on Linux with those prerequisites, set `SNATCH_TEST_CHROMIUM` to the absolute path of the full Playwright Chromium executable and run `cargo test --locked --manifest-path apps/api-rust/Cargo.toml --test chromium -- --ignored`. Set the same variable alongside `SNATCH_RUST_API_BINARY` when running `test/worker.test.ts` to include the ingestion test.

The Rust API's RSS worker is off by default. Set `SNATCH_RUST_API_RSS_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated database to enable it. Rust polls one due subscription at a time. Node and Rust share 90-second SQLite leases, a 30-minute interval after success, and exponential backoff after failures. Feed requests honor `ALLOW_PRIVATE_FETCH` and check every redirect destination. On shutdown, Rust finishes the current poll before exiting. Unset `SNATCH_RUST_API_RSS_WORKER` and restart the Rust API to return to Node-only polling. Run the Node background worker to process any jobs queued for full article content.

Set `INBOUND_EMAIL_DOMAIN` to enable inbound email aliases. Members and personal access tokens can query their tenant's address with `GET /api/email/alias`. With SQLite writes enabled, the first query creates an alias if needed. In read-only mode, the query returns the existing address or `{"address":null}` if the tenant has no alias. Members and read-write tokens can replace the address with `POST /api/email/alias/regenerate` when writes are enabled. If the domain is missing or invalid, these endpoints return `{"address":null}` when available.

Both email webhooks require `INBOUND_EMAIL_DOMAIN` and `SNATCH_RUST_API_DATABASE_WRITE=true`. Set `CLOUDFLARE_EMAIL_WEBHOOK_SECRET` to receive Cloudflare Email Routing deliveries at `POST /api/webhooks/email/cloudflare`. Set `MAILGUN_SIGNING_KEY` to receive Mailgun deliveries at `POST /api/webhooks/email/mailgun`.

Signed-in members can list their tenant's webhook targets and recent deliveries with `GET /api/outbound/targets` and `GET /api/outbound/deliveries` in either database mode. With writes enabled, members can create, update, delete, and rotate targets. Set the same `APP_ENCRYPTION_KEY` for the Rust and Node processes that manage targets or send deliveries. The API returns the signing secret only on creation and rotation.

The Rust API's outbound worker is off by default. Set `SNATCH_RUST_API_OUTBOUND_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated development database to enable it. Node and Rust share 90-second leases and retry failed deliveries up to four total attempts using the same `X-Snatch-Delivery` identifier. Each POST checks the destination again, has a 20-second deadline, and succeeds on a 2xx response without reading the body. The worker honors `ALLOW_PRIVATE_WEBHOOKS` and does not follow redirects. On shutdown, Rust finishes the current delivery before exiting. To return to Node-only delivery, unset `SNATCH_RUST_API_OUTBOUND_WORKER` and restart the Rust API with the same database.

Signed-in members can read their AI settings with `GET /api/ai/config` and save them with `PUT /api/ai/config` when database writes are enabled. Members and personal access tokens can read their tenant's article AI results and pending status with `GET /api/ai/items/:id`. With writes enabled, members and read-write tokens can use `POST /api/ai/items/:id/summary`, `POST /api/ai/items/:id/tags`, and `POST /api/ai/items/:id/ask`. Use the same `APP_ENCRYPTION_KEY` in Rust and Node so both can use the saved provider key.

The Rust API's automatic AI worker is off by default. Set `SNATCH_RUST_API_AI_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated development database. The worker processes queued summaries and suggested tags for ready Inbox articles according to each tenant's AI settings. Node and Rust use the same SQLite queue, retry rules, and 90-second leases. On shutdown, Rust finishes the current job before exiting. To return to Node-only processing, unset `SNATCH_RUST_API_AI_WORKER` and restart the Rust API with the same database. The Node background worker can continue processing queued jobs.

`SINGLE_USER_MODE` defaults to `true`. To seed the first admin in Rust, set `SNATCH_RUST_API_SEED_ADMIN=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` before starting the server. Provide `ADMIN_EMAIL` and `ADMIN_PASSWORD` through the environment. Once the admin exists, startup reuses that account regardless of the environment values. Set `AUTO_LOGIN_SINGLE_USER=true` only when everyone with network access should have the admin's access.

For multi-tenant mode, set `SINGLE_USER_MODE=false`. Set `ALLOW_SIGNUP=true` to allow HTTP signup in write mode. To create an account with signup disabled, set `SNATCH_RUST_API_DATABASE_WRITE=true` and run `apps/api-rust/target/release/snatch-api create-user reader@example.org` with the password piped to standard input. Both provisioning paths require `SNATCH_RUST_API_DATABASE_PATH` to point to an existing, migrated development database outside the Reader root.

The Rust `/mcp` endpoint accepts personal access tokens in either database mode. Set `SNATCH_RUST_API_DATABASE_WRITE=true` to expose the [MCP write tools](#connect-an-mcp-client). Each write requires a `read_write` token. For this development setup, run the Node background workers against the same SQLite file and storage directory to process queued extraction and feed polls.

To let the Rust API clean up deleted book files, set `SNATCH_RUST_API_BOOK_CLEANUP=true` along with `SNATCH_RUST_API_DATABASE_WRITE=true` and `SNATCH_RUST_API_STORAGE_DIR` pointing to the existing development storage directory. Rust and Node can both process jobs in the shared cleanup queue. If you leave the Rust worker disabled, run the Node background workers to clean up deleted book files.

The Rust API's ebook extraction worker is off by default. To enable it, set `SNATCH_RUST_API_EBOOK_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true`. Point `SNATCH_RUST_API_DATABASE_PATH` at the existing, migrated SQLite database and `SNATCH_RUST_API_STORAGE_DIR` at the existing development storage directory shared with Node. For PDF extraction, put `pdfinfo`, `pdftotext` and `pdftoppm` on `PATH`. Linux also requires `prlimit`.

Rust processes one PDF or EPUB at a time. Node and Rust use the same 90-second SQLite leases and retry failed jobs up to three total extraction attempts. Rust finishes the current job on shutdown. To return to Node-only ebook extraction, unset `SNATCH_RUST_API_EBOOK_WORKER`, restart the Rust API, and run the Node worker with the same database and storage directory.

With `SNATCH_RUST_API_DATABASE_PATH` unset, the entry point runs without a database. Unavailable `/api` routes return JSON 404 errors, and `/mcp` returns a JSON-RPC 501 error.

Outside Devbox, install OpenSSL development files and `pkg-config` before building. The Rust executable links to OpenSSL's `libcrypto`.

### Initialize or upgrade SQLite with the Rust API

Run the built `snatch-api migrate` before starting the Rust API with a database. The executable includes the same ordered SQL files as the Node API and can run from any working directory without Node or the SQL files on disk.

For a new installation, create a private storage directory owned by the API user. For an upgrade, stop the API and workers, back up the database, and use its existing path. Rehearse the upgrade on a copy first.

```sh
SNATCH_RUST_API_DATABASE_PATH=/absolute/path/to/storage/snatch.db \
SNATCH_RUST_API_DATABASE_WRITE=true \
  /absolute/path/to/snatch-api migrate
```

Use an absolute path in an existing directory outside the Reader root. If you set `SNATCH_WEB_ROOT` for the API, pass the same path to `migrate`. The command refuses database symlinks. It creates a private file for a new installation and never replaces an existing file. For an upgrade, all pending migrations commit together. You can rerun the command after success or after correcting a migration error.

Start the API with the same database path. The server opens an existing database and does not run migrations. Set `SNATCH_RUST_API_DATABASE_WRITE=true` for the server only if it needs to accept writes.

### Run the opt-in Rust container (Phase 6b)

Build the `rust-app` target and run it with a fresh volume for evaluation.

```sh
docker build --target rust-app -t snatch-rust-app .
docker volume create snatch-rust-data
docker run --rm --name snatch-rust -p 127.0.0.1:3000:3000 \
  --mount type=volume,source=snatch-rust-data,target=/data \
  -e SINGLE_USER_MODE=false -e ALLOW_SIGNUP=true snatch-rust-app
```

Open <http://127.0.0.1:3000> and sign up. The Rust runtime includes the built Reader and the PDF tools. The Docker build uses Node to compile the Reader.

The startup command runs `snatch-api migrate` as UID 1000, then starts the Rust API in write mode on `0.0.0.0:3000` inside the container. The host port in the example is published on loopback. Outside the container, the Rust API defaults to `127.0.0.1`. Set `SNATCH_RUST_API_HOST` to select another IPv4 listen address.

The named volume keeps SQLite at `/data/snatch.db`, the same path as the Node image. Reuse the volume when you recreate the container. For a bind mount, give UID 1000 write access to the mount and SQLite file. Stop the old API and workers and back up the volume before trying the Rust image against an existing installation. Rehearse with a copy.

### Run the Rust container with isolated Chromium (Phase 6f)

Use Docker Engine on Ubuntu 24.04 with AppArmor and seccomp enabled. The host needs nested user namespace support, `curl`, `jq`, `sha256sum`, and `apparmor_parser`. From the repository root, build the default image and load its AppArmor profile.

```sh
docker build -t snatch-rust-chromium .
seccomp=$(mktemp)
sh deploy/rust-chromium-seccomp.sh > "$seccomp"
sudo apparmor_parser -a deploy/rust-chromium.apparmor
docker volume create snatch-rust-chromium-data
docker run --rm --name snatch-rust-chromium -p 127.0.0.1:3000:3000 \
  --cap-drop ALL --security-opt no-new-privileges \
  --security-opt apparmor=snatch-rust-chromium \
  --security-opt "seccomp=$seccomp" \
  --security-opt systempaths=unconfined \
  --mount type=volume,source=snatch-rust-chromium-data,target=/data \
  -e SINGLE_USER_MODE=false -e ALLOW_SIGNUP=true snatch-rust-chromium
rm -f "$seccomp"
```

Use all the security options together. Docker's default system path mounts obstruct the private `/proc` mount required for each render. The container-specific AppArmor profile restricts mounts and protects system paths in both namespaces. The seccomp profile extends a pinned Docker allowlist for the namespace and sandbox calls. Chromium runs as UID 1000 with its own sandbox. The Rust worker gives each render a fresh network namespace and validates and pins every HTTP hop. The container checks namespace setup before running migrations.

Open <http://127.0.0.1:3000>, sign up, and save a page that needs JavaScript. Ubuntu Docker CI uses `scripts/smoke.mjs` to check extracted HTML and Markdown against an article generated by a same-origin script. Its Node test client shares the container's loopback network, and SQLite lives on tmpfs.

To turn off in-process rendering, stop the container and use `rust-app` with the same volume. Run the Node background worker for browser jobs. After stopping all containers that use the Chromium profile, unload it with `sudo apparmor_parser -R deploy/rust-chromium.apparmor`.

### Prepare the Compose host

Use Docker Engine on Ubuntu 24.04 with AppArmor and seccomp enabled, Docker Compose 2.24.4 or later, and the host tools and nested user namespace support listed in [Run the Rust container with isolated Chromium](#run-the-rust-container-with-isolated-chromium-phase-6f).

From the repository root, generate the seccomp file at a persistent path and load the AppArmor profile on the Docker host.

```sh
export SNATCH_RUST_SECCOMP_PROFILE="$PWD/deploy/rust-chromium-seccomp.json"
sh deploy/rust-chromium-seccomp.sh > "$SNATCH_RUST_SECCOMP_PROFILE"
sudo apparmor_parser -r deploy/rust-chromium.apparmor
```

The default Compose file uses `deploy/rust-chromium-seccomp.json`. If you generate the file elsewhere, export `SNATCH_RUST_SECCOMP_PROFILE` in each shell that runs Compose. Load the AppArmor profile again after each host reboot unless the host loads it at boot.

### Upgrade from Node to Rust in Compose

Run the commands from the same Compose project directory. If you set the project name with `-p` or `COMPOSE_PROJECT_NAME`, keep it for every command. Preserve your existing environment, including `APP_ENCRYPTION_KEY`, and any custom volume mapping. Both stacks use `book-data` for `/data/snatch.db` and book files. Check that UID 1000 can write to the volume and its contents. Rust reuses an existing admin in single-user mode.

Keep your original Node Compose files and record the Node and browser image references for rollback. Rehearse with a copy of the volume in a separate Compose project. Prepare the profiles, then build the Rust app with `docker compose build app`. If you use a [published image](#use-a-published-rust-chromium-image), follow its pull and startup commands.

Pause incoming traffic, email forwarding, and automated deployments. Stop the Node stack and any other app or worker that uses the volume. Back up the entire stopped volume. If your Node installation uses a custom Compose file or an image override, use those same files for both the stop and rollback commands.

```sh
docker compose -f compose.node.yaml stop -t 60
# Back up book-data while the app is stopped.
docker compose up -d --no-build --pull never --remove-orphans
curl -fsS http://127.0.0.1:3000/api/health
```

The new stack starts one `app` service. `--remove-orphans` removes the old `browser` container and any other containers for services missing from the new project configuration. Include the Compose files for any additional services you intend to keep. Verify login, saved items, and book access before resuming traffic. The older `docker compose -f compose.yaml -f compose.rust.yaml` command prefix still selects the same Rust stack.

#### Roll back to Node

Pause traffic, email forwarding, and automated deployments. Stop Rust using the same Compose files you used to start it. Start Node with your retained images and configuration. Keep the same project name and volume so Node can read writes made by Rust. During either switch, keep the volume and avoid `down --volumes`.

```sh
docker compose stop app
docker compose -f compose.node.yaml up -d --no-build --pull never
```

Verify login, saved items, and book access before resuming traffic.

Ubuntu CI uses a random Compose project and test data for each rehearsal. CI stops Node and backs up the entire `book-data` volume. It starts Rust with the default Compose file and checks that the Rust app is the only container in the project and the only container using the volume. Rust signs in with the Node-created account and updates the test item. Node then reads `archive` with progress `0.75` from the original volume.

CI restores the offline backup to a fresh volume with the archived ownership and permissions. Node reads `later` with progress `0.25` from the restored volume, then checks that the original volume still has `archive` with progress `0.75`. CI removes both disposable volumes and the temporary archive.

### Use a published Rust Chromium image

The Docker workflow publishes `ghcr.io/killtw/snatch-rust-chromium` for `linux/amd64` and `linux/arm64`. The tags match the Node and browser images. The default branch gets `latest`, each published commit gets `sha-<short-sha>` using the first seven characters of the commit SHA, and a Git tag such as `v1.2.3` gets the version tag `1.2.3`. Use Docker Engine on an Ubuntu 24.04 host with the AppArmor, seccomp, and nested user namespace setup above. Use the native image for your host architecture.

Rust publication runs independently of the Node and browser deployment. If the Rust job fails on a push to `main`, check the Arcane deploy job to see whether the Node stack was deployed.

Choose an available release tag or manifest digest and use the security profiles from the matching checkout. Create a separate `compose.rust-image.yaml` as the last override. Replace `1.2.3` below with the published version you selected, or use `ghcr.io/killtw/snatch-rust-chromium@sha256:<digest>` with the full manifest digest.

```yaml
services:
  app:
    image: ghcr.io/killtw/snatch-rust-chromium:1.2.3
    build: !reset null
```

Prepare the host profiles and pull the Rust image. On an existing installation, follow the rehearsal, stop, and backup steps before running `up`.

```sh
docker compose -f compose.yaml -f compose.rust-image.yaml pull app
# After stopping Node and backing up book-data:
docker compose -f compose.yaml -f compose.rust-image.yaml up -d --no-build --pull never --remove-orphans
curl -fsS http://127.0.0.1:3000/api/health
```

Verify login, saved items, and book access before resuming traffic. To roll back, stop Rust with the same two Compose files and follow [Roll back to Node](#roll-back-to-node). The Arcane webhook still runs after a successful Node and browser publish on pushes to `main`. Keep automated deployments paused on stacks you switch to Rust.

### Try the Rust SQLite migration runner with the Node API

Run `pnpm build:rust-migrations` in Devbox with a stable Rust toolchain. Set `SNATCH_RUST_MIGRATIONS` to the absolute path of `packages/sqlite-migrations/target/release/snatch-sqlite-migrations` before starting the API or running `create-user`. The runner needs a file-backed database. The image built by `compose.node.yaml` uses Node migrations. To opt in there, provide the executable for the container's platform and set the variable to its path inside the container.

Both runners and the offline PostgreSQL importer use the SQL files in `packages/sqlite-migrations/migrations` and share `schema_migrations` for SQLite. Rust applies all pending files on a dedicated connection in one write transaction. A runner error stops startup. Unset `SNATCH_RUST_MIGRATIONS` and restart to use the default Node runner with the same database. SQL migrations must leave transaction control to the runner.

### Try the Rust article ingestion worker

Run `pnpm build:rust-migrations` in Devbox. This also builds `packages/sqlite-migrations/target/release/snatch-ingestion-worker`. Set `SNATCH_RUST_INGESTION_WORKER` to its absolute path before starting the API with a file-backed database. For Compose, provide an executable built for the container's platform and use its path inside the container.

Rust claims jobs and records retries or results in SQLite. Node fetches articles outside the transaction and launches the Rust worker only when a job appears due. You can select the migrations runner separately. To switch back to Node, unset `SNATCH_RUST_INGESTION_WORKER` and restart with the same database. Abandoned jobs become eligible again when their leases expire.

### Try the Rust RSS polling worker

Run `pnpm build:rust-migrations` in Devbox. Set `SNATCH_RUST_RSS_WORKER` to the absolute path of `packages/sqlite-migrations/target/release/snatch-rss-worker` before starting the API with a file-backed database. For Compose, provide an executable built for the container's platform and set the variable to its path inside the container.

Node selects due sources and enforces the per-host fetch limit. Rust claims one selected source at a time and records retries, feed items, and full-content jobs in SQLite. Feed fetching and parsing run outside the transaction. To switch back to Node, unset `SNATCH_RUST_RSS_WORKER` and restart with the same database. Unfinished polls become eligible again when their leases expire.

### Try the Rust outbound webhook worker

Run `pnpm build:rust-migrations` in Devbox. Set `SNATCH_RUST_OUTBOUND_WORKER` to the absolute path of `packages/sqlite-migrations/target/release/snatch-outbound-worker` before starting the API with a file-backed database. For Compose, mount an executable built for the container's platform and set the variable to its path inside the container using a Compose override.

Rust claims deliveries and records results and retries in SQLite. Node reads the payload, signs it, and sends the POST outside the SQLite transaction. Node launches the Rust worker only when a delivery appears due or a result needs to be recorded.

To switch back to Node, unset `SNATCH_RUST_OUTBOUND_WORKER` and restart with the same database. Both workers can reclaim expired leases and reuse the same `X-Snatch-Delivery` identifier on retry.

### Try the Rust ebook worker

Run `pnpm build:rust-migrations` in Devbox to build `packages/sqlite-migrations/target/release/snatch-ebook-worker`. Set `SNATCH_RUST_EBOOK_WORKER` to the executable's absolute path before starting the API with a file-backed database. For Compose, mount an executable built for the container's platform and set the variable to its path inside the container.

Rust claims ebook jobs and records retries or results in SQLite. Node extracts PDF and EPUB content and stores cover files outside the job transactions. Node starts the Rust worker only when a job appears due or its outcome needs recording. To switch back to Node, unset `SNATCH_RUST_EBOOK_WORKER` and restart the same API version with the same database. Both backends can reclaim expired leases.

### Try the Rust book cleanup worker

Run `pnpm build:rust-migrations` in Devbox. With a file-backed database, set `SNATCH_RUST_BOOK_CLEANUP_WORKER` to the absolute path of `packages/sqlite-migrations/target/release/snatch-book-cleanup-worker` before starting the API. For Compose, mount an executable built for the container's platform and use its path inside the container.

Rust claims due cleanup jobs and records completion or schedules a retry after one minute. Node removes the files outside SQLite transactions. To switch back to Node, unset `SNATCH_RUST_BOOK_CLEANUP_WORKER` and restart the same API version with the same database. Either backend can reclaim a job 90 seconds after a worker claims it without recording an outcome.

## AI

Run 'pnpm build:rust-migrations' in Devbox to build 'packages/sqlite-migrations/target/release/snatch-ai-worker'. To opt in on a file-backed database, set 'SNATCH_RUST_AI_WORKER' to its absolute path before starting the API. For Compose, mount an executable built for the container's platform and set the variable to its path inside the container using a Compose override.

The Rust worker claims background jobs and records results and retries in SQLite. Node starts the worker only when a job appears due or its outcome needs recording. Both HTTP servers handle manual requests and call the provider outside job transactions. To switch the background worker back to Node, unset `SNATCH_RUST_AI_WORKER` and restart with the same database. Both workers can reclaim expired automatic leases.

Set `APP_ENCRYPTION_KEY` to the base64 encoding of 32 random bytes before saving provider credentials or creating webhook targets. Keep this key with your deployment secrets and back it up separately from the data volume. Changing it makes existing encrypted credentials unreadable.

In Settings, enter the provider's OpenAI-compatible base URL, chat model and API key. Use HTTPS when supplying a key. HTTP with a key is supported only on literal loopback with private fetch enabled. Open an item and expand its AI panel to summarize it, ask a question or request tags. These actions send item content to your configured provider. Enable the inbox automation settings to run summary or tag jobs when an item enters Inbox.

## Connect an MCP client

Create a personal access token in Settings and configure a Streamable HTTP client with the app's `/mcp` URL and an `Authorization: Bearer <PAT>` header. Use HTTPS for remote access. Read-only tokens can search and list items, read a Markdown chunk, list tags, and list RSS subscriptions. Read-write tokens also save URLs, update and delete items, and subscribe or unsubscribe feeds. Use `get_item` offsets to read long texts a chunk at a time.

## Deliver item events

In Settings, add a webhook target, choose events and optional filters, then copy its signing secret into the receiver. For each delivery, compute HMAC-SHA256 over the delivery ID, timestamp, event name, and exact request body joined with periods. Read the first three values from `X-Snatch-Delivery`, `X-Snatch-Timestamp`, and `X-Snatch-Event`. Compare `sha256=` followed by the hex digest against `X-Snatch-Signature`. Deduplicate by delivery ID. Disabling, deleting or changing a target cancels queued work. A request already in flight may still arrive. A canceled delivery means no further attempts will run. Settings shows recent attempts. Return a successful HTTP status to acknowledge a delivery.

Private destinations are blocked by default. `ALLOW_PRIVATE_FETCH=true` permits trusted tenants to use private content and AI endpoints. `ALLOW_PRIVATE_WEBHOOKS=true` separately permits private webhook receivers. Sensitive POST requests use the configured destination directly and reject redirects.
