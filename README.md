# Trading Orders Dashboard

An Angular 22.2.1 dashboard with server-side rendering and hydration. Each account sees its open trading orders grouped by symbol. The browser receives live quotes over WebSocket. NestJS and PostgreSQL persist sessions, orders and their operation history.

## Getting started

Use Node.js 24 LTS (24.15 or later), npm and PostgreSQL. Run commands from the repository root. On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

1. Run `npm ci` and copy `.env.example` to the ignored `.env`.
2. Start PostgreSQL and create `trading_orders_prisma_dev` if it is missing. Set `DATABASE_URL` to that database with your URL-encoded credentials. With Docker, set `POSTGRES_PASSWORD` before starting Compose and use the host port configured by `POSTGRES_PORT`. [Prisma database setup](api/prisma/README.md#create-a-separate-database)
3. Set `DEMO_A_PASSWORD` and `DEMO_B_PASSWORD` for logins **demo-a** and **demo-b**. Generate a stable `SESSION_SECRET` as described under [Secret storage](#secret-storage).
4. Run `npm run db:generate` and `npm run db:migrate`. Run `npm run db:seed` to load the reference fixtures into a new database. Seeding replaces reference data and orders, including their closures and operation history. When upgrading an existing database, run `npm run db:users` after migration to set the demo passwords and preserve trading history. Both commands hash the configured passwords with Argon2id and revoke existing demo sessions.
5. Run `npm run start:api` in one terminal and `npm start` in another. Open `http://localhost:4200` and sign in. To run the compiled SSR application, keep the API running, run `npm run build` followed by `npm run serve:ssr:trading-orders-dashboard`, and open `http://localhost:4000`.

The reference seed gives demo-a 213 open orders and demo-b an empty list. The ownership migration assigns pre-existing orders and their history to demo-a. The Compose service also initializes a standalone `trading_orders` database for the SQL examples. [Standalone SQL guide](db/README.md)

### Starting portable PostgreSQL on Windows

After restarting Windows, run these commands from the repository root:

```powershell
npm.cmd run db:start
npm.cmd run start:api
```

`db:start` uses the port from `DATABASE_URL` in `.env` and waits for PostgreSQL to accept connections on `127.0.0.1`. It uses the existing cluster in `tmp/postgresql/data` and exits successfully if PostgreSQL is already accepting connections on that port. The test database can use a different port via `TEST_DATABASE_URL`.

Prisma error `P1001` means Prisma cannot reach the configured PostgreSQL server. Check the host and port in `DATABASE_URL` and whether PostgreSQL is listening. If `db:start` fails to launch the portable server, check `tmp/postgresql/native-<port>.log`. [Portable PostgreSQL setup](db/README.md#windows-without-docker)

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

The local configuration uses HTTP. Use one scheme throughout `APP_ORIGINS`. For HTTPS deployments, list the HTTPS origins and add the deployment hostname to the Angular SSR allowlist in `angular.json`. The API sets `Secure` in HTTPS mode. The session cookie uses `HttpOnly`, `SameSite=Lax` and `Path=/`. PostgreSQL stores an HMAC digest of the opaque cookie value and enforces the same expiry. Reads preserve the original deadline. Sessions survive API restarts with the same database and secret.

The `trading.sid` session cookie is shared by dashboard tabs in a browser profile or context. Use separate profiles or contexts for simultaneous sign-ins to different accounts. Tabs that use the same session can work on orders concurrently. Logout sends the expected user ID so a stale tab cannot log out a newer session for a different user. Browser-only `BroadcastChannel` notifications synchronize login, logout and detected expiry between tabs of the same origin. Messages contain only `{ type: "session-changed" }`; the backend remains authoritative. A receiving tab immediately hides private data, invalidates its context and CSRF cache, cancels old subscriptions, then checks `GET /auth/me` before loading the current owner's orders. Notifications are not rebroadcast. Focus, visibility restoration and back/forward-cache restoration also trigger verification, without polling. If BroadcastChannel is unavailable, HTTP session checks and these resume checks remain active. Separate browser contexts keep independent sessions.

Expose the dashboard and `/api` through the same host. The proxy forwards cookies, `Origin`, `Idempotency-Key`, `X-CSRF-Token`, `X-Expected-Order-Owner` and `X-Expected-Session-Owner` to the configured backend and delivers `Set-Cookie` to the browser. It derives the client address from the connection and trusted ingress, and sets the outgoing `X-Forwarded-For` itself. Set `TRUSTED_PROXIES` to the actual addresses or CIDRs of proxies connecting to the API. Set `EDGE_TRUSTED_PROXIES` to the actual ingress addresses or CIDRs connecting to SSR. Restrict direct access to the API and configure the public ingress to replace client-supplied forwarding headers. Both login limits use Express's resulting client IP. Set the total IP budget higher than the per-login limit. Counters are local to each API process and reset on restart. Replicas enforce independent budgets unless they share a rate limit store.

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

The registered NestJS `OrdersGateway` uses Socket.IO 4 with NestJS 11 packages matching the HTTP API. Its Engine.IO **path is `/api/orders-socket`** (the wire request has a trailing slash); its **namespace is `/orders`**. The client connects through the dashboard's public origin, using only the WebSocket transport. An HTTPS page therefore uses WSS. The quotes WebSocket remains independent.

The Socket.IO namespace middleware completes authentication before admitting a connection. It checks the exact `Origin` against `APP_ORIGINS`, reads the existing HttpOnly session cookie using the shared HTTP session logic, verifies its PostgreSQL row and expiry, and compares `auth.csrfToken` with that session's token. The browser supplies `auth.expectedOwnerId`; a different owner rejects the connection. Cookies and credentials stay outside the URL and application logs. Only the backend joins `user:<id>`; there are no client room commands or socket commands for creating/closing orders.

Namespace `connect_error.data.code` is stable: `UNAUTHENTICATED`, `CSRF_INVALID`, `ORIGIN_FORBIDDEN`, `AUTH_CONTEXT_CHANGED`, `RATE_LIMITED`, or `TRANSPORT_UNAVAILABLE`. The attempt budget also runs before Engine.IO upgrades, including clients that never send namespace authentication; a rejected upgrade appears to browser clients as a transport error, while namespace quota denial carries `RATE_LIMITED`. Authentication denial triggers one automatic re-establishment of `/auth/me` and the current CSRF token. Persistent denial waits for manual retry. Origin denial requires correcting deployment configuration. The page distinguishes connection/reconnection problems from session loss and offers synchronization retry; HTTP order operations remain available during a transport failure.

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

If an ingress terminates TLS, allow WebSocket upgrades and preserve Origin/cookies. For nginx, the socket location can route directly to the single NestJS instance (HTTP REST routes retain their existing proxy):

```nginx
location /api/orders-socket/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header Origin $http_origin;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 75s;
}
```

Use the exact HTTPS public origin in `APP_ORIGINS`, trust the actual ingress address in `TRUSTED_PROXIES`, and restrict direct API access. The timeout must exceed the Socket.IO heartbeat interval plus timeout. [Socket.IO proxy guidance](https://socket.io/docs/v4/reverse-proxy/), [connection middleware](https://socket.io/docs/v4/middlewares/)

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

`api/test/orders.gateway.test.mjs` exercises the actual gateway, HTTP writes and PostgreSQL: admission boundaries, owner isolation, commit/rollback/replay, expiry, revocation, a concurrent logout/handshake, message and connection limits, trusted forwarding and publication failure. `e2e/orders-sync.spec.ts` covers shared tabs, independent sessions for the same account, separate accounts, reconnect, lost notifications repaired by focus or the real 60-second check, account replacement and pending POST preservation. These flows use the real API and gateway. Older HTTP recovery tests selectively drop notification frames to preserve their controlled failure scenarios. The E2E API's attempt limit is raised to 500 for the sequential suite; deployment defaults remain 30.

## Secret storage

Keep local credentials in the ignored `.env`. Commit only placeholder values in `.env.example`. Use a secret manager or the deployment environment to inject production credentials. Keep separate credentials for development, tests and production. Run the API with `NODE_ENV=production` and inject `DATABASE_URL`, `SESSION_SECRET` and HTTPS `APP_ORIGINS`. Give SSR its fixed `API_ORIGIN`. Keep server credentials out of Angular build settings, screenshots and reports. Disable verbose Prisma driver diagnostics when collecting logs to share.

Generate a separate random session secret for each deployment. This command writes a new value to an ignored file without printing it or overwriting a previous file:

```bash
node -e "require('node:fs').writeFileSync('.env.session-secret', 'SESSION_SECRET=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })"
```

Copy the value into your local configuration or secret manager, then remove the temporary file. Restrict access to local secret files on shared machines.

## Responding to a secret disclosure

Treat a credential included in a shared archive, commit or log as disclosed. Withdraw the artifact and restrict access while you rotate or revoke affected credentials. Replace an exposed `SESSION_SECRET` to invalidate existing sessions. Rotate affected PostgreSQL credentials and update each deployment's connection configuration. Reset affected demo-account passwords using `npm run db:users` against the intended database. This updates existing hashes without changing user IDs, orders, ownership, closures or idempotency history; missing demo accounts are created without moving another owner's data. Do not seed or reset an existing development database during rotation. Changing a password in `.env` alone does not change PostgreSQL role passwords or application password hashes. Revoke affected API keys or tokens with their issuer and review recent usage. Obtain authorization before rotating external, shared or production credentials.

For local rotation, generate at least 32 cryptographically random bytes for `SESSION_SECRET`, generate new independent database and demo passwords, change the actual PostgreSQL role passwords and update the matching URL-encoded connection strings. `POSTGRES_PASSWORD` configures the local Compose server; a separate portable server can use a different password in `DATABASE_URL`. Update `TEST_DATABASE_URL` for its own server and provision its demo hashes with the current test configuration. Restart API processes with the new configuration and revoke old rows in `sessions` in each affected local database, including anonymous sessions. The new session secret makes old cookie digests unverifiable even if a row remains. Verify new logins and database connections, rejection of previous passwords and cookies, and preservation of business data. Keep the generated values only in the ignored local configuration or a secret manager.

Coordinate Git history cleanup with repository maintainers if an exposed value is present in a commit. Rotation is required even if the leaked value is removed from the file or archive.
