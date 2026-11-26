import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

function startLocalDatabase() {
  if (process.platform !== 'win32') {
    throw new Error('db:start is for the portable Windows PostgreSQL installation.');
  }

  const database = URL.parse(process.env['DATABASE_URL'] ?? '');
  const host = '127.0.0.1';
  if (
    !database ||
    !['postgres:', 'postgresql:'].includes(database.protocol) ||
    ![host, 'localhost'].includes(database.hostname)
  ) {
    throw new Error('Set DATABASE_URL to a local PostgreSQL URL in .env.');
  }

  const port = database.port || '5432';
  const directory = resolve('tmp/postgresql');
  const bin = join(directory, 'pgsql', 'bin');
  const data = join(directory, 'data');
  const pgCtl = join(bin, 'pg_ctl.exe');
  const pgIsReady = join(bin, 'pg_isready.exe');
  if (![pgCtl, pgIsReady, join(data, 'PG_VERSION')].every((path) => existsSync(path))) {
    throw new Error(
      'The portable PostgreSQL binaries or existing data are missing from tmp/postgresql.',
    );
  }

  const ready = spawnSync(pgIsReady, ['-h', host, '-p', port, '-t', '2', '-q']);
  if (ready.error) throw ready.error;
  if (ready.status === 0) {
    console.log(`PostgreSQL is already accepting connections on ${host}:${port}.`);
    return;
  }

  const log = join(directory, `native-${port}.log`);
  const start = spawnSync(
    pgCtl,
    ['-D', data, '-l', log, '-o', `-p ${port} -h ${host}`, '-w', 'start'],
    {
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  if (start.error) throw start.error;
  if (start.status !== 0) throw new Error(`PostgreSQL did not start. Check ${log}.`);
  console.log(`PostgreSQL is ready on ${host}:${port}.`);
}

try {
  startLocalDatabase();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
