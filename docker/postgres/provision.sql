-- Run as the cluster administrator before/after migrations. Re-runnable on both
-- a new database and a database previously owned by the bootstrap superuser.
\set ON_ERROR_STOP on
\getenv migrator_password MIGRATOR_PASSWORD
\getenv runtime_password RUNTIME_PASSWORD
\getenv backup_password BACKUP_PASSWORD
BEGIN;
SELECT 'CREATE ROLE ' || quote_ident(name) || ' LOGIN'
FROM (VALUES ('trading_migrator'), ('trading_runtime'), ('trading_backup')) AS roles(name)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec

ALTER ROLE trading_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
ALTER ROLE trading_runtime NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
ALTER ROLE trading_backup NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
SELECT format('REVOKE %I FROM %I', parent.rolname, child.rolname)
FROM pg_auth_members membership
JOIN pg_roles parent ON parent.oid = membership.roleid
JOIN pg_roles child ON child.oid = membership.member
WHERE child.rolname IN ('trading_migrator', 'trading_runtime', 'trading_backup') \gexec
SELECT format('ALTER ROLE trading_migrator PASSWORD %L', :'migrator_password') \gexec
SELECT format('ALTER ROLE trading_runtime PASSWORD %L', :'runtime_password') \gexec
SELECT format('ALTER ROLE trading_backup PASSWORD %L', :'backup_password') \gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), current_user) \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC, trading_runtime, trading_backup, trading_migrator', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO trading_runtime, trading_backup, trading_migrator', current_database()) \gexec
-- Prisma's initial CREATE SCHEMA IF NOT EXISTS still checks this privilege.
SELECT format('GRANT CREATE ON DATABASE %I TO trading_migrator', current_database()) \gexec
ALTER SCHEMA public OWNER TO trading_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC, trading_runtime, trading_backup;
GRANT USAGE ON SCHEMA public TO trading_runtime, trading_backup;
-- Convert pre-existing app objects without touching other databases or schemas.
SELECT format('ALTER %s public.%I OWNER TO trading_migrator',
  CASE relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
    WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, relname)
FROM pg_class WHERE relnamespace = 'public'::regnamespace
  AND relkind IN ('r', 'p', 'S', 'v', 'm')
ORDER BY relkind = 'S' \gexec

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, trading_runtime, trading_backup;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, trading_runtime, trading_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO trading_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO trading_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE trading_migrator IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, trading_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE trading_migrator IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, trading_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE trading_migrator IN SCHEMA public GRANT SELECT ON TABLES TO trading_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE trading_migrator IN SCHEMA public GRANT SELECT ON SEQUENCES TO trading_backup;
-- Runtime cannot edit reference data, initialization state or migration history.
SELECT format('GRANT SELECT ON TABLE public.%I TO trading_runtime', relname)
FROM pg_class WHERE relnamespace = 'public'::regnamespace
  AND relname IN ('contract_types', 'instruments', 'users') AND relkind IN ('r', 'p') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO trading_runtime', relname)
FROM pg_class WHERE relnamespace = 'public'::regnamespace
  AND relname IN ('orders', 'order_creations', 'order_closures', 'order_closure_operations', 'sessions')
  AND relkind IN ('r', 'p') \gexec
SELECT format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO trading_runtime', relname)
FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'S'
  AND relname = 'orders_id_seq' \gexec
COMMIT;
