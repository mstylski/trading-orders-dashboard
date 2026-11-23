# PostgreSQL — SQL setup and Prisma integration

This guide covers the standalone `trading_orders` database initialized from SQL for queries and constraint tests. NestJS reads orders, instruments and contract types from the Prisma-managed `trading_orders_prisma_dev` database and persists order creation and closure there. HTTP and browser integration tests use a dedicated `trading_orders_test` database. [Prisma setup and testing](../api/prisma/README.md)

## Start with Docker Compose

Install Docker with Compose v2 and start its Linux container engine. Install the Node.js dependencies from the repository root with `npm ci` to run the SQL tests. [Project prerequisites](../README.md#getting-started)

Copy `.env.example` to `.env` if needed. Set a nonempty `POSTGRES_PASSWORD` in the ignored `.env` or in the shell environment. Compose requires it before starting the service.

```bash
docker compose up -d --wait
docker compose ps
npm run test:db -- --docker
docker compose exec postgres psql -X -U trading -d trading_orders
```

Connection settings: host `127.0.0.1`, port `5432`, database `trading_orders`, user `trading`, and the password supplied above. The Compose setup is for local development and the port is bound only to the loopback interface. If port 5432 is occupied, set `POSTGRES_PORT` before starting Compose (for example, `$env:POSTGRES_PORT = '5433'` in PowerShell). For a shared or deployed environment, use its secret management mechanism and separate credentials. Changing `POSTGRES_PASSWORD` does not rotate the password in an already initialized database.

The healthcheck uses `pg_isready -h 127.0.0.1` to check TCP readiness. The temporary initialization server only accepts Unix socket connections, so it cannot satisfy this healthcheck before the schema and seed scripts finish.

The named volume `postgres_data` preserves data across `docker compose stop` and `docker compose down`. Start again with `docker compose up -d --wait`. The image runs `init/01-schema.sql` followed by `init/02-seed.sql` only when its data directory is empty. Editing those files does not modify an existing database; they are initial setup scripts, not repeatable migrations. See the [official image documentation](https://hub.docker.com/_/postgres) for initialization and the PostgreSQL 18 volume layout.

## Prisma migrations

Create an empty `trading_orders_prisma_dev` for the API and point `DATABASE_URL` to it in the root `.env`. Compose's `trading_orders` uses the schema and data in `db/init`. Both databases can share the same PostgreSQL server. [Prisma setup](../api/prisma/README.md#create-a-separate-database)

For an existing Prisma database, run `npm run db:migrate` to apply pending migrations and retain existing orders. Migration `20261120000100_order_closures` adds `order_closures`, which records at most one full-volume closure per order, and `order_closure_operations`, which records successful closure responses by idempotency key. Existing orders are open until they have a closure record. Use `npm run db:seed` when you intend to replace the database contents with the fixture snapshot. It removes added orders, saved closures and their operation history. [Migration and seed commands](../api/prisma/README.md#generate-migrate-and-seed)

The dashboard reads open orders from the Prisma database. Queries for saved closing prices and times use `order_closures`, which is part of the Prisma schema. [API behavior and SQL for inspecting order status](../api/prisma/README.md#inspecting-the-orders-sql-and-plan)

## Checking first-time initialization

Use a separate Compose project and an unused port to test a fresh volume without touching the normal database. After configuring the password, run in a separate PowerShell terminal:

```powershell
$env:COMPOSE_PROJECT_NAME = 'trading-orders-init-check-1'
$env:POSTGRES_PORT = '55432'
docker compose up -d --wait
npm run test:db -- --docker
docker compose logs postgres
docker compose down
```

Compose and the database tests use `COMPOSE_PROJECT_NAME`, so the tests target this isolated service. Check that initialization finishes before the final TCP server is ready and the service becomes healthy. Repeat with a new project name such as `trading-orders-init-check-2` and a free port to exercise another empty volume. `docker compose down` preserves each project's volume. The initialization scripts run once per empty volume.

## Model

The diagram shows the standalone `trading_orders` database created by `db/init/01-schema.sql`.

```mermaid
erDiagram
    contract_types ||--o{ instruments : defines
    instruments ||--o{ orders : has
    contract_types {
        smallint contract_type PK
        numeric contract_size
    }
    instruments {
        text symbol PK
        smallint contract_type FK
    }
    orders {
        bigint id PK
        text symbol FK
        text side
        numeric size
        numeric open_price
        timestamptz open_time
        numeric swap
    }
```

- Natural keys preserve fixture identifiers: `contractType` becomes `contract_type`, `symbol` identifies an instrument, and `id` identifies an order.
- `orders.symbol` references `instruments.symbol`; `instruments.contract_type` references `contract_types.contract_type`. Updates and deletes of referenced keys are restricted.
- All fields are required. `side` allows only `BUY` and `SELL`; contract size, order size and opening price must be positive and finite. Swap can be negative, zero or positive, and must be finite. Foreign key columns have indexes.
- `numeric` keeps decimal values exactly, including small swaps such as `-0.00000026`. No fixed scale rounds the fixture values.
- JSON `openTime` is Unix time in milliseconds. The seed stores the same instant as `timestamptz` with explicit UTC offsets. To return milliseconds later, use `(extract(epoch FROM open_time) * 1000)::bigint`.
- The seed is a snapshot of all three fixtures: **6 contract types, 108 instruments, 213 open orders**. SQL column names use snake case. All three JSON files in `api/data` are also used by the Prisma seed and data verification, including `instruments.json` and `contract-types.json` whose endpoints read PostgreSQL.

## JOIN, grouping and constraints

In the Compose `psql` session:

```sql
\dt
\d orders
\i /workspace/db/queries.sql
\i /workspace/db/verify.sql
```

Or execute the scripts directly from the repository root:

```bash
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U trading -d trading_orders -f /workspace/db/queries.sql
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U trading -d trading_orders -f /workspace/db/verify.sql
```

`queries.sql` contains two SELECTs:

1. A JOIN across `orders`, `instruments`, and `contract_types`, returning all **213** orders with their symbols, sides, sizes, opening prices/times, swaps and contract sizes. For example, order `1203384` has symbol `BTCUSD`, size `0.05`, opening price `104837.47`, swap `-0.00147939`, and contract size `1`. Current quotes still come from the WebSocket, so this query supplies the stored inputs to the profit calculation.
2. A `GROUP BY symbol` returning **108** groups from the SQL fixture snapshot, with order counts, total size, arithmetic mean opening price and total swap. `BTCUSD` has **3** orders and total size **0.07**. `EURPLN` has **22** orders and total size **0.22**. The query includes all order rows. On a Prisma database with closures, use the status filter from the Prisma guide to reproduce the dashboard's open groups. [Prisma order query](../api/prisma/README.md#inspecting-the-orders-sql-and-plan)

## Repeatable database tests

After starting Compose, run from the repository root:

```bash
npm run test:db -- --docker
```

This command runs `verify.sql`, then compares every database record with all three tracked `api/data/*.json` fixtures using `db/tests/check-fixtures.mjs`. No interactive `psql` session is needed. To run only the fixture comparison, use `npm run test:db:fixtures -- --docker`.

For a native PostgreSQL server, put `psql` on `PATH` (Windows `psql.exe` works too), or set `PSQL` to its full executable path. Configure the connection through `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` and optionally `PGDATABASE`. Defaults are `127.0.0.1`, `5432`, `trading` and `trading_orders`; the password has no default and can also come from libpq's password file. For example, in PowerShell:

```powershell
$env:PSQL = 'C:\path\to\pgsql\bin\psql.exe'
$env:PGHOST = '127.0.0.1'
$env:PGPORT = '5432'
$env:PGUSER = 'trading'
$env:PGPASSWORD = 'trading_local'
$env:PGDATABASE = 'trading_orders'
npm run test:db
```

On Linux/macOS, an equivalent invocation is `PGPASSWORD=trading_local npm run test:db` with `psql` on `PATH`. The Docker option runs the client inside the Compose service using its configured `trading` user and `trading_orders` database; it does not need a host `psql` installation or host connection variables.

`verify.sql` checks seed/JOIN counts and **39 expected rejections**: both missing foreign keys, deletion and updates of referenced keys, zero order size, invalid side, negative opening price, infinite opening time, duplicate/zero/negative order IDs, zero and negative contract sizes, empty and whitespace-only instrument symbols, `NaN` and both infinities in every numeric column, and `NULL` in all 11 required columns across the three tables. Each case catches its expected SQLSTATE (`23503`, `23001`, `23514`, `23505`, or `23502`); a different error fails the command. Expected rejections print `PASS` notices. Unexpected acceptance raises an exception and makes the command exit with an error. All constraint checks run in a transaction that is rolled back.

The read-only fixture comparison checks all fields, including swaps and timestamps converted back to Unix milliseconds. Numeric JSON tokens are compared as exact decimal values without rounding through JavaScript `number`. Any difference, SQL error, connection error or missing executable gives a nonzero exit status. These tests use the existing initialized database and never reset or reseed it.

For HTTP and browser tests, set `TEST_DATABASE_URL` to `trading_orders_test` on a loopback host (`localhost`, `127.0.0.1` or `::1`). Run `npm run db:generate` and `npm run db:test:setup` to create, migrate and seed that database before the first run. Use `npm run test:api` or `npm run test:e2e` one at a time and verify cleanup with `npm run db:test:verify`. Test setup replaces the test snapshot, so run it separately from the suites. [Dedicated integration database setup](../api/prisma/README.md#dedicated-integration-database)

To see the raw foreign key error yourself, execute these statements interactively, then roll back:

```sql
BEGIN;
INSERT INTO orders (id, symbol, side, size, open_price, open_time, swap)
VALUES (999999999, '__MISSING_INSTRUMENT__', 'BUY', 0.01, 1, now(), 0);
-- Expected: SQLSTATE 23503, constraint orders_instrument_fk.
ROLLBACK;
```

## Windows without Docker

PostgreSQL 18.6 can run directly from the Windows binaries in the [EDB ZIP distribution linked by PostgreSQL](https://www.postgresql.org/download/windows/), without a Windows service. Store the runtime and local data in the ignored `tmp/postgresql` directory. Download the ZIP from [EDB](https://www.enterprisedb.com/download-postgresql-binaries) and extract its `pgsql` folder there (the server needs `bin`, `lib`, and `share`).

For a **new** data directory, run from the repository root in PowerShell:

```powershell
$pgBin = Join-Path (Get-Location) 'tmp/postgresql/pgsql/bin'
$env:PGPASSWORD = 'trading_local'
Set-Content tmp/postgresql/password.txt 'trading_local' -Encoding ascii
& "$pgBin/initdb.exe" -D tmp/postgresql/data -U trading --pwfile=tmp/postgresql/password.txt --auth=scram-sha-256 --encoding=UTF8 --locale=C
# Continue only if initdb succeeded.
Add-Content tmp/postgresql/data/postgresql.conf "`nlisten_addresses = '127.0.0.1'`nport = 5432`ntimezone = 'UTC'"
Remove-Item tmp/postgresql/password.txt
& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -l tmp/postgresql/server.log -w start
& "$pgBin/createdb.exe" -h 127.0.0.1 -U trading trading_orders
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U trading -d trading_orders -f db/init/01-schema.sql
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U trading -d trading_orders -f db/init/02-seed.sql
```

For an **existing initialized** local database, skip initialization, database creation and seed loading. To start it after a restart:

```powershell
$pgBin = Join-Path (Get-Location) 'tmp/postgresql/pgsql/bin'
$env:PGPASSWORD = 'trading_local'
& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -l tmp/postgresql/server.log -w start
```

The portable server does not start automatically with Windows or `npm run start:api`. Its listening port must match `DATABASE_URL` in the root `.env`. If that URL uses `127.0.0.1:5433`, start the existing cluster with an explicit port override:

```powershell
& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -l tmp/postgresql/server.log -o '-p 5433' -w start
```

The override applies to that server run. Start PostgreSQL before the API and use the listening port in both `DATABASE_URL` and `TEST_DATABASE_URL`. Apply pending Prisma migrations with `npm run db:migrate` using `DATABASE_URL` for `trading_orders_prisma_dev`. [Prisma setup](../api/prisma/README.md#create-a-separate-database)

Run the same automated verification, inspect the queries and open an interactive session:

```powershell
$env:PSQL = Join-Path $pgBin 'psql.exe'
$env:PGPORT = '5432' # Use '5433' if the server was started with the port override above.
npm run test:db
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $env:PGPORT -U trading -d trading_orders -f db/queries.sql
& "$pgBin/psql.exe" -X -h 127.0.0.1 -p $env:PGPORT -U trading -d trading_orders
```

Stop the portable server with `& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -m fast -w stop`. The portable server and Compose cannot both use host port 5432 at once; stop one first or give Compose another port.
