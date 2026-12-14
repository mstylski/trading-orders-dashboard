# PostgreSQL setup and SQL checks

The repository uses three PostgreSQL databases. They can share one PostgreSQL server.

| Database                    | Purpose                                                 | Setup                                                                                                                  |
| --------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `trading_orders`            | Standalone SQL queries and constraint tests             | Apply `db/init/01-schema.sql` and `db/init/02-seed.sql`. Docker Compose applies them automatically on an empty volume. |
| `trading_orders_prisma_dev` | Dashboard orders, reference data, accounts and sessions | Create the database, set `DATABASE_URL` and apply the Prisma migrations.                                               |
| `trading_orders_test`       | HTTP API and browser integration tests                  | Set `TEST_DATABASE_URL` and run `npm run db:test:setup`.                                                               |

Run the commands in this guide from the repository root. In PowerShell, use `npm.cmd` if the execution policy blocks `npm.ps1`. [Prisma setup and testing](../api/prisma/README.md)

## Start with Docker Compose

Install Docker with Compose v2 and start its Linux container engine. Install the Node.js dependencies from the repository root with `npm ci` to run the SQL tests. [Project prerequisites](../README.md#getting-started)

Copy `.env.example` to `.env` if needed. Set a nonempty `POSTGRES_PASSWORD` in the ignored `.env` or in the shell environment. Compose requires it before starting the service.

```bash
docker compose -f compose.database.yaml up -d --wait
docker compose -f compose.database.yaml ps
npm run test:db -- --docker
docker compose -f compose.database.yaml exec postgres psql -X -U trading -d trading_orders
```

Connect to `127.0.0.1:5432` as `trading` using the password supplied above and database `trading_orders`. Compose binds the host port to loopback. If port 5432 is occupied, set `POSTGRES_PORT` before starting Compose. For example, set `$env:POSTGRES_PORT = '5433'` in PowerShell and use port 5433 in any host-side connection settings, including the Prisma URLs if they target this server. The image uses `POSTGRES_PASSWORD` when initializing an empty volume. To change an existing role password, use PostgreSQL's `\password` command from `psql` and update the corresponding connection settings.

The healthcheck uses `pg_isready -h 127.0.0.1` to check TCP readiness. The temporary initialization server only accepts Unix socket connections, so it cannot satisfy this healthcheck before the schema and seed scripts finish.

The named volume `postgres_data` preserves data across `docker compose -f compose.database.yaml stop` and `docker compose -f compose.database.yaml down`. Start again with `docker compose -f compose.database.yaml up -d --wait`. The image runs `db/init/01-schema.sql` followed by `db/init/02-seed.sql` once per empty volume. To test changes to those scripts, use a fresh volume as described below. [Official PostgreSQL image documentation](https://hub.docker.com/_/postgres)

## Prisma migrations

Create an empty `trading_orders_prisma_dev` for the API and point `DATABASE_URL` to it in the root `.env`. Use `npm run db:migrate` to apply the committed migrations. [Prisma setup](../api/prisma/README.md#create-a-separate-database)

Migration `20261123000100_order_ownership_and_sessions` adds `users` and `sessions`, assigns existing orders and their history to `demo-a`, and scopes idempotency records by account. After applying the migration to an existing Prisma database, run `npm run db:users` to set the demo passwords from `DEMO_A_PASSWORD` and `DEMO_B_PASSWORD` and preserve trading history. The command revokes both demo accounts' existing sessions.

Use `npm run db:seed` when you intend to restore the fixture snapshot. It replaces orders and reference data, clears the associated closures and operation history, and assigns the 213 fixture orders to `demo-a`. [Migration and seed commands](../api/prisma/README.md#generate-migrate-and-seed)

An order is open until it has a row in `order_closures`. That row stores the saved closing price and time. Apply both owner and status filters when inspecting the orders shown on the dashboard. [Prisma order query](../api/prisma/README.md#inspecting-the-orders-sql-and-plan)

## Checking first-time initialization

Use a separate Compose project and an unused port to test a fresh volume without touching the normal database. After configuring the password, run in a separate PowerShell terminal:

```powershell
$env:COMPOSE_PROJECT_NAME = 'trading-orders-init-check-1'
$env:POSTGRES_PORT = '55432'
docker compose -f compose.database.yaml up -d --wait
npm run test:db -- --docker
docker compose -f compose.database.yaml logs postgres
docker compose -f compose.database.yaml down
```

Compose and the database tests use `COMPOSE_PROJECT_NAME`, so the tests target this isolated service. Check that initialization finishes before the final TCP server is ready and the service becomes healthy. Repeat with a new project name such as `trading-orders-init-check-2` and a free port to exercise another empty volume. `docker compose -f compose.database.yaml down` preserves each project's volume. The initialization scripts run once per empty volume.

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

- The schema preserves fixture identifiers. `contractType` becomes `contract_type`, `symbol` identifies an instrument, and `id` identifies an order.
- `orders.symbol` references `instruments.symbol`. `instruments.contract_type` references `contract_types.contract_type`. Updates and deletes of referenced keys are restricted. Foreign key columns have indexes.
- All fields are required. `side` allows only `BUY` and `SELL`. Contract size, order size and opening price must be positive and finite. Swap can be negative, zero or positive, and must be finite.
- `numeric` keeps decimal values exactly, including small swaps such as `-0.00000026`. No fixed scale rounds the fixture values.
- JSON `openTime` is Unix time in milliseconds. The seed stores the same instant as `timestamptz` with explicit UTC offsets. To return milliseconds later, use `(extract(epoch FROM open_time) * 1000)::bigint`.
- The seed contains **6 contract types, 108 instruments and 213 open orders**. The Prisma seed and verification also use the three JSON fixtures in `api/data`.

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
docker compose -f compose.database.yaml exec -T postgres psql -X -v ON_ERROR_STOP=1 -U trading -d trading_orders -f /workspace/db/queries.sql
docker compose -f compose.database.yaml exec -T postgres psql -X -v ON_ERROR_STOP=1 -U trading -d trading_orders -f /workspace/db/verify.sql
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

For a native PostgreSQL server, put `psql` on `PATH` or set `PSQL` to its full executable path. The test runner uses `PGHOST`, `PGPORT`, `PGUSER` and `PGDATABASE`, which default to `127.0.0.1`, `5432`, `trading` and `trading_orders`, respectively. Supply the password through `PGPASSWORD` or libpq's password file. The examples use `<local-postgres-password>` as a placeholder for your local password.

```powershell
$env:PSQL = 'C:\path\to\pgsql\bin\psql.exe'
$env:PGHOST = '127.0.0.1'
$env:PGPORT = '5432'
$env:PGUSER = 'trading'
$env:PGPASSWORD = '<local-postgres-password>'
$env:PGDATABASE = 'trading_orders'
npm run test:db
```

On Linux/macOS, an equivalent invocation is `PGPASSWORD='<local-postgres-password>' npm run test:db` with `psql` on `PATH`. The Docker option runs the client inside the Compose service using its configured `trading` user and `trading_orders` database; it does not need a host `psql` installation or host connection variables.

`verify.sql` checks seed/JOIN counts and **39 expected rejections**: both missing foreign keys, deletion and updates of referenced keys, zero order size, invalid side, negative opening price, infinite opening time, duplicate/zero/negative order IDs, zero and negative contract sizes, empty and whitespace-only instrument symbols, `NaN` and both infinities in every numeric column, and `NULL` in all 11 required columns across the three tables. Each case catches its expected SQLSTATE (`23503`, `23001`, `23514`, `23505`, or `23502`); a different error fails the command. Expected rejections print `PASS` notices. Unexpected acceptance raises an exception and makes the command exit with an error. All constraint checks run in a transaction that is rolled back.

The read-only fixture comparison checks all fields, including swaps and timestamps converted back to Unix milliseconds. Numeric JSON tokens are compared as exact decimal values without rounding through JavaScript `number`. Any difference, SQL error, connection error or missing executable gives a nonzero exit status. These tests use the existing initialized database and never reset or reseed it.

For HTTP and browser tests, set `TEST_DATABASE_URL` to `trading_orders_test` on a loopback host (`localhost`, `127.0.0.1` or `[::1]` in the URL). Set `DEMO_A_PASSWORD` and `DEMO_B_PASSWORD`, then run `npm run db:generate` and `npm run db:test:setup` to create, migrate and restore the test snapshot. Run `npm run test:api` and `npm run test:e2e` one at a time, then run `npm run db:test:verify` to check the fixture state. [Dedicated integration database setup](../api/prisma/README.md#dedicated-integration-database)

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

For a new data directory, initialize the cluster in PowerShell. Replace `<local-postgres-password>` with your local password.

```powershell
$pgBin = Join-Path (Get-Location) 'tmp/postgresql/pgsql/bin'
$env:PGPASSWORD = '<local-postgres-password>'
$passwordFile = Join-Path (Get-Location) 'tmp/postgresql/password.txt'
[System.IO.File]::WriteAllText($passwordFile, $env:PGPASSWORD)
& "$pgBin/initdb.exe" -D tmp/postgresql/data -U trading "--pwfile=$passwordFile" --auth=scram-sha-256 --encoding=UTF8 --locale=C
$initExitCode = $LASTEXITCODE
Remove-Item -LiteralPath $passwordFile
if ($initExitCode -ne 0) { throw 'PostgreSQL initialization failed.' }
Add-Content tmp/postgresql/data/postgresql.conf "`nlisten_addresses = '127.0.0.1'`nport = 5432`ntimezone = 'UTC'"
& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -l tmp/postgresql/server.log -w start
```

To run the standalone SQL examples and tests, create `trading_orders` and load both SQL scripts in the same terminal.

```powershell
& "$pgBin/createdb.exe" -h 127.0.0.1 -U trading trading_orders
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U trading -d trading_orders -f db/init/01-schema.sql
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U trading -d trading_orders -f db/init/02-seed.sql
```

To start the existing portable cluster after restarting Windows, set `DATABASE_URL` in `.env` and run the following command.

```powershell
npm.cmd run db:start
```

`db:start` looks for the existing cluster in `tmp/postgresql/data` and PostgreSQL executables in `tmp/postgresql/pgsql/bin`. It takes the port from `DATABASE_URL` and checks readiness on `127.0.0.1`. If PostgreSQL is already accepting connections on that address and port, the script exits successfully. If startup fails, check `tmp/postgresql/native-<port>.log`. Start PostgreSQL before the API. Set `TEST_DATABASE_URL` to the actual test instance and port. [Prisma setup](../api/prisma/README.md#create-a-separate-database)

Run the same automated verification, inspect the queries and open an interactive session:

```powershell
$pgBin = Join-Path (Get-Location) 'tmp/postgresql/pgsql/bin'
$env:PSQL = Join-Path $pgBin 'psql.exe'
$env:PGPORT = '5432' # Use the port of the PostgreSQL instance you want to verify.
$env:PGPASSWORD = '<local-postgres-password>' # Use your local PostgreSQL password.
npm.cmd run test:db
& "$pgBin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $env:PGPORT -U trading -d trading_orders -f db/queries.sql
& "$pgBin/psql.exe" -X -h 127.0.0.1 -p $env:PGPORT -U trading -d trading_orders
```

Stop the portable server with `& "$pgBin/pg_ctl.exe" -D tmp/postgresql/data -m fast -w stop`. To run both servers at once, give Compose and the portable server different host ports.
