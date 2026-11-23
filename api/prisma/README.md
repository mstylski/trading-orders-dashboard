# Prisma

Prisma ORM 7.10.1 manages the PostgreSQL schema used by NestJS. The API reads orders, instruments and contract types and persists order creation and full-volume closure. The dashboard loads the open order list, instruments and contract types during SSR. The API also exposes closed orders through `GET /orders?status=closed`.

Run the commands below from the repository root with Node.js 24 LTS (at least 24.15.0) and npm. Migration, seed and verification commands require a running PostgreSQL server. Docker is optional. `prisma.config.ts` locates the schema, migrations and seed and reads `DATABASE_URL` from the environment or the ignored root `.env` file. Set `DATABASE_URL` before running Prisma CLI commands, including `db:generate`, which generates the client without connecting to PostgreSQL.

| Local database              | Purpose                       | Setup and connection                                     |
| --------------------------- | ----------------------------- | -------------------------------------------------------- |
| `trading_orders_prisma_dev` | Dashboard and NestJS API      | `DATABASE_URL`, Prisma migrations, optional fixture seed |
| `trading_orders_test`       | HTTP and Playwright tests     | `TEST_DATABASE_URL`, `npm run db:test:setup`             |
| `trading_orders`            | Standalone SQL examples/tests | Compose initialization or scripts in `db/init`           |

## Create a separate database

Install the locked dependencies:

```bash
npm ci
```

On Windows, use `npm.cmd` if PowerShell blocks the `npm.ps1` launcher.

Copy `.env.example` to `.env` if that file does not exist. Keep any existing PostgreSQL password there. Set `DATABASE_URL` to the new database, for example:

```dotenv
DATABASE_URL=postgresql://trading:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:5432/trading_orders_prisma_dev
```

Replace the placeholder with the local password, percent-encoding reserved URL characters. Use the server's actual port if it differs from 5432. The tracked `.env.example` contains no password; `.env` and generated client files stay ignored by Git.

Create `trading_orders_prisma_dev` once, with no application tables. For a native PostgreSQL server, use `createdb` from its `bin` directory or `PATH`, with the existing local credentials (`-W` prompts for the password):

```bash
createdb -h 127.0.0.1 -p 5432 -U trading -W trading_orders_prisma_dev
```

For the portable Windows server from the SQL guide, the equivalent PowerShell command is:

```powershell
$pgBin = Join-Path (Get-Location) 'tmp/postgresql/pgsql/bin'
& "$pgBin/createdb.exe" -h 127.0.0.1 -p 5432 -U trading -W trading_orders_prisma_dev
```

For the repository's Compose service, set `POSTGRES_PASSWORD` in `.env` or the shell environment, then run:

```bash
docker compose up -d --wait
docker compose exec postgres createdb -U trading trading_orders_prisma_dev
```

Compose initializes the standalone `trading_orders` database from `db/init`. Apply the first Prisma migration to the separate, empty `trading_orders_prisma_dev` database. Adopting existing tables would require a baseline matching their schema. [Standalone SQL and native Windows setup](../../db/README.md)

## Generate, migrate and seed

For first-time setup with the fixture data, check that `DATABASE_URL` points to the new development database, then run:

```bash
npm run db:generate
npm run db:typecheck
npm run db:migrate
npm run db:seed
npm run db:verify
```

For an existing development database, run `npm run db:migrate` to apply pending migrations and keep persisted orders. Start the API with `npm run start:api`, which generates and compiles the client as part of `build:api`.

| Command                | What it does                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `npm run db:generate`  | Generates the typed client in `api/prisma/generated`                                       |
| `npm run db:typecheck` | Type-checks the Prisma scripts against the generated client                                |
| `npm run db:migrate`   | Runs `prisma migrate deploy` to apply pending committed migrations                         |
| `npm run db:seed`      | Runs `prisma db seed` to replace the data with the reference snapshot                      |
| `npm run db:verify`    | Compares the current data with the reference snapshot using read-only SQL and Prisma reads |

Prisma 7 runs the seed only when explicitly requested. Run `db:seed` when you intend to reset the data.

The seed replaces the order, instrument and contract type tables in one transaction. Deleting orders cascades to their creation operations, closures and closure operations. The seed sets the order ID sequence to the greater of the largest fixture ID and the sequence's current value. A successful run leaves exactly **6 contract types, 108 instruments and 213 open orders**, with empty closure and operation tables. A failed transaction preserves the previous table data.

`db:verify` compares every fixture record, including display order, exact decimals, millisecond timestamps and relations. It checks for sub-millisecond opening times, verifies the JOIN count across the three reference tables and requires the closure table and both operation registries to be empty. Added or closed orders cause a snapshot mismatch.

All three JSON files in `api/data` supply the seed, verification scripts and tests. HTTP endpoints read PostgreSQL.

## Migration history

| Migration                                   | Change                                                          |
| ------------------------------------------- | --------------------------------------------------------------- |
| `20261109000100_init`                       | Creates contract types, instruments and orders with constraints |
| `20261110000100_order_display_order`        | Adds an internal sort rank and backfills known fixture IDs      |
| `20261115000100_order_id_sequence`          | Generates IDs from a sequence seeded from the existing maximum  |
| `20261116000100_order_creation_idempotency` | Adds the registry for replaying successful creation responses   |
| `20261120000100_order_closures`             | Adds one closure per order and a separate closure registry      |

The closure migration keeps the original order rows. An order is open until a row referencing it exists in `order_closures`.

### Changing the schema

Edit `api/prisma/schema.prisma` and create a draft migration against a development database with access to a shadow database:

```bash
npm run db:migrate:dev -- --name descriptive_change --create-only
```

Review the new `migration.sql` before applying it. Check constraints and the sequence bounds are defined in SQL. After reviewing the draft, apply it to the local database and regenerate the client:

```bash
npm run db:migrate:dev
npm run db:generate
npm run db:typecheck
```

Commit the schema and migration together. Apply committed changes to other Prisma-managed databases with `npm run db:migrate`.

## Dedicated integration database

HTTP and browser tests use a separate database and never write to `DATABASE_URL`. Set the following variable in the ignored `.env`, using the actual local credentials and port:

```dotenv
TEST_DATABASE_URL=postgresql://trading:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:5432/trading_orders_test
```

Prepare the database explicitly, then run the HTTP suite. Keep `DATABASE_URL` configured for `db:generate` and the build performed by `test:api`. The test runners pass `TEST_DATABASE_URL` to the API they start.

```bash
npm run db:generate
npm run db:test:setup
npm run db:test:verify
npm run test:api
npm run db:test:verify
```

`db:test:setup` connects to the `postgres` maintenance database, creates `trading_orders_test` if missing, applies migrations, replaces the test snapshot using the seed, and verifies it. The configured user needs access to `postgres` and `CREATEDB` permission if the database is missing. Setup deliberately resets test data; routine test runs do not. `db:test:verify` performs only the full fixture comparison against this dedicated database.

`test:api` builds the backend and checks creation/closure persistence, GET readback, required/invalid/extra fields (400), unknown instruments or orders (404), fixture ordering, numeric/time conversion, database failures and timeouts. Closure coverage includes original-response replay after restart, changed price/order key conflicts, already-closed conflicts, concurrent same/different-key submissions, rollback before commit, direct SQL foreign-key/unique constraints and unsafe stored closing values. The tests compare stored timestamps directly in a PostgreSQL session using `Europe/Warsaw`. Temporary orders, instruments and contract types are removed in `finally`. Deleting test orders also removes their closures and operation records. The suite checks SQL cancellation under a table lock, recovery and application shutdown.

The shared URL guard requires PostgreSQL, a loopback host (`localhost`, `127.0.0.1` or `::1`) and exactly `trading_orders_test`. It rejects missing configuration and connection query overrides such as `?database=trading_orders` before connecting or starting NestJS, without disclosing credentials. API tests run serially; do not run seeds, API or E2E suites concurrently. Normal tests neither reset data nor apply migrations. Use `db:test:verify` before and afterwards to confirm cleanup. `npm run test:e2e` verifies the same test database, builds both applications and checks production SSR/hydration, creation and closure after reload, counters, and lost-response recovery with the original key/price through retry or result lookup; see [browser verification](../../README.md#playwright-e2e-ssr-and-hydration).

## NestJS data access

`PrismaModule` in `api/src/prisma` exports a shared `PrismaService`. It wraps `createPrismaClient()` and disconnects when NestJS shuts down. All three endpoint modules use this client.

| Endpoint                                | Response                                           | Behavior                                                                                       |
| --------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /orders`                           | `{ data: Order[] }`                                | Open by default. Sorts by internal `displayOrder` ascending, nulls first, then `id` descending |
| `GET /orders?status=closed`             | `{ data: ClosedOrder[] }`                          | Same ordering as open orders                                                                   |
| `POST /orders`                          | HTTP 201, `{ data: Order }`                        | New rows precede the seeded snapshot, newest ID first                                          |
| `GET /orders/operations/:key`           | HTTP 201, original `{ data: Order }`               | Looks up a saved creation response                                                             |
| `POST /orders/:id/close`                | HTTP 201, `{ data: ClosedOrder }`                  | One full-volume closure per order                                                              |
| `GET /orders/:id/close/operations/:key` | HTTP 200, original `{ data: ClosedOrder }`         | Looks up a saved closure response                                                              |
| `GET /instruments`                      | `{ symbol: string, contractType: number }[]`       | Sorts by symbol using JavaScript string comparison                                             |
| `GET /contract-types`                   | `{ contractType: number, contractSize: number }[]` | Sorts by `contractType` ascending                                                              |

Contract sizes are converted from Prisma `Decimal` to positive, finite JavaScript numbers and compared with the original Decimal after converting the number back to text. The six seeded sizes are `1`, `10`, `100`, `1000`, `10000` and `100000`. Overflow (`1e400`), underflow to zero (`1e-400`), precision loss (`9007199254740993`) and nonpositive values produce HTTP 500.

Orders are read in full, without pagination: the dashboard groups and summarizes the complete set. The original fixture is neither ID-, time- nor symbol-sorted. It has 108 contiguous symbol groups and ascending IDs within each group. The migration backfills an internal nullable `display_order` using the original 213 fixture positions, and the seed supplies those same positions. Current reads sort by `display_order ASC NULLS FIRST, id DESC`: newly inserted rows without a rank come first, with newer generated IDs before older ones, followed by the original seed order. Angular preserves first-seen group order and member order, so the newest order's symbol group appears first and its newest member is first in that group. This ordering also survives reload and SSR. The internal rank is excluded from the HTTP response.

Each open order is explicitly mapped to exactly `id`, `symbol`, `side`, `size`, `openPrice`, `openTime` and `swap`; a closed order also has `closePrice` and `closeTime`. BigInt IDs must be within JavaScript's positive safe integer range before conversion to `number`. Decimal fields use the same decimal-to-number-to-text equality check as contract sizes; sizes and prices must be positive, while swaps may be negative or zero. `Date.getTime()` returns Unix milliseconds. A SQL read checks stored opening and closing times for sub-millisecond precision before a truncated `Date` can reach JSON. The check and row read run in a Repeatable Read transaction with the same status filter, so they observe the same selected snapshot.

The `OrderClosure` relation determines status. Omitted status and case-insensitive `open` select orders without closures. Case-insensitive `closed` selects orders with closures. Both sets use the same ordering. Invalid and repeated values return HTTP 400 before database access.

`POST /orders` accepts exactly `{ symbol, side, size, openPrice }`. The DTO and global `ValidationPipe` require nonblank text for `symbol`, `BUY` or `SELL` for `side`, and finite numbers greater than zero for `size` and `openPrice`. Missing fields, numeric strings and extra properties are rejected with HTTP 400; the client cannot supply `id`, `openTime` or `swap`. The service checks instrument existence and returns 404 with `Instrument not found` if absent. NestJS errors use `{ statusCode, message, error }`, with an array of messages for DTO validation.

The order ID migration adds a database sequence initialized beyond existing IDs and capped at JavaScript's maximum safe integer. Prisma uses the sequence default; the API assigns `openTime: new Date()` inside the order-creation transaction (backend clock, millisecond precision, stored as a UTC instant) and supplies `swap: 0`. It does not use PostgreSQL's microsecond-precision `now()` default. The created row uses the same checked BigInt, Decimal and date mapping as GET and returns HTTP 201 with `{ data: Order }`. `displayOrder` stays null so added orders appear before the original snapshot, newest ID first.

`POST /orders` requires a UUID in `Idempotency-Key`. The durable registry has a unique scope/key pair, a SHA-256 hash of the normalized DTO, and the successful HTTP status and JSON response body. Key reservation, order creation and response recording are atomic in one transaction. Concurrent attempts wait on PostgreSQL's unique constraint: after the winning transaction commits, the other attempt reads and replays its saved response. Identical data returns the same 201 and `order.id`; different data returns 409 with `code: "IDEMPOTENCY_KEY_REUSED"`. Missing or malformed keys return 400. Different keys with identical DTOs create separate orders. Rollback removes both the reservation and order, allowing a later attempt with that key to succeed. The registry survives application restarts and has no automatic expiry. The current scope is `POST /orders`; authenticated user identity must become part of that scope when authentication is added. [PostgreSQL unique checks](https://www.postgresql.org/docs/current/index-unique-checks.html) describe waiting for concurrent transactions during uniqueness enforcement.

`GET /orders/operations/:key` looks up a recorded creation by UUID and returns its original HTTP 201 status and body. A malformed key returns 400. An unknown key returns 404. The dashboard uses this read-only endpoint to recover creation attempts saved by earlier versions.

`POST /orders/:id/close` accepts exactly `{ closePrice }`, with a finite positive JSON number and UUID `Idempotency-Key`. The route ID is a positive safe decimal integer. The API normalizes leading zeroes before hashing. Invalid IDs, keys or bodies return 400. A missing order returns 404. The service assigns `closeTime: new Date()` inside its transaction and records the closure for the full order size.

`OrderClosure` maps to `order_closures`, where `order_id` is the primary key and a foreign key to `orders`. `close_price` uses unconstrained `numeric` with a positive and finite CHECK. `close_time` uses `timestamptz(6)` with a finite CHECK. PostgreSQL's unique order key arbitrates simultaneous closures, including requests with different operation keys. A new operation for an already closed order returns 409 `ORDER_ALREADY_CLOSED`.

`OrderClosureOperation` maps to `order_closure_operations`, using the separate `POST /orders/:id/close` scope, UUID, SHA-256 of fixed-order `{ orderId, closePrice }`, successful status and original body. Key reservation, closure insertion and response recording commit together. The initial nullable reservation cannot escape a failed transaction. The successful operation's unique `order_id` references the closure; deleting an order cascades through its closure and operation history.

An existing closure operation is checked before the order's current state. Matching data replays the original 201, price, time and JSON; changed price or order returns 409 `IDEMPOTENCY_KEY_REUSED`. After a uniqueness error the service first reads the committed key outside the rolled-back transaction. A matching operation replays; a uniqueness conflict from the closure insert without that key means `ORDER_ALREADY_CLOSED`. This distinguishes two requests sharing a key from two different keys closing one order. A failure before commit leaves neither closure nor operation and allows retry with the same key. The registry survives application restarts.

`GET /orders/:id/close/operations/:key` returns HTTP 200 with the historical successful body for that order/key; it never inserts or reserves anything. Invalid IDs or UUIDs return 400 and a missing or differently scoped order/key returns 404. Angular retains an unresolved operation after a missing result, timeout or network/server failure. Browser-only `sessionStorage` stores pending creation and pending closures separately; closure snapshots retain order ID, key and captured price across reloads. Retrying resends that exact snapshot. Group closure uses one operation per whole order.

After a confirmed creation, closure or operation lookup, Angular refreshes `GET /orders?status=open` and recomputes groups and counters from that list. A historical creation response confirms the original write. The order appears in the dashboard only if the current list includes it. Hydration reuses the initial SSR reads through HTTP Transfer Cache. Operation lookups and refreshes bypass that cache. Storage and WebSocket initialization run in the browser.

Database failures or unsafe conversions produce HTTP 500 with `{ "statusCode": 500, "message": "Internal server error" }`, without connection details or a fixture/empty-array fallback.

The runtime reads `DATABASE_URL` from the environment or the `.env` in its launch working directory. Start the API from the repository root with `npm run start:api`; when launching the compiled artifact elsewhere, provide `DATABASE_URL` through the environment.

The shared factory defines `DATABASE_TIMEOUTS` with the following defaults, used by the API, seed and verify without additional environment variables:

| Setting                   | Value    | Effect                                                                  |
| ------------------------- | -------- | ----------------------------------------------------------------------- |
| `connectionTimeoutMillis` | 1,000 ms | Bounds connection/handshake and pool checkout waits in `pg`             |
| `statement_timeout`       | 2,000 ms | PostgreSQL cancels each SQL statement, including time waiting for locks |

These limits apply per connection attempt or SQL statement. Angular's HTTP timeout is 5 seconds. Each seed statement has the same SQL limit. A timed-out seed statement causes the transaction to roll back. The client also runs `SET TIME ZONE 'UTC'` when each physical connection opens. The adapter sends UTC date fields without an offset, so the session setting preserves the intended instant in `open_time` and `close_time` regardless of the server's default timezone.

To inspect the joined records with `psql`, connect to `trading_orders_prisma_dev` and run:

```sql
SELECT o.id, o.symbol, o.side, o.size, o.open_price, o.open_time,
       o.swap, ct.contract_size
FROM orders AS o
JOIN instruments AS i ON i.symbol = o.symbol
JOIN contract_types AS ct ON ct.contract_type = i.contract_type
ORDER BY o.id;
```

The standalone SQL queries also run on the Prisma database. Connect with an explicit `psql -d trading_orders_prisma_dev`. Snapshot checks expect the original seed counts. The `--docker` shortcut targets the standalone `trading_orders` database. [SQL queries and constraint checks](../../db/README.md#join-grouping-and-constraints)

## Inspecting the orders SQL and plan

After applying migrations, connect to `trading_orders_prisma_dev` with `psql` and run this query to inspect the open set in API order. Use `c.order_id IS NOT NULL` for the closed set.

```sql
SELECT o.id, o.symbol, o.side, o.size, o.open_price, o.open_time, o.swap,
       c.close_price, c.close_time
FROM public.orders AS o
LEFT JOIN public.order_closures AS c ON c.order_id = o.id
WHERE c.order_id IS NULL
ORDER BY o.display_order ASC NULLS FIRST, o.id DESC;
```

The API checks the timestamp precision and reads the selected rows in one Repeatable Read transaction. To inspect stored precision, add the following predicate after the status filter. It should return zero rows for either set.

```sql
AND (o.open_time <> date_trunc('milliseconds', o.open_time)
     OR c.close_time <> date_trunc('milliseconds', c.close_time))
```

Prefix the first `SELECT` with `EXPLAIN (ANALYZE, BUFFERS)` to inspect its plan. `cost` is the planner's estimate in internal cost units, `actual time` is measured in milliseconds and `shared hit` counts accesses served from PostgreSQL's cache. `ANALYZE` runs the query. The historical `orders.sql` sample selects all orders and sorts with `NULLS LAST, id ASC`. [Historical SQL sample](orders.sql)

## Model and exact values

- `schema.prisma` maps `ContractType`, `Instrument` and `Order` to `contract_types`, `instruments` and `orders`. The foreign keys restrict deletion and updates of referenced contract types and instruments. Deleting an order cascades to `order_creations` and `order_closures`, with the closure deletion also cascading to `order_closure_operations`.
- Decimal fields use `Decimal @db.Decimal`, preserving unconstrained PostgreSQL `numeric`. The migration also preserves the original SQL CHECK constraints, including finite numeric values, positive sizes/prices, valid sides and finite opening times. Review those constraints when changing the schema because Prisma does not describe CHECK constraints.
- `fixtures.ts` uses `lossless-json` to read original numeric tokens as strings. Contract sizes, order sizes, opening prices and swaps go directly from those strings to `Prisma.Decimal`, including exponent notation, without passing through JavaScript `number`.
- Order identifiers become `bigint`. Contract type identifiers and opening times are checked as safe integers. JSON `openTime` is already Unix milliseconds: `new Date(milliseconds)` stores the same instant in `timestamptz(6)`. Verification and the HTTP endpoint check `open_time = date_trunc('milliseconds', open_time)` in PostgreSQL to detect additional microseconds; verification also compares `Date.getTime()` with the fixture milliseconds.
- `client.ts` initializes `PrismaClient` with the PostgreSQL `@prisma/adapter-pg` driver adapter and `DATABASE_URL`. Both the scripts and NestJS use this factory; test tools substitute the guarded `TEST_DATABASE_URL`. HTTP reads, creation and closure use Prisma.

Prisma references: [Prisma 7 database drivers](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/database-drivers), [explicit seeding](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/seeding), and [Prisma 7 upgrade notes](https://www.prisma.io/docs/guides/upgrade-prisma-orm/v7).
