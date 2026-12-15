# Trading Orders Dashboard

A training project intended for local use: an Angular 22.2.1 dashboard with server-side rendering and hydration. Each account sees its open trading orders grouped by symbol. The browser receives live quotes over WebSocket. NestJS and PostgreSQL persist sessions, orders and their operation history.

## Getting started

Use Node.js **24.21.0** (`.node-version`), npm **11.17.0** and PostgreSQL **18.6**. CI and both application Dockerfiles pin the same Node version. Run commands from the repository root. On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

1. Run `npm ci` and copy `.env.example` to the ignored `.env`.
2. Start PostgreSQL and create `trading_orders_prisma_dev` if it is missing. Set `DATABASE_URL` to that database with your URL-encoded credentials. With Docker, set `POSTGRES_PASSWORD` before starting Compose and use the host port configured by `POSTGRES_PORT`. [Prisma database setup](api/prisma/README.md#create-a-separate-database)
3. Set `DEMO_A_PASSWORD` and `DEMO_B_PASSWORD` for logins **demo-a** and **demo-b**. Generate a stable `SESSION_SECRET` as described under [Secret storage](#secret-storage).
4. Run `npm run db:generate` and `npm run db:migrate`. To load development fixtures, explicitly set `ALLOW_DESTRUCTIVE_SEED=replace-development-snapshot` for `npm run db:seed`. Only `trading_orders_prisma_dev` and `trading_orders_test` on loopback are allowed; production and connection query overrides are refused before connecting. Seeding replaces reference data and orders, including their closures and operation history. When upgrading an existing database, run `npm run db:users` after migration to set the demo passwords and preserve trading history. Both commands hash the configured passwords with Argon2id and revoke existing demo sessions. [Seed instructions](api/prisma/README.md)
5. Run `npm run start:api` in one terminal and `npm start` in another. Open `http://localhost:4200` and sign in. To run the compiled SSR application, keep the API running, run `npm run build` followed by `npm run serve:ssr:trading-orders-dashboard`, and open `http://localhost:4000`.

The reference seed gives demo-a 213 open orders and demo-b an empty list. The ownership migration assigns pre-existing orders and their history to demo-a. The developer-only `compose.database.yaml` retains the previous standalone PostgreSQL service and its existing `postgres_data` volume. Use `docker compose -f compose.database.yaml up -d --wait` for that workflow. [Standalone SQL guide](db/README.md)

## Docker: complete local demo

Install Docker Engine/Desktop with the **Linux container engine** and Compose **2.30 or later** (including `!reset`/`!override`, health dependencies and `--wait`). Docker Desktop works on Windows with WSL2. No host PostgreSQL or source-code bind mount is used by this stack. Node/npm are only needed for the convenient npm commands and host-side tests; the equivalent Compose start command is below.

Copy `docker/demo.env.example` to **`.env.docker`**, independently of the native developer `.env`. Fill in separate `POSTGRES_PASSWORD`, `MIGRATOR_PASSWORD`, `RUNTIME_PASSWORD` and `BACKUP_PASSWORD`, the corresponding URL-encoded passwords in `MIGRATION_DATABASE_URL` and `DATABASE_URL`, a stable random `SESSION_SECRET` of at least 32 bytes, and two independent demo passwords. Keep `@db:5432/trading_orders_app` in the container URLs. Use your editor or a secret manager; do not put credentials in command history. Restrict the file with `chmod 600 .env.docker` on Linux or a user-only file ACL on Windows. The secret generation command under [Secret storage](#secret-storage) writes to an ignored file.

After configuration, start everything with **one command**:

```powershell
npm.cmd run stack:start
```

Equivalent without host Node:

```bash
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml up --build -d --wait --wait-timeout 180
```

Open **http://localhost:4000** and sign in as `demo-a` or `demo-b`. First start builds the images, waits for PostgreSQL, applies committed migrations, explicitly runs `initialize`, then starts API, SSR and Caddy. `initialize` uses an advisory lock, one transaction and the `app_initializations` marker. It creates missing accounts and imports 6/108/213 fixtures only into an empty business database. It activates the unusable demo-a placeholder created by the ownership migration; existing password hashes, sessions and records are retained. Subsequent executions return without reseeding. Changing demo passwords in `.env.docker` does not rotate existing accounts. The destructive developer `db:seed` and session-revoking `db:users` are never part of startup.

```powershell
npm.cmd run stack:stop
npm.cmd run stack:start
npm.cmd run stack:logs
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml restart api ssr
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml ps -a
```

`stack:stop` runs `down` **without `-v`**. Users, orders, closures, idempotency records and unexpired sessions remain in `trading-orders-demo_app_data`; keep the same session secret. Container restart does not run initialization. CI uses the separate `trading-orders-ci_app_data` and only its own cleanup deletes that test volume. The old developer `postgres_data` and native PostgreSQL cluster remain independent. Never use `down -v` on an application environment.

### Runtime architecture and configuration

| Service           | Image / role                                                                     | Dependencies                                           |
| ----------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `db`              | `postgres:18.6-bookworm`, persistent `app_data`                                  | PostgreSQL healthcheck                                 |
| `database-access` | pinned PostgreSQL tools; idempotent admin role provisioning                      | healthy `db`                                           |
| `migrate`         | API Dockerfile `migrate` target, Prisma CLI + schema/config/migrations           | successful access provisioning; exit 0 required        |
| `database-grants` | reapplies explicit runtime and backup privileges                                 | completed migration                                    |
| `initialize`      | same migration image; explicit initialization                                    | completed migration; local demo only by default        |
| `api`             | API runtime target, compiled NestJS + generated Prisma + production dependencies | successful migration (and demo initialization locally) |
| `ssr`             | SSR image including browser assets and server bundles                            | healthy API                                            |
| `proxy`           | `caddy:2.10.2-alpine`; local HTTP and Socket.IO                                  | healthy SSR                                            |

The API, SSR and migration images use Alpine 3.24 with musl in both build and runtime stages. The Linux build installs Argon2 and generates the Prisma client inside the container. The API and migration images include OpenSSL and zlib for Prisma. Build-time module-load checks catch missing native bindings. Both applications and migration tools run as `node`, with exec-form Node commands, Compose `init: true`, dropped capabilities, read-only filesystems and temporary `/tmp`. Container stop allows 25 seconds; applications drain for at most 15 seconds. API stops accepting connections, disconnects sockets/timers, drains HTTP and releases Prisma. No session rows are deleted on shutdown. The local stack uses **one API instance**; event delivery/session invalidation and rate limits are process-local.

Caddy preserves `/api/orders-socket/` before the general REST route. Socket.IO namespace stays `/orders`. REST `/api/*` strips `/api`; other paths go to SSR, including its static assets. Caddy passes Cookie/Set-Cookie, Origin, idempotency/CSRF/owner headers and sets forwarding headers. Client-supplied forwarding information is not trusted. Browser URLs remain relative `/api`; **`API_ORIGIN=http://api:3000` exists only in SSR's server environment**. The quotes socket remains browser-only.

| Compose setting                               | Meaning                                                                                                                           |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`          | Bootstrap/restore administrator; default `trading_admin`. Existing volumes must retain their original administrator name/password |
| `MIGRATOR_PASSWORD`, `MIGRATION_DATABASE_URL` | Schema-owning `trading_migrator`, used only by migration/initialization jobs                                                      |
| `RUNTIME_PASSWORD`, `DATABASE_URL`            | `trading_runtime` for API: app table DML and sequences; no role/schema/DDL privileges                                             |
| `BACKUP_PASSWORD`                             | Separate read-only `trading_backup` for dumps; restore uses admin and assigns ownership to migrator                               |
| `SESSION_SECRET`, `SESSION_TTL_SECONDS`       | Stable signing secret and absolute lifetime (default 3600 seconds)                                                                |
| `APP_ORIGINS`                                 | Existing exact allowed origin list; production requires HTTPS and Secure cookies                                                  |
| `HTTP_PORT`                                   | Proxy listens only on 127.0.0.1; default host port 4000                                                                           |
| `DOCKER_SUBNET`, `PROXY_IP`, `SSR_IP`         | Default 172.30.12.0/24, .10, .11; choose an unused subnet and matching addresses if needed                                        |
| `LOGIN_*`, `ORDERS_WS_*`                      | Existing login limits and socket size/attempt/connection/check settings described above/below                                     |
| `API_IMAGE`, `SSR_IMAGE`, `MIGRATE_IMAGE`     | Local build tags; CI uses its own :ci tags                                                                                        |

Only the proxy port is exposed on loopback; CI alone publishes PostgreSQL on **127.0.0.1:55433** to satisfy the existing loopback-only test database guards. API trusts only the proxy and SSR's exact network addresses, SSR trusts only the proxy. The Docker network and Docker daemon are part of the server trust boundary. Do not attach untrusted containers or add an external ingress without reviewing the trust chain. No wildcard SSR hosts or public diagnostic API/database ports are configured.

Application startup validates session/origin settings, ports, proxy addresses and socket limits without printing supplied secrets. SSR validates `API_ORIGIN`, `PORT` and edge proxy settings. API entry point probes PostgreSQL before listening. `GET /health/live` checks the process; `/health/ready` probes PostgreSQL using pool/SQL deadlines (1/2 seconds). SSR readiness checks API with a 3-second deadline. Proxy checks are `/api/health/live`, `/api/health/ready`, `/health/ready`. They disclose only generic status. Caddy's internal port 8080 is a process check and is not published.

```bash
curl --fail http://localhost:4000/api/health/ready
curl --fail http://localhost:4000/health/ready
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml logs --tail 100 migrate api ssr proxy
```

Application logs are JSON on stdout: timestamp, level, service, validated UUID requestId, method, **route template**, status and duration. Caddy replaces the external request ID; SSR propagates it to API, including rendering requests. HTTP logs never include raw operation URLs, request/response headers, bodies, cookies/session identifiers, CSRF, password hashes, connection strings or idempotency keys. Nest driver errors are reduced to generic events. Socket denials/endings, readiness failures and post-commit publication failures have dedicated events. Caddy access logs are disabled to avoid raw URLs; runtime JSON filters remove request diagnostics. Docker rotates each service's logs at 10 MB × 3 files. Avoid `docker compose config` or container environment dumps when sharing diagnostics: resolved configuration contains secrets.

### Migrations and one-time demo initialization

The migration image contains the lockfile-installed Prisma **7.10.1** CLI, `prisma.config.ts`, schema, generated client, migration directory and TypeScript initialization tools. Its command is:

```bash
node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts
```

Only committed migrations are applied. Repeat execution leaves completed migrations untouched. New migration creation remains `npm run db:migrate:dev` during development. Container startup never uses `db push`, `migrate reset` or `db:seed`. A failed migration job blocks the new API. For an existing DB, review migration compatibility before container startup and recover failed migrations deliberately; do not edit an already applied migration.

`npm run stack:start` applies pending migrations automatically. To apply them separately during local maintenance, stop writers first:

```bash
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml stop proxy ssr api
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml run --rm migrate
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml run --rm database-grants
npm run stack:start
```

`database-access` provisions restricted roles before migrations; `database-grants` applies the same idempotent policy afterwards. The runtime cannot read migration history or the initialization marker. On existing volumes keep the original `POSTGRES_USER` (older stacks used `trading`) and admin password, add the three new role passwords/URLs, then restart during maintenance. Provisioning transfers existing public objects to the migrator without deleting records. API startup requires successful grants. Role passwords are reconciled from the protected configuration, so update the corresponding URLs together. [Role policy and image maintenance](docker/README.md)

## CI and local verification

The project is a local training application. Pushes to any branch and pull requests run verification in `.github/workflows/ci.yml`. They install the pinned toolchain and lockfile dependencies, create a separate test database, run lint/typecheck/formatting, operational, Angular, API/gateway and SQL tests, build both applications and all three container images, and run Playwright through Caddy. No job publishes images or deploys the application. No server, public domain, registry credentials or repository secrets are required.

`ops/verify-stack.mjs` checks service restart, full stack down/up, durable sessions and original idempotent results, repeated migration, a readable checksum-verified backup and isolated restore, database outage and a controlled failed migration that must keep API stopped. The local HTTPS/WSS probe uses Caddy's internal CA and an explicit client trust anchor, without changing system trust or bypassing certificate verification. It checks Secure/HttpOnly cookies, CSRF, Origin rejection and synchronization between two sessions. Normal startup uses HTTP on loopback.

Run the same pipeline locally with Docker, Node/npm and ports 4000, 4443 and 55433 free:

```bash
npm ci
npx playwright install --with-deps chromium
npm run ci:local
```

On Windows use `npm.cmd`/`npx.cmd` and install Chromium without `--with-deps`. CI creates random ephemeral credentials, ignores the developer `.env` and uses only the disposable `trading-orders-ci` Compose project. Cleanup deletes only that project's volumes. Reports contain HTML/screenshots and JSON/container diagnostics, retained for 7 days; dumps, secrets and traces are excluded.

Security scanning runs independently of push/PR verification in `.github/workflows/security.yml`, every Monday at 05:37 UTC or manually through `workflow_dispatch`. It rebuilds all three application images and runs `bash ops/scan-images.sh` to scan them and the lockfile with Trivy using a fresh vulnerability database. HIGH/CRITICAL findings and scanner/database-download errors fail the security workflow; findings are not globally ignored. The scan also checks that developer seed files are absent from the migration image. Existing image digests, action commit pins, restricted permissions, timeouts and concurrency controls remain in place. See [image maintenance and recorded scan findings](docker/README.md).

Dependency updates for npm, GitHub Actions, Dockerfiles and Compose are reviewed and applied manually when the project needs them. There is no Dependabot version-update configuration or weekly update PR schedule. Dependabot security alerts remain enabled in repository settings, independently of version-update automation.

## Local backup and restore

These commands stream binary archives without PowerShell text-redirection corruption. Use a new filename and a new target database for each run:

```bash
node ops/database.mjs backup backups/demo-20261212.dump
node ops/database.mjs restore backups/demo-20261212.dump trading_orders_restore_drill
```

Backup uses the read-only `trading_backup` role with `pg_dump -Fc --no-owner --no-acl`. It writes a private partial file, rejects empty/unreadable archives, computes a SHA-256 sidecar and publishes the completed archive without overwriting existing files. Keep the dump and its `.sha256` together. Restore verifies checksum and archive readability before creating a new `trading_orders_restore_*` database. An existing target is refused. Restore uses one transaction with errors fatal, assigns ownership to `trading_migrator`, reapplies runtime/backup grants, and checks expected tables, constraints and ownership relations using `ops/restore-check.sql`. It leaves the application database and connection configuration unchanged.

For an exact maintenance snapshot, stop writers first, then restart the stack after backup:

```bash
docker compose --env-file .env.docker -p trading-orders-demo -f compose.yaml -f compose.local.yaml stop proxy ssr api
node ops/database.mjs backup backups/maintenance-20261212.dump
npm run stack:start
```

Backups contain password hashes, sessions and private records. Keep them in the ignored `backups/` directory with access restricted to your user (on Windows set a user-only ACL). Local copies do not protect against disk loss. No automatic expiry or external storage is configured. The CI restore test compares data fingerprints and checks real constraints, the last acknowledged write and authenticated HTTP readback of saved create/close results. A failed healthcheck never triggers automatic restore.

## Dashboard behavior

The browser connects directly to the quotes WebSocket. A separate private Socket.IO channel invalidates the owner's open-order list after changes. The dashboard uses the latest bid to calculate profit and requires a fresh positive bid to submit a new order or a first closure. The API assigns opening and closing times. A group closure sends one request per order, so some orders can close while others still need recovery. [Quotes configuration](src/app/features/orders/data/quote-socket.ts)

## Sessions and network configuration

Use `DATABASE_URL` for the application's PostgreSQL connection and `SESSION_SECRET` for session signing. Use `TEST_DATABASE_URL` only for the dedicated local integration database. Supply the two demo passwords to seed/provisioning and the test runner. For Compose, provide `POSTGRES_PASSWORD` separately and URL-encode its value when constructing a connection string. The root `.env.example` lists development, test and production settings.

| Setting                     | Purpose                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `API_PORT`, `PORT`          | NestJS and compiled SSR listening ports, default 3000 and 4000                                                                      |
| `API_ORIGIN`                | Fixed backend origin used by SSR and the same-origin `/api` proxy, default `http://127.0.0.1:3000`                                  |
| `APP_ORIGINS`               | Comma-separated exact frontend origins allowed to submit writes. Local defaults are `http://localhost:4200,http://localhost:4000`   |
| `SESSION_TTL_SECONDS`       | Absolute lifetime from login, default 3600 seconds                                                                                  |
| `LOGIN_MAX_ATTEMPTS`        | Failed login attempts per login and client IP, default 10                                                                           |
| `LOGIN_MAX_ATTEMPTS_PER_IP` | All login requests per client IP, including successful logins. Defaults to 50 or one above the per-login limit, whichever is higher |
| `LOGIN_WINDOW_SECONDS`      | Window for both login limits, default 900 seconds                                                                                   |
| `TRUSTED_PROXIES`           | Proxy addresses or CIDRs trusted by NestJS, default `loopback`. An empty value uses the socket peer                                 |
| `EDGE_TRUSTED_PROXIES`      | Ingress addresses or CIDRs trusted by the SSR proxy. Empty by default                                                               |

The local configuration uses HTTP. Use one scheme throughout `APP_ORIGINS`. The isolated local HTTPS test checks that the API sets `Secure` in HTTPS mode. The session cookie uses `HttpOnly`, `SameSite=Lax` and `Path=/`. PostgreSQL stores an HMAC digest of the opaque cookie value and enforces the same expiry. Reads preserve the original deadline. Sessions survive API restarts with the same database and secret.

The `trading.sid` session cookie is shared by dashboard tabs in a browser profile or context. Use separate profiles or contexts for simultaneous sign-ins to different accounts. Tabs that use the same session can work on orders concurrently. Logout sends the expected user ID so a stale tab cannot log out a newer session for a different user. Browser-only `BroadcastChannel` notifications synchronize login, logout and detected expiry between tabs of the same origin. Messages contain only `{ type: "session-changed" }`; the backend remains authoritative. A receiving tab immediately hides private data, invalidates its context and CSRF cache, cancels old subscriptions, then checks `GET /auth/me` before loading the current owner's orders. Notifications are not rebroadcast. Focus, visibility restoration and back/forward-cache restoration also trigger verification, without polling. If BroadcastChannel is unavailable, HTTP session checks and these resume checks remain active. Separate browser contexts keep independent sessions.

Expose the dashboard and `/api` through the same local proxy. The proxy forwards cookies, `Origin`, `Idempotency-Key`, `X-CSRF-Token`, `X-Expected-Order-Owner` and `X-Expected-Session-Owner` to the configured backend and delivers `Set-Cookie` to the browser. It derives the client address from the connection and trusted proxy, and sets the outgoing `X-Forwarded-For` itself. `TRUSTED_PROXIES` and `EDGE_TRUSTED_PROXIES` must match the connecting proxy addresses; Compose provides exact internal addresses. Both login limits use Express's resulting client IP. Set the total IP budget higher than the per-login limit. Counters are local to each API process and reset on restart.

## HTTP API

Paths below are relative to NestJS. Browser clients prepend `/api`. Private responses and rendered HTML carry `Cache-Control: private, no-store`.

| Endpoint                                               | Contract                                                                                                                                            |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/csrf`                                       | 200 with `{ token, userId }`. A new anonymous session has `userId: null`                                                                            |
| `POST /auth/login`                                     | Accepts `{ login, password }`. Returns 200 with `{ id, login }` and rotates the session. Invalid credentials return 401, excess attempts return 429 |
| `GET /auth/me`                                         | 200 with `{ id, login }` for the current session, otherwise 401                                                                                     |
| `POST /auth/logout`                                    | 204 after deleting the server session and clearing the cookie                                                                                       |
| `GET /instruments`                                     | Public array of `{ symbol, contractType }`                                                                                                          |
| `GET /contract-types`                                  | Public array of `{ contractType, contractSize }`                                                                                                    |
| `GET /orders?status=open`, `GET /orders?status=closed` | 200 with `{ data }` for the signed-in owner. The default status is open                                                                             |
| `POST /orders`                                         | Accepts `{ symbol, side, size, openPrice }`. Returns 201 with the saved order in `{ data }`                                                         |
| `POST /orders/:id/close`                               | Accepts `{ closePrice }`. Returns 201 with the closed order in `{ data }`                                                                           |
| `GET /orders/operations/:key`                          | Replays the owner's saved creation status and body                                                                                                  |
| `GET /orders/:id/close/operations/:key`                | Returns 200 with the owner's saved closure body                                                                                                     |

The Express adapter uses a synchronizer token stored with the PostgreSQL session. Fetch `/auth/csrf` before logging in. Send its token in `X-CSRF-Token` and an allowed `Origin` on every POST, including login and logout. Fetch a fresh token after successful login. An authenticated write with an invalid origin or token returns 403. Login and `/auth/me` expose the fixed deadline in `X-Session-Expires-At` (Unix milliseconds). [CSRF token library](https://github.com/Psifi-Solutions/csrf-sync)

Order sizes and prices are positive JSON numbers. `side` is `BUY` or `SELL`. The returned order contains `id`, `symbol`, `side`, `size`, `openPrice`, `openTime` and `swap`. A closed order adds `closePrice` and `closeTime`. Both time fields are Unix milliseconds.

The server derives ownership from the session. Protected endpoints return 401 for a missing or expired session. A lookup for another owner's order or operation returns 404. Clients may supply `X-Expected-Order-Owner` on order requests or `X-Expected-Session-Owner` on logout to require a matching user ID. A mismatch returns 401.

Order creation and closure each require a UUID `Idempotency-Key`. A transaction commits the reservation, business record and original response together. Reusing the same owner, operation type, key and payload replays that response. A changed payload with the same key returns 409 with `IDEMPOTENCY_KEY_REUSED`. Closing an already closed order with a new key returns 409 with `ORDER_ALREADY_CLOSED`. Two accounts can use the same UUID independently.

## Rendering and recovery

SSR checks the document's session with `/auth/me` at the configured API origin, forwarding only the `trading.sid` cookie and rejecting upstream redirects. A signed-in request loads the owner's open orders and the public reference data before rendering. A missing or expired session renders the sign-in screen. An unavailable API produces an error with a retry action.

The server transfers the public user DTO, session deadline and validated open orders using separate Angular `TransferState` keys. The browser consumes each entry once before its first render. The Angular HTTP Transfer Cache serves the public instruments and contract types during hydration. Successful hydration reuses the startup responses. A failed order load preserves its error through hydration and can be retried. After rendering, the browser opens the quotes socket and authenticates the private orders channel. Its first successful subscription deliberately reads the current open orders once to close the gap since SSR; this is separate from hydration and does not reload the public dictionaries. The dashboard also refreshes after a confirmed write, then recalculates its groups and counters. [Angular SSR and transfer caching](https://angular.dev/guide/ssr)

Pending creations and closures are saved separately by owner in browser `sessionStorage` before their POST. Logging out or reaching expiry clears the dashboard. The same owner can sign back in and confirm or retry using the saved key and price. Switching accounts discards responses belonging to the earlier login. A monotonically increasing auth generation also prevents older identity checks, CSRF responses and HTTP 401 errors from overriding a newer context. Invalidation clears private TransferState snapshots, counters, groups and in-memory pending views; it leaves owner-scoped pending storage intact. A cancelled HTTP request may already have committed on the backend. Pending attempts are never retried as another owner; the original owner can sign in again to confirm or explicitly retry the saved operation. Recovery of older, ownerless records uses a result lookup under the current session and compares the saved snapshot. A missing result retains the attempt for another check.

## Private order notifications

The registered NestJS `OrdersGateway` uses Socket.IO 4 with NestJS 11 packages matching the HTTP API. Its Engine.IO **path is `/api/orders-socket`** (the wire request has a trailing slash); its **namespace is `/orders`**. The client connects through the dashboard's local origin, using only the WebSocket transport. An HTTPS page therefore uses WSS. The quotes WebSocket remains independent.

The Socket.IO namespace middleware completes authentication before admitting a connection. It checks the exact `Origin` against `APP_ORIGINS`, reads the existing HttpOnly session cookie using the shared HTTP session logic, verifies its PostgreSQL row and expiry, and compares `auth.csrfToken` with that session's token. The browser supplies `auth.expectedOwnerId`; a different owner rejects the connection. Cookies and credentials stay outside the URL and application logs. Only the backend joins `user:<id>`; there are no client room commands or socket commands for creating/closing orders.

Namespace `connect_error.data.code` is stable: `UNAUTHENTICATED`, `CSRF_INVALID`, `ORIGIN_FORBIDDEN`, `AUTH_CONTEXT_CHANGED`, `RATE_LIMITED`, or `TRANSPORT_UNAVAILABLE`. The attempt budget also runs before Engine.IO upgrades, including clients that never send namespace authentication; a rejected upgrade appears to browser clients as a transport error, while namespace quota denial carries `RATE_LIMITED`. Authentication denial triggers one automatic re-establishment of `/auth/me` and the current CSRF token. Persistent denial waits for manual retry. Origin denial requires correcting local origin configuration. The page distinguishes connection/reconnection problems from session loss and offers synchronization retry; HTTP order operations remain available during a transport failure.

Server event `orders.changed` has this versioned invalidation contract:

```json
{
  "schemaVersion": 1,
  "eventId": "3ca6f474-0360-486e-a5d5-51c5d903ed91",
  "occurredAt": "2026-11-26T12:00:00.000Z"
}
```

The browser validates the version, UUID and timestamp and retains at most 256 event IDs for deduplication. The payload means “your list may have changed; fetch its current state.” It contains no order snapshot, pending operation, session identifier, CSRF token or idempotency key. Writes and operation recovery still use the existing authenticated, CSRF-protected, idempotent HTTP endpoints. Receiving a notification never confirms or discards an uncertain pending write.

`OrdersChangesService` separates persistence from transport. Creation and closure publish only after the database transaction successfully commits a new change. Rollbacks and idempotency replays do not publish. Delivery runs outside the transaction; a publication exception cannot change a committed HTTP result into failure. The gateway validates each receiving session in PostgreSQL immediately before sending private events to that owner's sockets.

One root Angular channel serves the active browser application. It starts after the transferred initial state is consumed. A shared coordinator merges notifications, successful own POSTs, reconnects, focus/visibility restoration, manual retries and periodic checks into `GET /orders?status=open`, bypassing TransferState and HTTP transfer caching. The first hint opens a fixed 40 ms coalescing window; subsequent hints do not postpone its deadline, so a continuous event stream cannot starve reads. A change during an active read marks the coordinator dirty, causing another controlled read after completion; reads are serialized and version/context guards reject stale results. Hints use a single dirty flag rather than an event queue. Public dictionary hydration keeps its existing transfer cache.

After failed initialization, subscription, periodic, resume and manual hints retry the full validated initialization through the same coordinator, including instruments and contract types. Recovery bypasses both the private TransferState snapshot and public HTTP transfer caches. The dashboard becomes ready only after all required data succeeds. A failed read does not itself schedule retries; only a new hint (or a dirty flag already set during the read) schedules further work. HTTP 401 retains the existing session-loss handling. Pending write confirmation and storage remain independent of synchronization.

Reconnect uses exponential delays with jitter (initial 1 second, maximum 30 seconds). Every successful subscription, including the first, schedules a current-state read. Visible views also check every **60 seconds**, repairing missed notifications even when the connection stays open. This single timer belongs to the confirmed HTTP user context and survives transport outages and persistent WebSocket authentication denial. Revalidating HTTP identity stops the old context; a confirmed session starts a new context's timer even if WebSocket authentication fails again. Reconnects do not add periodic timers or reset their deadlines. Session loss, logout, account changes, the final subscriber's release and service destruction stop the context's checks. Configure `ORDERS_SYNC_CONFIG` in Angular dependency injection to change `checkIntervalMs`, `coalesceMs`, `retryInitialMs` and `retryMaxMs`. Hidden tabs skip periodic reads and check when visible again. Network tests expect the intentional post-subscription CSRF/read in addition to the SSR data reuse.

The backend binds active sockets to their server session. Expiry disconnects them at the absolute deadline. Logout or login rotation closes the previous session's sockets after the session change commits. Administrative revocation directly in PostgreSQL is detected on the next pre-delivery check or periodic session check (default 15 seconds). Forced session termination emits `orders.session-ended` with `{ "code": "UNAUTHENTICATED" }` before disconnecting. If that signal arrives during the browser's own login/logout request, session revalidation waits for its HTTP result; it cannot cancel the request or its cross-tab broadcast. BroadcastChannel remains an auxiliary hint. Account changes invalidate old callbacks, release sockets/listeners/timers and preserve pending storage under its original owner. Destroying the dashboard's final channel subscriber or the application releases its resources. SSR creates no sockets or retry timers and keeps private state per request.

| API setting                             | Default | Purpose                                                             |
| --------------------------------------- | ------- | ------------------------------------------------------------------- |
| `ORDERS_WS_MAX_MESSAGE_BYTES`           | 4096    | Maximum incoming Socket.IO message size                             |
| `ORDERS_WS_MAX_ATTEMPTS`                | 30      | Connection admission attempts per trusted client address and window |
| `ORDERS_WS_ATTEMPT_WINDOW_SECONDS`      | 60      | Attempt limiter window; at most 10,000 address buckets              |
| `ORDERS_WS_MAX_CONNECTIONS_PER_SESSION` | 20      | Active connections for one server session                           |
| `ORDERS_WS_SESSION_CHECK_SECONDS`       | 15      | Background PostgreSQL session revalidation interval                 |

All values must be positive integers. Attempt counters and socket bindings are local to the API process. Set proxy trust precisely so untrusted forwarding headers cannot choose a rate-limit identity.

### WebSocket proxy

The compiled SSR server handles HTTP upgrade separately from REST. [Upgrade proxy](src/orders-upgrade.server.ts) preserves `/api/orders-socket/`, forwards the session cookie, Origin and WebSocket headers, replaces forwarding headers according to `EDGE_TRUSTED_PROXIES`, and tunnels the upgraded connection to `API_ORIGIN`. The ordinary REST proxy continues removing `/api`. Angular's development server uses [proxy.conf.cjs](proxy.conf.cjs) with `ws: true` and the same path and target. Namespace `/orders` is carried by the Socket.IO protocol, not by rewriting the HTTP path.

The local Caddy route handles WebSocket upgrades before the general REST route. Both browser HTTP and Socket.IO use the same localhost origin. Keep the proxy timeout longer than the Socket.IO heartbeat interval plus timeout.

Delivery is best effort and scoped to a **single API instance**. There is no durable event log, outbox, acknowledgement or cross-instance adapter. A process crash between commit and publication, dropped event or disconnected client may miss an event. PostgreSQL stays authoritative; subscription, resume, periodic and manual reads repair the view. Inactive tabs refresh when resumed. Multiple API instances would need shared publication/session revocation infrastructure and a reviewed rate-limit store.

## Verification

Set `TEST_DATABASE_URL` to the dedicated local `trading_orders_test` database. With PostgreSQL running and the demo passwords configured, run `npm run db:generate` and `npm run db:test:setup`. Setup creates the database if needed, applies migrations and replaces its fixture snapshot. Install the Playwright browser once with `npx playwright install chromium`. Run database-backed suites sequentially. [Integration database setup](api/prisma/README.md#dedicated-integration-database)

```bash
npm test -- --watch=false
npm run test:api
npm run test:e2e
npm run db:test:verify
npm run test:db
npm run build
npm run build:api
npm run db:typecheck
npm run lint
npm run format:check
```

Playwright starts its own API on port 3100 by default and its own production SSR server on port 4000. Keep both ports free or set `E2E_API_PORT` to move the test API. Browser tests check anonymous SSR, concurrent SSR for different accounts in separate browser contexts, hydration, recovery and concurrent writes. Shared-session tests use two pages in one BrowserContext and cover automatic logout/account-change synchronization without reload, delayed responses, pending recovery and backend revocation. A separate test API verifies session-secret and password rotation with a temporary test-only user. The standalone SQL fixture and constraint tests use the separate `trading_orders` database. Configure its connection before running `test:db`. [SQL tests and examples](db/README.md#repeatable-database-tests)

`api/test/orders.gateway.test.mjs` exercises the actual gateway, HTTP writes and PostgreSQL: admission boundaries, owner isolation, commit/rollback/replay, expiry, revocation, a concurrent logout/handshake, message and connection limits, trusted forwarding and publication failure. `e2e/orders-sync.spec.ts` covers shared tabs, independent sessions for the same account, separate accounts, reconnect, lost notifications repaired by focus or the real 60-second check, account replacement and pending POST preservation. These flows use the real API and gateway. Older HTTP recovery tests selectively drop notification frames to preserve their controlled failure scenarios. The E2E API's attempt limit is raised to 500 for the sequential suite; local stack defaults remain 30.

## Secret storage

Keep local credentials in the ignored `.env`. Commit only placeholder values in `.env.example`. Keep separate credentials for native development, tests and the local container stack. The HTTP demo explicitly uses development cookie mode; HTTPS tests retain strict production-mode validation. Give SSR its fixed `API_ORIGIN`. Keep server credentials out of Angular build settings, screenshots and reports. Disable verbose Prisma driver diagnostics when collecting logs to share.

Generate a separate random session secret for each local environment. This command writes a new value to an ignored file without printing it or overwriting a previous file:

```bash
node -e "require('node:fs').writeFileSync('.env.session-secret', 'SESSION_SECRET=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })"
```

Copy the value into your local configuration, then remove the temporary file. Restrict access to local secret files on shared machines.

## Responding to a secret disclosure

Treat a credential included in a shared archive, commit or log as disclosed. Withdraw the artifact and restrict access while you rotate or revoke affected credentials. Replace an exposed `SESSION_SECRET` to invalidate existing sessions. Rotate affected PostgreSQL credentials and update each local environment's connection configuration. Reset affected demo-account passwords using `npm run db:users` against the intended database. This updates existing hashes without changing user IDs, orders, ownership, closures or idempotency history; missing demo accounts are created without moving another owner's data. Do not seed or reset an existing development database during rotation. Changing a password in `.env` alone does not change PostgreSQL role passwords or application password hashes. Revoke affected API keys or tokens with their issuer and review recent usage. Obtain authorization before rotating external, shared or production credentials.

For local rotation, generate at least 32 cryptographically random bytes for `SESSION_SECRET`, generate new independent database and demo passwords, change the actual PostgreSQL role passwords and update the matching URL-encoded connection strings. `POSTGRES_PASSWORD` configures the local Compose server; a separate portable server can use a different password in `DATABASE_URL`. Update `TEST_DATABASE_URL` for its own server and provision its demo hashes with the current test configuration. Restart API processes with the new configuration and revoke old rows in `sessions` in each affected local database, including anonymous sessions. The new session secret makes old cookie digests unverifiable even if a row remains. Verify new logins and database connections, rejection of previous passwords and cookies, and preservation of business data. Keep the generated values only in the ignored local configuration or a secret manager.

Coordinate Git history cleanup with repository maintainers if an exposed value is present in a commit. Rotation is required even if the leaked value is removed from the file or archive.
