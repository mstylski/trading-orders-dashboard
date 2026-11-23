# Trading Orders Dashboard

An Angular 22.2.1 application with server-side rendering (SSR) for viewing orders grouped by symbol. It shows position profits based on WebSocket quotes, saves order creation and closure through NestJS to PostgreSQL, and supports light, dark, or system themes.

## Getting started

Node.js 24 LTS (at least 24.15.0) and npm are required. Run all commands from the repository root unless noted otherwise. Install the dependencies:

```bash
npm ci
```

On Windows, use `npm.cmd` instead of `npm` if PowerShell blocks the `npm.ps1` launcher.

Start PostgreSQL, create `trading_orders_prisma_dev` and set `DATABASE_URL` in the ignored root `.env`. For first-time setup, apply the migrations and load the development snapshot. [Prisma setup for Compose and native PostgreSQL](api/prisma/README.md#create-a-separate-database)

```bash
npm run db:generate
npm run db:migrate
npm run db:seed
npm run db:verify
```

For an existing Prisma database, run `npm run db:migrate` before starting the API to apply pending migrations and preserve existing orders. Use `npm run db:seed` for an intentional reset. It restores the fixture data and removes added orders, closures and operation history. `db:verify` compares against that exact fixture snapshot, so it reports a mismatch after an order has been created or closed. [Prisma commands and migration history](api/prisma/README.md#generate-migrate-and-seed)

Start the local NestJS API and leave it running:

```bash
npm run start:api
```

In another terminal, start the dashboard:

```bash
npm start
```

The development application is available at `http://localhost:4200/`. For the production SSR server, keep the API running, then build and run:

```bash
npm run build
npm run serve:ssr:trading-orders-dashboard
```

The API listens at `http://localhost:3000/` by default (`API_PORT` changes the port). The production SSR server listens at `http://localhost:4000/` by default (`PORT` changes the port). The browser needs access to the GeekSoft WebSocket endpoint for live quotes.

## HTTP API

The GET endpoints read PostgreSQL through Prisma. The counts below describe the seeded development snapshot; the endpoints return current database records.

| Endpoint                                | Data source                | Response                                                             |
| --------------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| `GET /instruments`                      | PostgreSQL via Prisma      | 108 `{ symbol, contractType }` records ordered by symbol             |
| `GET /orders`                           | PostgreSQL via Prisma      | HTTP 200 with `{ data }` filtered by `status`, without pagination    |
| `POST /orders`                          | PostgreSQL via Prisma      | HTTP 201 with `{ data: Order }` containing the saved order           |
| `GET /orders/operations/:key`           | Operation registry         | Saved HTTP status and original `{ data: Order }` for a UUID          |
| `POST /orders/:id/close`                | PostgreSQL via Prisma      | HTTP 201 with `{ data: ClosedOrder }`                                |
| `GET /orders/:id/close/operations/:key` | Closure operation registry | HTTP 200 with the original `{ data: ClosedOrder }`                   |
| `GET /contract-types`                   | PostgreSQL via Prisma      | 6 `{ contractType, contractSize }` records ordered by `contractType` |

`GET /orders` accepts an optional, case-insensitive `status` query parameter. Omitting it or passing `status=open` returns orders without a closure. `status=closed` returns orders with their saved `closePrice` and `closeTime`. Invalid or repeated values return HTTP 400. The reference snapshot contains 213 open orders and zero closed orders.

The backend puts added orders first, with newer generated IDs before older ones, while preserving the original seed order behind them. It sorts by internal `display_order ASC NULLS FIRST, id DESC`; `display_order` is not returned in JSON. Angular preserves this order when grouping, so the newest order's symbol group appears first and that order is the first member of its group. The same order applies after a page reload and during SSR.

### Closing an order

In the dashboard, use the × button on an order row to close that order, or the × button on a symbol group to close its open orders. A new closure requires a fresh, positive bid quote for the symbol. Closing a group sends a separate request with its own key and transaction for each order, so some orders can close even if others in the group fail.

`POST /orders/:id/close` requires a UUID `Idempotency-Key` and accepts exactly `{ "closePrice": 68000.25 }`. The route ID must be a positive safe integer. Leading zeroes normalize to the same ID. The price must be a finite positive JSON number. Numeric strings, extra fields (including client `closeTime`) and missing or invalid keys return HTTP 400. A missing order returns HTTP 404.

The first successful close returns HTTP 201 and `{ data: ClosedOrder }`. `ClosedOrder` retains all seven original order fields and adds `closePrice` and backend-assigned `closeTime` as Unix milliseconds. The entire volume closes at once. Opening details remain the history of creation. Opening and closing prices are frontend quote snapshots for this simulation.

`OrderClosure.orderId` is both the primary key and a foreign key to `Order`. The API derives order status from the presence of a closure. When two browser tabs submit different keys for the same order, PostgreSQL allows one closure to commit and the other request receives HTTP 409 with `code: "ORDER_ALREADY_CLOSED"`.

Closure operations use the separate `POST /orders/:id/close` scope and hash normalized `orderId` and `closePrice`. Key reservation, closure insertion and recording the successful response share one transaction. The same key and data replay the original 201 response, price and time, including after a server restart. A changed order or price with the same close key returns 409 `IDEMPOTENCY_KEY_REUSED`. Replay is checked before an already-closed conflict. Failure before commit leaves neither a closure nor a reserved key.

Angular saves each pending close's order ID, UUID and original price before sending the request in browser-only `sessionStorage` under `trading-orders.pending-closures.v1`. After a reload in the same tab, **Sprawdź wynik zamknięcia** reads `GET /orders/:id/close/operations/:key` and **Ponów zamknięcie** resends the saved price and key without requiring another quote. Lookup returns HTTP 200 with the saved response, HTTP 400 for invalid parameters, or HTTP 404 when the key has no recorded result for that order. An unsuccessful lookup, a timeout, a network error or a server failure keeps the attempt available for recovery, even if the order has disappeared from the open list.

After a confirmed closure or `ORDER_ALREADY_CLOSED`, Angular refreshes `GET /orders?status=open` and recomputes groups and counters from the applied list. The view is synchronized when that list no longer contains the order ID. A success notification requires confirmation of the dashboard's own operation. If the refresh fails or the row is still present, **Odśwież listę zleceń** fetches the open list again. A group closure triggers one refresh for its confirmed closures and keeps each unresolved attempt available for recovery.

### Creating an order

`POST /orders` requires an `Idempotency-Key` header containing a UUID and accepts exactly these required fields:

```json
{ "symbol": "BTCUSD", "side": "BUY", "size": 1.5, "openPrice": 67250.25 }
```

The global NestJS `ValidationPipe` validates the DTO at runtime: `symbol` must be nonblank text, `side` must be `BUY` or `SELL`, and `size` and `openPrice` must be finite numbers greater than zero. Numeric strings are rejected. Extra fields, including `id`, `openTime` and `swap`, return 400 without saving an order. An unknown instrument returns 404. Errors follow NestJS's `{ statusCode, message, error }` format, with a message array for DTO validation and a string for other HTTP errors. Unexpected database failures return the generic 500 described below.

The database generates the ID from a sequence. During creation inside the transaction, the API assigns `openTime` using `new Date()` from the backend clock, with millisecond precision, and sets swap to zero. The response is `{ data: { id, symbol, side, size, openPrice, openTime, swap } }`, using the same checked mapping as GET. Replays return the recorded response, including the original ID and opening time, rather than generating a new timestamp.

The durable operation registry stores the `POST /orders` scope, UUID, SHA-256 hash of the normalized DTO, HTTP status and successful response body. Reserving the key, inserting the order and saving the response happen in one PostgreSQL transaction. A unique constraint on scope and key resolves concurrent submissions. Repeating the same operation returns its original HTTP 201 and body, including the same `order.id`, even after restarting NestJS. Reusing a key with different data returns HTTP 409 with `code: "IDEMPOTENCY_KEY_REUSED"`; a missing or invalid key returns 400. Different keys represent separate operations even when their data matches. There is no automatic expiry. After authentication is introduced, the backend must include the authenticated user in the operation scope.

Angular captures the UUID and a copy of the payload, including the original quoted price, once per operation. It preserves an uncertain operation after a timeout, network error or server failure and stores it in browser-only `sessionStorage` so it can be retried after a reload. A retry uses the same key and exact payload. An explicitly new order receives a new key. The form prevents concurrent submissions. A saved HTTP 201 confirms creation, and a successful `GET /orders?status=open` completes synchronization even when another client has already closed the order. The table shows the current open list.

The form has no opening-time field. Angular sends only the symbol, side, volume and captured quote; the backend supplies the opening time. The request hash covers exactly these four fields in a fixed order.

Closing or cancelling the form preserves an uncertain operation. Reopening it or reloading the page restores its locked fields and offers **Ponów potwierdzenie**, which sends the original four-field snapshot and UUID without requiring a fresh quote. This also works for small volumes such as `0.0000001`, without rounding. Resolve the pending operation before starting another order; a confirmed operation releases the form for a new UUID.

### Resolving an operation from the previous version

The previous request format included a client-supplied `openTime`. A valid five-field pending snapshot under `trading-orders.pending-order.v1` is retained with its original UUID and full payload. Closing the panel or reloading does not remove it. New orders remain blocked until the earlier operation is resolved; the application does not strip its time, replace its key or change the old registry hash.

Choose **Sprawdź wynik zlecenia** to read `GET /orders/operations/:key`. For a completed operation, this read-only endpoint returns the original stored status (201) and body, including its original `order.id` and `openTime`. The page clears the pending snapshot after successfully refreshing `GET /orders?status=open`. Invalid UUIDs return 400. A missing result returns 404 and leaves the pending operation intact because the older request may still be in flight. Connection failures likewise retain the pending snapshot, allowing another result check.

For manual investigation, copy the UUID shown in the panel and query the same environment's registry using an existing database connection:

```sql
SELECT scope, key, request_hash, status_code, order_id, response_body
FROM public.order_creations
WHERE scope = 'POST /orders' AND key = '<original-uuid>'::uuid;
```

A completed row identifies the original order and response; use **Sprawdź wynik zlecenia** to confirm it in the browser. If no row is visible, first establish that the original request/transaction has finished and verify its outcome with the operator. Do not submit the old payload to the new POST, remove `openTime` and retry it, or create a replacement under a new UUID while the outcome is uncertain. The current POST contract continues to reject client-supplied `openTime` and `id`; old successful hashes and response bodies remain unchanged.

Contract sizes and order decimal fields, including closing prices, are returned as finite JSON numbers, converted from Prisma `Decimal`. Conversion must preserve the original decimal value when the number is serialized back to text. Order IDs are converted from `BigInt` only within JavaScript's safe integer range; opening and closing times are Unix milliseconds. Database failures, overflow, underflow to zero and precision loss return a generic HTTP 500. Database-backed endpoints do not fall back to JSON fixtures. See [Prisma data access](api/prisma/README.md#nestjs-data-access) for exact order mapping and SQL inspection.

All three JSON files in `api/data` are required for the database seed, snapshot verification and tests. They provide reference data for those tools; the HTTP endpoints use PostgreSQL.

For the API, seed and verification scripts, the shared Prisma client sets each connection's timezone to UTC, limits connection and pool checkout waits to **1,000 ms**, and limits each SQL statement to **2,000 ms** including lock waits. Angular's HTTP requests have a separate 5,000 ms timeout. [Prisma data access](api/prisma/README.md#nestjs-data-access)

`npm run build:api` generates the Prisma client, compiles the backend and client into `dist/api`, and copies its JSON reference files into `dist/api/data` for database tools. The HTTP endpoints do not read those files. The compiled artifact can run from another working directory without the source `api/data` folder. Node dependencies and `DATABASE_URL` are required at runtime. The local `.env` is loaded from the launch working directory; when launching elsewhere, supply `DATABASE_URL` through the environment. For example, with that variable already set, run from the project root:

```bash
npm run build:api
cd dist
node api/main.js
```

The API base URL is configured in `src/app/features/orders/data/orders-data.config.ts` for both SSR and the browser. Rebuild the dashboard after changing it. Angular HTTP transfer cache carries the SSR responses into hydration.

The SSR host allowlist in `angular.json` currently includes `localhost` and `127.0.0.1`. Add the deployment hostname before serving the application on another host.

## PostgreSQL

The repository includes a PostgreSQL 18.6 setup for SQL practice and Prisma ORM 7 for the backend data model. PostgreSQL is required for HTTP reads, order creation and closure, and the dashboard's initial data load; Docker is optional.

The schema and scripts live in `api/prisma`, with configuration in the root `prisma.config.ts`. The local API uses `trading_orders_prisma_dev` through `DATABASE_URL`. HTTP and Playwright tests use `trading_orders_test` through `TEST_DATABASE_URL`. The Compose SQL examples use `trading_orders`. Keep credentials in the ignored root `.env`. [Database setup and migration commands](api/prisma/README.md)

With Docker Desktop running in Linux containers mode, copy `.env.example` to `.env` if needed and supply a nonempty `POSTGRES_PASSWORD` in that file or in the shell environment before starting Compose.

```bash
docker compose up -d --wait
npm run test:db -- --docker
docker compose exec postgres psql -X -U trading -d trading_orders
```

Initialization creates `contract_types`, `instruments`, and `orders` with primary and foreign keys, then loads all 6 contract types, 108 instruments, and 213 orders from a SQL snapshot of `api/data`. See [the database guide](db/README.md) for the model, JOIN and GROUP BY queries, constraint verification, and a Windows setup without Docker.

Compose exposes PostgreSQL at `127.0.0.1:5432`, with database `trading_orders`, user `trading`, and the password configured above. Set `POSTGRES_PORT` to change the host port. The `postgres_data` volume preserves data across stops; initialization scripts run only when the data directory is empty, so editing them does not update an existing database. Prisma migrations manage the separate `trading_orders_prisma_dev` database; see [Prisma migrations](db/README.md#prisma-migrations).

## Verifying the project

Set `TEST_DATABASE_URL` in the ignored `.env` to the local `trading_orders_test` database, using URL-encoded credentials as in `DATABASE_URL`. Prepare the test database on first use or when you intend to restore its fixture data. [Integration database permissions and setup](api/prisma/README.md#dedicated-integration-database)

```bash
npm run db:generate
npm run db:test:setup
```

`db:test:setup` creates the test database if missing, applies migrations, replaces its data through the seed, and verifies it. For routine checks after setup, run:

```bash
npm run db:typecheck
npm run format:check
npm run lint
npm run db:test:verify
npm run test:api
npm test -- --watch=false
npm run build
npm run db:test:verify
```

Angular tests use mocked HTTP and WebSocket responses to check individual and group closure, pending operation recovery, and refresh after another client closes an order. `test:api` builds the backend and starts NestJS on free local ports against `TEST_DATABASE_URL`. It checks creation and closure persistence, GET readback, validation, missing records, response formats, ordering, Decimal/time conversion, failures and timeouts. Closure tests cover same-key replay, changed price or order, different-key conflicts, concurrent attempts, transaction rollback, replay after NestJS restart, and database foreign-key/unique constraints. Temporary rows are removed in `finally`; the lock test releases its exclusive lock. The shared guard accepts only PostgreSQL on a loopback host (`localhost`, `127.0.0.1` or `::1`) with database `trading_orders_test`, rejecting connection query overrides before connecting without displaying credentials. Tests run serially and do not reset, migrate or reseed data. Avoid concurrent seed, API and E2E suites; run `db:test:verify` before and afterwards to confirm cleanup, including empty closure and operation tables.

### Playwright E2E: SSR and hydration

Install the Chromium browser once after `npm ci`:

```bash
npx playwright install chromium
```

Start PostgreSQL and prepare `TEST_DATABASE_URL` with `npm run db:test:setup`. Ports 3000 and 4000 must be free: the suite first runs `db:test:verify`, builds the backend and production dashboard, starts its own real NestJS and Angular SSR servers using the test database, and stops those servers afterwards. It does not reuse an existing API or dashboard process.

Run twice against the same seed, without reseeding between runs:

```bash
npm run lint:e2e
npm run db:test:verify
npm run test:e2e
npm run db:test:verify
npm run test:e2e
npm run db:test:verify
```

Each E2E run executes the full fixture comparison **before and after** the tests, including after a failed browser assertion. The suite fails if any of the **6 contract types, 108 instruments or 213 orders** differ from the snapshot or if the closure and operation tables contain records. Browser tests check persistence after reload, open-order counts and symbol grouping, a real API rejection, and recovery after lost creation or closure responses using the original key and price. Closure recovery covers POST retry and result lookup, including a missing lookup that leaves the operation pending. A separate scenario replays a saved creation response after another client has closed the order and verifies that it stays out of the open list. Write scenarios clean up their own records, and the verification hooks only read from the database.

A separate API test uses Playwright's `request` fixture to check HTTP 200 and record counts for `/orders` (213), `/instruments` (108) and `/contract-types` (6). These requests run outside the browser context and are not counted as hydration duplicates.

The read-only browser scenario checks HTTP 200, the visible counters (213 open orders and 108 groups), 108 rendered group rows and the BTCUSD group in the original SSR response body. It opens and cancels the deferred form, checks focus restoration and expands BTCUSD to show order 1203384. Request observation starts before navigation and verifies that hydration reuses the SSR responses for open orders, instruments and contract types. Hydration errors, uncaught browser errors, browser GETs for closed orders and writes fail the test. The save scenarios use deterministic browser quotes and real POST requests to check success, persistence after reload and error handling. A confirmed closure appears in a dismissible snackbar, and browser tests check that closed orders stay out of the page and SSR view.

View the HTML report with `npx playwright show-report`. Failure traces and screenshots are saved in the ignored `test-results/`; the HTML report is in the ignored `playwright-report/`. Check E2E TypeScript and lint rules with `npm run lint:e2e`. For browser-test iterations after a successful build, `npx playwright test` skips rebuilding; `npm run test:e2e` always rebuilds both applications.

Database tests require a separately started and initialized PostgreSQL server: `npm run test:db -- --docker` uses Compose, while `npm run test:db` uses `psql` from `PATH` (or the `PSQL` executable path) and the `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` connection variables. They run transactional constraint checks and compare all SQL records against the JSON fixtures, including exact decimals and millisecond timestamps. See [database testing instructions](db/README.md#repeatable-database-tests).

To run only the fixture comparison, use `npm run test:db:fixtures -- --docker` for Compose or `npm run test:db:fixtures` for a native server. Database tests do not reset or reseed the database.

Routine Prisma database verification uses `db:verify` without seeding. The [Prisma guide](api/prisma/README.md#generate-migrate-and-seed) explains initial setup and the seed's replacement strategy.

`lint` and both formatting commands cover the frontend, API, database and E2E test scripts, including API tests and build scripts. `lint:api` checks just the backend; `lint:db` checks the database test scripts; `lint:e2e` checks the browser tests and their TypeScript types. Angular-specific lint rules apply only to `src`.

## Structure and data flow

- `api` contains the NestJS HTTP endpoints, JSON fixtures, build scripts, and API tests. `api/src/prisma` provides the shared Prisma dependency through NestJS DI; the orders, instruments and contract-types services read and map their database records. `api/prisma` contains the Prisma client factory, schema, migrations, fixture seed and verification scripts for a separate database.
- `db` contains the standalone SQL schema, seed, example queries, and database tests; `compose.yaml` configures the PostgreSQL container.
- `e2e` contains Playwright SSR/hydration, creation and closure integration tests; `playwright.config.ts` starts the real API and production SSR server against the dedicated test database.
- `src/app/features/orders/data` fetches and validates open orders, instruments and contract types, creates and closes orders through POST, resolves saved operation results, and handles the WebSocket connection, symbol subscriptions, and reconnection.
- `src/app/features/orders/state` stores orders and exposes signals and operations for adding and closing them. The store is scoped to the page and releases the connection when the page is destroyed.
- `src/app/features/orders/domain` contains pure calculations for contract values, profits, and groups.
- `src/app/features/orders/components` contains the form and table; `orders-page` connects them to the state.
- `src/app/core` stores the theme preference.
- `src/app/shared` contains the theme switcher, notifications, and reusable type guards.
- `src/main.server.ts`, `src/app/app.config.server.ts`, `src/app/app.routes.server.ts`, and `src/server.ts` configure the server bootstrap, server rendering route, and Node server.

The store owns orders, load status, and the selected form symbol needed for quote subscriptions. A computed set of symbols drives WebSocket subscriptions; the page owns expanded rows. The notification service owns message limits and timers. Domain functions return typed reason codes, which the presentation layer translates into Polish messages.

HTTP payloads are validated as a whole. An invalid record or duplicate key rejects the affected response and shows a retryable error instead of silently omitting a position. Socket messages are parsed independently; invalid quote rows are rejected before updating prices, while valid rows from the same message are still accepted. Rejected messages and rows produce console warnings that distinguish invalid structure, missing fields, and invalid values, with the affected field or row index. Quotes for symbols that are no longer subscribed are ignored without a warning. WebSocket creation is injected so tests use a local fake without changing browser globals.

File names follow the Angular CLI convention used in this project: component files have short names, while injectable services and the store carry `.service` and `.store` suffixes. Signal Forms keep the form aligned with the application's zoneless signal state. The add-order form loads through `@defer` when opened.

The server renders the dashboard and loads `GET /orders?status=open`, instruments and contract types through the REST API. Angular's built-in HTTP Transfer Cache passes those responses to the browser during hydration. Later order refreshes fetch the open list outside the cache. The root element in `src/index.html` is empty and the visible initial dashboard comes from SSR. Theme DOM and storage access, and WebSocket initialization, run only in the browser. The server renders groups in their collapsed state and live quotes begin after hydration.

After the HTTP data loads, the store builds the order groups. Quotes update their profits in real time. Each symbol in the table shows whether its price is current, stale, or still awaited. The WebSocket connection sends a subscription probe every 30 seconds and reconnects if no valid quote or acknowledgement arrives within 10 seconds. If the connection drops, the application marks previously received prices as stale and attempts to reconnect; adding an order requires a fresh price for the selected symbol.

Creating or closing an order waits for API confirmation and a current read before changing the view. Refreshing the page loads the open list from PostgreSQL. A synchronized closure confirmed for the dashboard's own operation shows a temporary snackbar, using the same notification component as creation. Closed orders are available through `GET /orders?status=closed`. Uncertain creation and closure snapshots use separate browser-only `sessionStorage` entries. The theme preference uses `localStorage`.
