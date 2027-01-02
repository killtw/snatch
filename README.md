# snatch

Save a URL to your inbox, read the article, and move it to Later or Archive. Filter by title, URL or book author. The web list, API `q` and MCP use case-insensitive literal substrings. Article bodies and tags are outside this filter. Use the tag filter for tags. See [SPEC.md](SPEC.md) for the full roadmap.

## Start the reader

### Single executable

On macOS or Linux, extract the matching archive from the Standalone workflow and run `./snatch` from a writable directory. Enter your email and password at the first prompt, then sign in at <http://127.0.0.1:3000>. Use `./snatch serve --port 8080` to change the port. The server listens only on loopback.

Start in the same directory each time. Snatch keeps the account, SQLite database and books under `./data` and unpacks the embedded Reader into a private temporary directory. Stop Snatch and back up the entire data directory before upgrading. For unattended setup, run `./snatch setup reader@example.org` with the password on standard input.

HTTP extraction and RSS work without Chromium. For JavaScript rendering on Linux, set `SNATCH_RUST_API_CHROMIUM` and follow the namespace requirements below. PDF processing needs Poppler's `pdfinfo` and `pdftotext`, plus `prlimit` on Linux.

To build from source, run `pnpm install --frozen-lockfile` and `pnpm build:standalone` in Devbox. The executable is `apps/api-rust/target/release/snatch`.

### Docker Compose

1. Install Docker with Compose.
2. Copy the blank settings in `.env.example` to `.env`. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the first account.
3. Run `docker compose up -d --pull always`. The first start creates the database schema and seeds the admin in single-user mode.
4. Open <http://localhost:3000> and sign in. Save a URL to start reading.

Compose starts one Rust app with HTTP article extraction. It binds to loopback. Put an HTTPS reverse proxy in front of it for remote access. The app stores SQLite at `/data/snatch.db` on the `book-data` volume. Use a local filesystem that supports WAL and a single app instance. Back up the whole volume with the app stopped. For online database backups, use SQLite's backup API to include committed WAL changes.

Docker and Compose skip Chromium by default. For JavaScript rendering, [prepare the host](#prepare-the-compose-host) and run `docker compose -f compose.yaml -f deploy/compose.chromium.yaml up -d --pull always` on Ubuntu. Fedora users can use `deploy/compose.chromium.fedora.yaml` in place of `deploy/compose.chromium.yaml`. Keep using the same file arguments for subsequent commands.

For an existing SQLite installation, follow [Upgrade from Node to Rust in Compose](#upgrade-from-node-to-rust-in-compose).

## Move an existing installation from PostgreSQL

Pause automatic deployments during migration and validate the import before switching over. Starting the app with an empty database creates a new installation.

1. Rehearse on an isolated restore at PostgreSQL migration `013_ai_full_content`. Record the current app and browser image digests, Compose configuration and actual volume names. Confirm free space for backups, the SQLite file and its WAL.
2. Schedule maintenance. Pause automatic updates, incoming traffic and email forwarding. Stop every old app instance and worker. Leave PostgreSQL available to the importer. Back up PostgreSQL and the entire `book-data` volume, verify the backups and retain the original encryption key separately.
3. Before maintenance, build the importer on the Docker host from the reviewed revision with `docker build --target offline-importer -t snatch-import:reviewed .`. Identify the old Compose project's internal database network and create an empty, private staging directory. Run the importer container on that network using the service hostname `postgres` on port 5432. Supply `SOURCE_DATABASE_URL` through the operator's secret manager with read-only access. Set `OLD_DB_NETWORK` and `STAGING_DIR` to that network name and the absolute staging directory. Run `docker run --rm --network "$OLD_DB_NETWORK" -e SOURCE_DATABASE_URL -e TARGET_DATABASE_PATH=/stage/snatch.db -v "$STAGING_DIR:/stage" snatch-import:reviewed`. For a local rehearsal with direct database access, use Node 24, run `pnpm --filter @snatch/offline-importer install --frozen-lockfile`, then supply both variables to `pnpm --filter @snatch/offline-importer run import`.
4. Require a successful exit, matching counts for each retained table, and passing integrity and foreign-key checks. The importer excludes search indexes, vectors, embedding settings and embedding jobs. It copies pending deliveries and AI state with triggers suspended to avoid creating duplicate work. On failure keep traffic paused and retry with a fresh target after correcting the cause.
5. Install the closed database as `snatch.db` at the root of the existing `book-data` volume alongside `books/`. Check for conflicting database or WAL files first. Give UID 1000 read/write access to the file and directory. Preserve the volume mapping and `APP_ENCRYPTION_KEY`. For Chromium, prepare the host profiles. Start the Rust stack with `compose.yaml`. Keep the old PostgreSQL volume and backup for rollback.
6. Deploy the reviewed Rust image once. Check the mounted database path, existing login and sessions, tenant counts, saved items, tags, book files, feeds, inbound mail, AI settings, MCP and webhook queue before reopening traffic. Resume forwarding and updates.
7. For rollback, pause traffic and stop the new app. Archive its complete volume. Reconcile any writes and external deliveries since cutover before restarting the pinned old stack with the original PostgreSQL database and matching books. Verify access before reopening traffic.

## Run published images

Use the [published Rust Chromium image](#use-a-published-rust-chromium-image) for isolated JavaScript rendering.

## Configure access

Single-user mode disables signup. Set `AUTO_LOGIN_SINGLE_USER=true` only when everyone with network access should have the admin's access. For separate libraries, set `SINGLE_USER_MODE=false`. Set `ALLOW_SIGNUP=true` to accept new accounts.

Keep `ALLOW_PRIVATE_FETCH=false` unless your users are trusted to fetch services on the app's network. The reader checks each resolved destination. With Chromium enabled, if plain HTTP extraction fails or returns fewer than 200 characters, the worker retries with Chromium. If extraction still fails, open the saved item and paste the text.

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

Use Devbox for Rust, Node.js 24, pnpm and Poppler. Run `pnpm install --frozen-lockfile`, `pnpm verify` and `pnpm build:rust-api`. Run standalone contracts with `SNATCH_RUST_API_BINARY="$PWD/apps/api-rust/target/release/snatch-api" node --test scripts/test/*.test.mjs`. The tests use temporary SQLite databases.

Ubuntu CI runs `scripts/smoke.mjs` against the native release Rust API with the built Reader and a freshly migrated temporary SQLite database. The API uses the Chromium tests' AppArmor profile and starts its Rust workers. Node runs the HTTP client and loopback fixtures. The smoke test checks Reader assets, signup and login, JavaScript-rendered article ingestion, metadata filtering, RSS, BYOK summaries, signed webhooks, and MCP.

CI checks out the previous Node backend at `6805a14` in a separate directory. Its HTTP tests exercise the current Rust executable. CI also runs the two implementations on the same benchmark fixtures and verifies that Node can reopen databases created or upgraded by Rust.

The Ubuntu Docker job checks SQLite persistence across restarts of the lightweight Rust image. It also builds the Chromium target and runs the same smoke script with isolated Chromium.

For an HTTPS reverse proxy, preserve the public Host header and overwrite X-Forwarded-Proto with the scheme used by the client. The API uses it for secure cookies and origin checks.

With signup disabled in multi-tenant mode, run `docker compose exec -T app snatch-api create-user reader@example.org` with the new password on standard input.

### Run the Rust HTTP API locally

From the repository root in Devbox, run `pnpm --filter @snatch/web build`, then `pnpm dev:rust-api`. The Rust server listens on loopback at `http://127.0.0.1:3000` and serves Reader files from `apps/web/dist`. Set `SNATCH_RUST_API_PORT` to use another port or `SNATCH_WEB_ROOT` to serve a different build directory. `pnpm build:rust-api` builds the standalone executable at `apps/api-rust/target/release/snatch-api`.

The development entry point serves `GET /api/health`, static files, and Reader navigation. Set `SNATCH_RUST_API_DATABASE_PATH` to an existing, migrated development SQLite file outside the Reader root. This enables `GET /api/auth/me` and the authenticated Reader queries `GET /api/items`, `GET /api/items/:id`, and `GET /api/tags`. Rust opens the file in read-only mode by default. Reader queries use a read-only connection in both database modes.

Set `SNATCH_RUST_API_DATABASE_WRITE=true` with the database path to enable `POST /api/auth/signup`, `POST /api/auth/login`, and `POST /api/auth/logout`. Use a disposable development database.

The same switch enables `POST /api/items`, `PATCH /api/items/:id`, and `POST /api/items/mark-all-read` for member sessions and read-write API tokens. It also enables `POST` requests to `/api/items/:id/full-content`, `/api/items/:id/refetch`, and `/api/items/:id/paste`.

Authenticated readers can fetch their tenant's book details with `GET /api/books/:id` in either database mode. With writes enabled, members and read-write API tokens can save progress with `PATCH /api/books/:id/progress`. Send JSON with a `page` for PDF or a `cfi` for EPUB.

Set `SNATCH_RUST_API_STORAGE_DIR` to an existing development storage directory. Keep this directory outside the Reader root. This enables authenticated `GET` and `HEAD` requests to `/api/books/:id/file` and `/api/books/:id/cover` in either database mode. Rust accesses the `books/` directory without following symbolic links.

With database writes and book storage enabled, members and read-write API tokens can upload or import a PDF or EPUB. Send the file as the raw body of `POST /api/books/upload` and set `X-Filename` to the URL-encoded filename. To import from a URL, send JSON with a `url` field to `POST /api/books/import`. Both routes use `MAX_UPLOAD_MB` (100 by default) and share two concurrent transfers. URL imports use the fetch destination policy and a 20-second download deadline. Rust uses Poppler's `pdfinfo` for PDF validation.

Signed-in members can list their tenant's personal access tokens with `GET /api/tokens` in either database mode. With writes enabled, members can create tokens with `POST /api/tokens` and revoke them with `DELETE /api/tokens/:id`. Node and Rust accept tokens created by either server against the same SQLite file. The plaintext token appears only in the creation response.

Authenticated readers can list RSS and email sources with `GET /api/sources` or `GET /api/feeds` in either database mode. Export RSS subscriptions with `GET /api/feeds/opml`. With writes enabled, members and read-write API tokens can subscribe with `POST /api/feeds`, import OPML with `POST /api/feeds/opml`, update source settings with `PATCH /api/sources/:id` or `PATCH /api/feeds/:id`, and unsubscribe with `DELETE /api/feeds/:id`. Send JSON with a `url` and an optional `title` to subscribe. When you supply a title, the API saves the URL without fetching it. Otherwise, the API reads an RSS or Atom feed or discovers one from an HTML page.

The Rust API's article worker is off by default. Set `SNATCH_RUST_API_INGESTION_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated SQLite database. Rust fetches up to 8 articles concurrently, including full-content RSS jobs, outside SQLite transactions. Set `SNATCH_INGESTION_CONCURRENCY` to an integer from 1 to 16 to adjust the limit. Only one job at a time can use Chromium. Each static fetch has a 20-second deadline and a 5 MiB body limit, honors `ALLOW_PRIVATE_FETCH`, and checks every redirect destination before connecting.

Without Chromium, the worker leaves browser-only jobs in the queue. Static fallbacks can wait for a rendering worker without spending a retry attempt. On shutdown, Rust finishes all claimed jobs.

On Linux, set `SNATCH_RUST_API_CHROMIUM` to the absolute path of a trusted full Chromium executable to enable rendering in the Rust worker. Rust then claims browser-only jobs and renders static fallbacks, including RSS full-content jobs.

Each render starts sandboxed Chromium with a fresh profile, a private CDP pipe, an empty network namespace, and a separate PID namespace. Run the worker as a non-root user on Linux 5.11 or later with util-linux `unshare` at `/usr/bin/unshare` and permission to create nested user namespaces. Rust follows and validates every HTTP redirect and connects to checked addresses. After the initial document, Rust only serves same-origin scripts, stylesheets, fetches, and XHRs with GET or HEAD. The rendering deadline is 20 seconds, with a 5 MiB document limit, 2 MiB per asset, and 16 MiB in aggregate. Chromium downloads are disabled.

The Linux CI job runs the isolated Chromium suite and checks dynamic article ingestion through HTTP.

The Rust API's RSS worker is off by default. Set `SNATCH_RUST_API_RSS_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated database to enable it. Rust polls up to 8 subscriptions concurrently. Set `SNATCH_RSS_CONCURRENCY` to an integer from 1 to 16 to adjust the limit. Workers use 90-second SQLite leases, a 30-minute interval after success, and exponential backoff after failures. Feed requests honor `ALLOW_PRIVATE_FETCH` and check every redirect destination. RSS and article workers share a per-process limit of two requests per hostname, including redirect hops. Waiting for a host slot counts toward the download deadline. On shutdown, Rust finishes all claimed polls before exiting.

Set `INBOUND_EMAIL_DOMAIN` to enable inbound email aliases. Members and personal access tokens can query their tenant's address with `GET /api/email/alias`. With SQLite writes enabled, the first query creates an alias if needed. In read-only mode, the query returns the existing address or `{"address":null}` if the tenant has no alias. Members and read-write tokens can replace the address with `POST /api/email/alias/regenerate` when writes are enabled. If the domain is missing or invalid, these endpoints return `{"address":null}` when available.

Both email webhooks require `INBOUND_EMAIL_DOMAIN` and `SNATCH_RUST_API_DATABASE_WRITE=true`. Set `CLOUDFLARE_EMAIL_WEBHOOK_SECRET` to receive Cloudflare Email Routing deliveries at `POST /api/webhooks/email/cloudflare`. Set `MAILGUN_SIGNING_KEY` to receive Mailgun deliveries at `POST /api/webhooks/email/mailgun`.

Signed-in members can list their tenant's webhook targets and recent deliveries with `GET /api/outbound/targets` and `GET /api/outbound/deliveries` in either database mode. With writes enabled, members can create, update, delete, and rotate targets. Keep `APP_ENCRYPTION_KEY` stable across upgrades so workers can read existing targets. The API returns the signing secret only on creation and rotation.

The Rust API's outbound worker is off by default. Set `SNATCH_RUST_API_OUTBOUND_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated development database to enable it. Workers use 90-second leases and retry failed deliveries up to four total attempts using the same `X-Snatch-Delivery` identifier. Each POST checks the destination again, has a 20-second deadline, and succeeds on a 2xx response without reading the body. The worker honors `ALLOW_PRIVATE_WEBHOOKS` and does not follow redirects. On shutdown, Rust finishes the current delivery before exiting.

Signed-in members can read their AI settings with `GET /api/ai/config` and save them with `PUT /api/ai/config` when database writes are enabled. Members and personal access tokens can read their tenant's article AI results and pending status with `GET /api/ai/items/:id`. With writes enabled, members and read-write tokens can use `POST /api/ai/items/:id/summary`, `POST /api/ai/items/:id/tags`, and `POST /api/ai/items/:id/ask`. Keep the existing `APP_ENCRYPTION_KEY` to read saved provider keys.

The Rust API's automatic AI worker is off by default. Set `SNATCH_RUST_API_AI_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` with an existing, migrated development database. The worker processes queued summaries and suggested tags for ready Inbox articles according to each tenant's AI settings. Workers use SQLite queue, retry rules, and 90-second leases. On shutdown, Rust finishes the current job before exiting.

`SINGLE_USER_MODE` defaults to `true`. To seed the first admin in Rust, set `SNATCH_RUST_API_SEED_ADMIN=true` and `SNATCH_RUST_API_DATABASE_WRITE=true` before starting the server. Provide `ADMIN_EMAIL` and `ADMIN_PASSWORD` through the environment. Once the admin exists, startup reuses that account regardless of the environment values. Set `AUTO_LOGIN_SINGLE_USER=true` only when everyone with network access should have the admin's access.

For multi-tenant mode, set `SINGLE_USER_MODE=false`. Set `ALLOW_SIGNUP=true` to allow HTTP signup in write mode. To create an account with signup disabled, set `SNATCH_RUST_API_DATABASE_WRITE=true` and run `apps/api-rust/target/release/snatch-api create-user reader@example.org` with the password piped to standard input. Both provisioning paths require `SNATCH_RUST_API_DATABASE_PATH` to point to an existing, migrated development database outside the Reader root.

The Rust `/mcp` endpoint accepts personal access tokens in either database mode. Set `SNATCH_RUST_API_DATABASE_WRITE=true` to expose the [MCP write tools](#connect-an-mcp-client). Each write requires a `read_write` token.

To let the Rust API clean up deleted book files, set `SNATCH_RUST_API_BOOK_CLEANUP=true` along with `SNATCH_RUST_API_DATABASE_WRITE=true` and `SNATCH_RUST_API_STORAGE_DIR` pointing to the existing development storage directory.

The Rust API's ebook extraction worker is off by default. To enable it, set `SNATCH_RUST_API_EBOOK_WORKER=true` and `SNATCH_RUST_API_DATABASE_WRITE=true`. Point `SNATCH_RUST_API_DATABASE_PATH` at the existing, migrated SQLite database and `SNATCH_RUST_API_STORAGE_DIR` at the existing development storage directory. For PDF extraction, put `pdfinfo`, `pdftotext` and `pdftoppm` on `PATH`. Linux also requires `prlimit`.

Rust processes one PDF or EPUB at a time. Workers use 90-second SQLite leases and retry failed jobs up to three total extraction attempts. Rust finishes the current job on shutdown.

With `SNATCH_RUST_API_DATABASE_PATH` unset, the entry point runs without a database. Unavailable `/api` routes return JSON 404 errors, and `/mcp` returns a JSON-RPC 501 error.

Outside Devbox, install OpenSSL development files and `pkg-config` before building. The Rust executable links to OpenSSL's `libcrypto`.

### Initialize or upgrade SQLite with the Rust API

Run `snatch-api migrate` before starting the server with a database. The binary embeds the ordered SQL files and can run from any working directory.

For a new installation, create a private storage directory owned by the API user. For an upgrade, stop the API and workers, back up the database, and use its existing path. Rehearse the upgrade on a copy first.

```sh
SNATCH_RUST_API_DATABASE_PATH=/absolute/path/to/storage/snatch.db \
SNATCH_RUST_API_DATABASE_WRITE=true \
  /absolute/path/to/snatch-api migrate
```

Use an absolute path in an existing directory outside the Reader root. If you set `SNATCH_WEB_ROOT` for the API, pass the same path to `migrate`. The command refuses database symlinks. It creates a private file for a new installation and never replaces an existing file. For an upgrade, all pending migrations commit together. You can rerun the command after success or after correcting a migration error.

Start the API with the same database path. The server opens an existing database and does not run migrations. Set `SNATCH_RUST_API_DATABASE_WRITE=true` for the server only if it needs to accept writes.

### Run the lightweight Rust container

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

### Run the Rust container with isolated Chromium

Use Docker Engine on Ubuntu 24.04 with AppArmor and seccomp enabled. The host needs nested user namespace support, `curl`, `jq`, `sha256sum`, and `apparmor_parser`. From the repository root, build the Chromium image and load its AppArmor profile.

```sh
docker build --target rust-app-chromium -t snatch:chromium .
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
  -e SINGLE_USER_MODE=false -e ALLOW_SIGNUP=true snatch:chromium
rm -f "$seccomp"
```

Use all the security options together. Docker's default system path mounts obstruct the private `/proc` mount required for each render. The container-specific AppArmor profile restricts mounts and protects system paths in both namespaces. The seccomp profile extends a pinned Docker allowlist for the namespace and sandbox calls. Chromium runs as UID 1000 with its own sandbox. The Rust worker gives each render a fresh network namespace and validates and pins every HTTP hop. The container checks namespace setup before running migrations.

Open <http://127.0.0.1:3000>, sign up, and save a page that needs JavaScript. Ubuntu Docker CI uses `scripts/smoke.mjs` to check extracted HTML and Markdown against an article generated by a same-origin script. Its Node test client shares the container's loopback network, and SQLite lives on tmpfs.

To turn off in-process rendering, stop the container and use `rust-app` with the same volume. Browser jobs require the Chromium image. After stopping all containers that use the Chromium profile, unload it with `sudo apparmor_parser -R deploy/rust-chromium.apparmor`.

### Prepare the Compose host

Use Docker Compose 2.24.4 or later. Choose the instructions for [Ubuntu with AppArmor](#ubuntu-with-apparmor) or [Fedora with SELinux](#fedora-with-selinux).

#### Ubuntu with AppArmor

Use Docker Engine on Ubuntu 24.04 with AppArmor and seccomp enabled, and the host tools and nested user namespace support listed in [Run the Rust container with isolated Chromium](#run-the-rust-container-with-isolated-chromium-phase-6f).

From the repository root, generate the seccomp file at a persistent path and load the AppArmor profile on the Docker host.

```sh
export SNATCH_RUST_SECCOMP_PROFILE="$PWD/deploy/rust-chromium-seccomp.json"
sh deploy/rust-chromium-seccomp.sh > "$SNATCH_RUST_SECCOMP_PROFILE"
sudo apparmor_parser -r deploy/rust-chromium.apparmor
```

The Chromium override uses `deploy/rust-chromium-seccomp.json`. If you generate the file elsewhere, export `SNATCH_RUST_SECCOMP_PROFILE` in each shell that runs Compose. Load the AppArmor profile again after each host reboot unless the host loads it at boot.

#### Fedora with SELinux

Tested on Fedora Asahi Remix 44 with Docker Engine, SELinux in enforcing mode, seccomp and nested user namespaces. Install `container-selinux`, `policycoreutils`, `curl`, `jq` and `coreutils`. From the repository root on each Docker host, generate the seccomp profile and install the persistent SELinux module. Repeat these steps when the profiles change.

```sh
getenforce  # Expect Enforcing
sh deploy/rust-chromium-seccomp.sh > deploy/rust-chromium-seccomp.json
sudo semodule -i deploy/snatch_rust.cil
docker compose -f compose.yaml -f deploy/compose.chromium.fedora.yaml config --quiet
```

The Fedora override replaces the AppArmor option and starts the Rust app and its children in the `snatch_rust_t` domain. Chromium needs `systempaths=unconfined` to mount its private `/proc`. Keep the SELinux policy, seccomp filter and read-only mounts over `/sys/kernel/security` and `/sys/firmware` together.

For a fresh installation, pull and start the app. For an existing installation, follow the [upgrade steps](#upgrade-from-node-to-rust-in-compose) first. Include `-f compose.yaml -f deploy/compose.chromium.fedora.yaml` on every Rust Compose command, before any [published image override](#use-a-published-rust-chromium-image).

```sh
docker compose -f compose.yaml -f deploy/compose.chromium.fedora.yaml up -d --pull always app
docker compose -f compose.yaml -f deploy/compose.chromium.fedora.yaml exec -T app cat /proc/1/attr/current
curl -fsS http://127.0.0.1:3000/api/health
```

Check that PID 1 reports `system_u:system_r:snatch_rust_t:s0` and the health endpoint returns HTTP 200. Save a page that needs JavaScript to verify Chromium rendering.

### Upgrade from Node to Rust in Compose

Run the commands from the same Compose project directory. If you set the project name with `-p` or `COMPOSE_PROJECT_NAME`, keep it for every command. Preserve your existing environment, including `APP_ENCRYPTION_KEY`, and any custom volume mapping. Both stacks use `book-data` for `/data/snatch.db` and book files. Check that UID 1000 can write to the volume and its contents. Rust reuses an existing admin in single-user mode.

Keep your original Node Compose file as `compose.node.yaml` alongside the new configuration and pin both legacy images by digest or local tag. The new checkout provides the Rust stack. Rehearse with a copy of the volume in a separate Compose project. For Chromium, prepare the profiles. Then run `docker compose pull app` with the Compose files you plan to use at startup.

Pause incoming traffic, email forwarding, and automated deployments. Stop the Node stack and any other app or worker that uses the volume. Back up the entire stopped volume. If your Node installation uses a custom Compose file or an image override, use those same files for both the stop and rollback commands.

```sh
docker compose -f compose.node.yaml stop -t 60
# Back up book-data while the app is stopped.
docker compose up -d --no-build --pull never --remove-orphans
curl -fsS http://127.0.0.1:3000/api/health
```

The new stack starts one `app` service. `--remove-orphans` removes the old `browser` container and any other containers for services missing from the new project configuration. Include the Compose files for any additional services you intend to keep. Verify login, saved items, and book access before resuming traffic. Remove `-f compose.rust.yaml` from older commands. The base file defines the Rust service.

#### Roll back to Node

Pause traffic, email forwarding, and automated deployments. Stop Rust using the same Compose files you used to start it. Start Node with your retained images and configuration. Keep the same project name and volume so Node can read writes made by Rust. During either switch, keep the volume and avoid `down --volumes`.

```sh
docker compose stop app
docker compose -f compose.node.yaml up -d --no-build --pull never
```

Verify login, saved items, and book access before resuming traffic.

Ubuntu CI uses a random Compose project and test data for each rehearsal. CI stops Node and backs up the entire `book-data` volume. It starts Rust with the Chromium override and checks that the Rust app is the only container in the project and the only container using the volume. Rust signs in with the Node-created account and updates the test item. Node then reads `archive` with progress `0.75` from the original volume.

CI restores the offline backup to a fresh volume with the archived ownership and permissions. Node reads `later` with progress `0.25` from the restored volume, then checks that the original volume still has `archive` with progress `0.75`. CI removes both disposable volumes and the temporary archive.

### Use a published Rust Chromium image

The Docker workflow publishes `ghcr.io/killtw/snatch:latest` for HTTP extraction and `ghcr.io/killtw/snatch:chromium` for JavaScript rendering on `linux/amd64` and `linux/arm64`. If you used `:latest` for rendering, switch to the Chromium or Fedora override before updating. Commit and release tags use `sha-<short-sha>` and `<version>`. Chromium builds append `-chromium`.

Before the first Rust release on `latest`, pause automatic updates on two-service Node installations. Pin `ghcr.io/killtw/snatch:sha-6805a14` and `ghcr.io/killtw/snatch-browser:sha-6805a14` for rollback. The workflow tags that same Node app manifest as `ghcr.io/killtw/snatch:node-legacy` before updating `latest`. Follow [Upgrade from Node to Rust in Compose](#upgrade-from-node-to-rust-in-compose) for the first cutover.

The Docker workflow ends after publishing the image to GHCR. Configure automatic updates on your deployment host.

Choose an available release tag or manifest digest and use the security profiles from the matching checkout. Create a separate `compose.rust-image.yaml` as the last override. Replace `1.2.3-chromium` below with the published version you selected, or use `ghcr.io/killtw/snatch@sha256:<digest>` with the full manifest digest.

```yaml
services:
  app:
    image: ghcr.io/killtw/snatch:1.2.3-chromium
```

Prepare the host profiles and pull the Rust image. On an existing installation, follow the rehearsal, stop, and backup steps before running `up`.

```sh
docker compose -f compose.yaml -f deploy/compose.chromium.yaml -f compose.rust-image.yaml pull app
# After stopping Node and backing up book-data:
docker compose -f compose.yaml -f deploy/compose.chromium.yaml -f compose.rust-image.yaml up -d --no-build --pull never --remove-orphans
curl -fsS http://127.0.0.1:3000/api/health
```

Verify login, saved items, and book access before resuming traffic. To roll back, stop Rust with the same Compose files and follow [Roll back to Node](#roll-back-to-node).

### SQLite migrations

Run `snatch-api migrate` before starting the API. The container entry point runs this step automatically.

The Rust API and offline PostgreSQL importer share `packages/sqlite-migrations/migrations` and record applied migrations in `schema_migrations`. SQL migrations must leave transaction control to the runner.

## AI

Set `APP_ENCRYPTION_KEY` to the base64 encoding of 32 random bytes before saving provider credentials or creating webhook targets. Keep this key with your deployment secrets and back it up separately from the data volume. Changing it makes existing encrypted credentials unreadable.

In Settings, enter the provider's OpenAI-compatible base URL, chat model and API key. Use HTTPS when supplying a key. HTTP with a key is supported only on literal loopback with private fetch enabled. Open an item and expand its AI panel to summarize it, ask a question or request tags. These actions send item content to your configured provider. Enable the inbox automation settings to run summary or tag jobs when an item enters Inbox.

## Connect an MCP client

Create a personal access token in Settings and configure a Streamable HTTP client with the app's `/mcp` URL and an `Authorization: Bearer <PAT>` header. Use HTTPS for remote access. Read-only tokens can search and list items, read a Markdown chunk, list tags, and list RSS subscriptions. Read-write tokens also save URLs, update and delete items, and subscribe or unsubscribe feeds. Use `get_item` offsets to read long texts a chunk at a time.

## Deliver item events

In Settings, add a webhook target, choose events and optional filters, then copy its signing secret into the receiver. For each delivery, compute HMAC-SHA256 over the delivery ID, timestamp, event name, and exact request body joined with periods. Read the first three values from `X-Snatch-Delivery`, `X-Snatch-Timestamp`, and `X-Snatch-Event`. Compare `sha256=` followed by the hex digest against `X-Snatch-Signature`. Deduplicate by delivery ID. Disabling, deleting or changing a target cancels queued work. A request already in flight may still arrive. A canceled delivery means no further attempts will run. Settings shows recent attempts. Return a successful HTTP status to acknowledge a delivery.

Private destinations are blocked by default. `ALLOW_PRIVATE_FETCH=true` permits trusted tenants to use private content and AI endpoints. `ALLOW_PRIVATE_WEBHOOKS=true` separately permits private webhook receivers. Sensitive POST requests use the configured destination directly and reject redirects.
