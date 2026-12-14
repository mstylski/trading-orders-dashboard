# Prisma and PostgreSQL

The NestJS API uses Prisma 7 with the PostgreSQL driver adapter. Run the commands in this guide from the repository root after installing dependencies. `prisma.config.ts` locates the schema, migrations and seed. The CLI and runtime read `DATABASE_URL` from the environment or the ignored root `.env`. [Application and account settings](../../README.md#getting-started)

## Create a separate database

| Database                    | Purpose                  | Configuration       |
| --------------------------- | ------------------------ | ------------------- |
| `trading_orders_prisma_dev` | Dashboard and NestJS API | `DATABASE_URL`      |
| `trading_orders_test`       | API and Playwright tests | `TEST_DATABASE_URL` |
| `trading_orders`            | Standalone SQL examples  | `db/init` scripts   |

Copy `.env.example` to `.env` if needed, then fill in the PostgreSQL credentials. Percent-encode reserved characters in URL credentials and use the configured host port in both URLs. Apply the first Prisma migration to a separate, empty development database. Compose initializes `trading_orders` from `db/init`.

For native PostgreSQL, start the server and create the development database. Replace `5432` with your PostgreSQL port.

```bash
createdb -h 127.0.0.1 -p 5432 -U trading -W trading_orders_prisma_dev
```

For the existing portable Windows installation, run `npm run db:start` and use `tmp/postgresql/pgsql/bin/createdb.exe` in the command above. With Docker, set `POSTGRES_PASSWORD` and run the following commands. [Standalone PostgreSQL setup](../../db/README.md)

```bash
docker compose -f compose.database.yaml up -d --wait
docker compose -f compose.database.yaml exec postgres createdb -U trading trading_orders_prisma_dev
```

## Generate, migrate and seed

| Command                  | Effect                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `npm run db:generate`    | Generate the typed client in `api/prisma/generated`                                                             |
| `npm run db:migrate`     | Apply committed migrations to the database in `DATABASE_URL`                                                    |
| `npm run db:migrate:dev` | Create or apply migrations while developing the schema                                                          |
| `npm run db:users`       | Set both demo passwords from configuration and revoke those users' sessions while preserving orders and history |
| `npm run db:seed`        | Replace data in an explicitly confirmed, local development/test database with fixtures and demo accounts        |
| `npm run db:verify`      | Compare the current database with the exact seeded snapshot                                                     |
| `npm run db:typecheck`   | Type-check the database tools against the generated client                                                      |

Set `DATABASE_URL` before generating the client. Generation works with PostgreSQL stopped. For a new fixture database, run `db:generate`, `db:migrate`, `db:seed` and `db:verify` in that order. `start:api` also generates the client as part of its build.

Before each manual seed, explicitly confirm replacement with `ALLOW_DESTRUCTIVE_SEED=replace-development-snapshot`. The seed accepts only the literal databases `trading_orders_prisma_dev` and `trading_orders_test` on `localhost`, `127.0.0.1` or `[::1]`. It refuses `NODE_ENV=production` in addition to checking the actual destination. Only `sslmode` and `application_name` URL parameters are allowed; connection, schema and driver overrides are rejected. The checks run before password hashing, client construction or any database connection, and errors do not include credentials. Do not persist the confirmation in a shared environment file or use the seed to initialize the container stack.

```bash
ALLOW_DESTRUCTIVE_SEED=replace-development-snapshot npm run db:seed
```

For PowerShell, set the confirmation for the command and clear it afterwards:

```powershell
$env:ALLOW_DESTRUCTIVE_SEED = 'replace-development-snapshot'
try { npm.cmd run db:seed } finally { Remove-Item Env:ALLOW_DESTRUCTIVE_SEED }
```

`db:test:setup` supplies this confirmation only to its child process after validating the dedicated local test URL. The local container stack uses the non-destructive `db:initialize` operation; its migrator image excludes the development seed.

Set `DEMO_A_PASSWORD` and `DEMO_B_PASSWORD` before provisioning users or seeding. Each password must be 1–256 characters and is stored as an Argon2id hash. Both commands revoke existing sessions for the demo users.

`db:seed` replaces all contract types, instruments and orders. Deleting orders cascades to their closures and saved operation results. The reference snapshot has 6 contract types, 108 instruments and 213 open orders owned by demo-a. Demo-b starts with zero orders. Seeding preserves the order sequence high-water mark. `db:verify` checks order ownership, decimals, timestamps, display positions and relations. Use it to verify the fixture snapshot immediately after seeding or after test cleanup.

For an existing installation, stop the old API, regenerate the client, apply migrations, run `db:users` and start the updated API. The ownership migration assigns existing orders to demo-a, derives closure and operation ownership through the associated order, and checks the saved response's order ID. An incomplete reservation or inconsistent association rolls back the migration. It retains the request hashes, HTTP statuses and response bodies. Composite foreign keys enforce ownership throughout the history.

## NestJS data access

An order is open until it has an `order_closures` row. The dashboard fetches only the signed-in user's open orders and refreshes this list after a resolved creation or closure. The API also supports closed history. Each write uses the unique registry key `(user_id, scope, key)` and commits the business change and response in one transaction. One order can close once. [API and recovery contract](../../README.md#http-api)

PostgreSQL stores exact decimals as unconstrained `numeric` and order IDs as `bigint`. The API rejects decimals that lose precision when converted to JSON numbers and IDs outside JavaScript's positive safe integer range. List reads check timestamp precision and select the matching orders in one Repeatable Read transaction. The API returns opening and closing timestamps in Unix milliseconds.

The shared adapter sets UTC on each connection, caps connection and pool checkout waits at one second, and caps individual SQL statements at two seconds. Session rows store the cookie digest, CSRF token, expiry and optional user ID. Issuing a session clears expired rows.

## Inspecting the orders SQL and plan

Connect to `trading_orders_prisma_dev` with `psql` to inspect demo-a's open orders in API order. Use `c.order_id IS NOT NULL` for closed history. Unranked orders appear first by descending ID, followed by rows in fixture order. Prefix the query with `EXPLAIN (ANALYZE, BUFFERS)` to execute it and inspect the plan.

```sql
SELECT o.id, o.symbol, o.side, o.size, o.open_price, o.open_time, o.swap,
       c.close_price, c.close_time
FROM public.orders AS o
JOIN public.users AS u ON u.id = o.user_id
LEFT JOIN public.order_closures AS c ON c.user_id = o.user_id AND c.order_id = o.id
WHERE u.login = 'demo-a' AND c.order_id IS NULL
ORDER BY o.display_order ASC NULLS FIRST, o.id DESC;
```

## Dedicated integration database

Set `TEST_DATABASE_URL` to `trading_orders_test` on `localhost`, `127.0.0.1` or `[::1]`. The test URL guard rejects connection overrides in the query string, including `host`, `port`, `database` and `connectionString`.

After generating the client and configuring both demo passwords, run `npm run db:test:setup`. It connects to the `postgres` database, creates `trading_orders_test` if needed, deploys migrations, replaces the fixtures and verifies the snapshot. The configured role needs `CREATEDB` if the database is missing.

Run `npm run test:api` and `npm run test:e2e` sequentially. The E2E script verifies the snapshot and builds both applications before Playwright starts. Run `npm run db:test:verify` after the suites to check cleanup. Run fixture setup separately from either suite because they share the same test database. [Project verification](../../README.md#verification)
