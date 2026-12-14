import { spawnSync } from 'node:child_process';
import {
  openSync,
  closeSync,
  mkdirSync,
  chmodSync,
  readFileSync,
  readSync,
  writeFileSync,
  lstatSync,
  linkSync,
  unlinkSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { resolve, dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

export const compose = process.env['STACK_COMPOSE_ARGS']
  ? JSON.parse(process.env['STACK_COMPOSE_ARGS'])
  : [
      'compose',
      '--env-file',
      '.env.docker',
      '-p',
      'trading-orders-demo',
      '-f',
      'compose.yaml',
      '-f',
      'compose.local.yaml',
    ];

export function docker(args, options = {}) {
  const result = spawnSync('docker', [...compose, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (result.error || result.status !== 0) {
    const error = new Error('Database/Compose command failed; inspect restricted container logs.');
    error.exitCode = result.status;
    throw error;
  }
  return result.stdout;
}

export function containerExitCode(service) {
  const ids = docker(['ps', '-a', '-q', service]).trim().split(/\r?\n/);
  if (ids.length !== 1 || !/^[a-f0-9]{12,64}$/.test(ids[0]))
    throw new Error('Expected exactly one completed migration container.');
  const result = spawnSync('docker', ['inspect', '--format', '{{.State.ExitCode}}', ids[0]], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !/^\d+\s*$/.test(result.stdout))
    throw new Error('Cannot inspect migration container exit code.');
  return Number(result.stdout.trim());
}

function checksum(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    // Hash from a descriptor with bounded memory even for large local databases.
    const buffer = Buffer.alloc(1024 * 1024);
    let size;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

export function backup(file, execute = docker) {
  const path = resolve(file);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const partial = path + '.' + randomUUID() + '.partial';
  // Refuse to overwrite any existing archive or checksum, including symlinks.
  for (const candidate of [path, path + '.sha256']) {
    try {
      lstatSync(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Backup destination already exists.');
  }
  const fd = openSync(partial, 'wx', 0o600);
  try {
    execute(
      [
        'exec',
        '-T',
        'db',
        'sh',
        '-ec',
        'PGPASSWORD="$BACKUP_PASSWORD" pg_dump -h 127.0.0.1 -U trading_backup -d "$POSTGRES_DB" -Fc --no-owner --no-acl',
      ],
      { stdio: ['ignore', fd, 'pipe'] },
    );
    closeSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(partial);
    throw error;
  }
  try {
    if (lstatSync(partial).size === 0) throw new Error('Empty backup refused.');
    const input = openSync(partial, 'r');
    try {
      execute(['exec', '-T', 'db', 'pg_restore', '--list'], { stdio: [input, 'pipe', 'pipe'] });
    } finally {
      closeSync(input);
    }
    writeFileSync(path + '.sha256', checksum(partial) + '\n', { flag: 'wx', mode: 0o600 });
    // Publishing by hard link is atomic and refuses an existing destination.
    try {
      linkSync(partial, path);
    } catch (error) {
      unlinkSync(path + '.sha256');
      throw error;
    }
  } finally {
    unlinkSync(partial);
  }
  return path;
}

export function restore(file, name, execute = docker) {
  // Never restore over an existing/application database. createdb must succeed.
  if (!/^trading_orders_restore_[a-z0-9_]{1,40}$/.test(name))
    throw new Error('Use a new trading_orders_restore_* database.');
  const path = resolve(file);
  for (const candidate of [path, path + '.sha256']) {
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Expected regular backup files.');
  }
  if (readFileSync(path + '.sha256', 'utf8') !== checksum(path) + '\n')
    throw new Error('Backup checksum mismatch; restore refused.');
  const archive = openSync(path, 'r');
  try {
    execute(['exec', '-T', 'db', 'pg_restore', '--list'], { stdio: [archive, 'pipe', 'pipe'] });
  } finally {
    closeSync(archive);
  }
  execute([
    'exec',
    '-T',
    'db',
    'sh',
    '-ec',
    'createdb -U "$POSTGRES_USER" --owner=trading_migrator "$1"',
    'sh',
    name,
  ]);
  const fd = openSync(path, 'r');
  try {
    execute(
      [
        'exec',
        '-T',
        'db',
        'sh',
        '-ec',
        'pg_restore -U "$POSTGRES_USER" -d "$1" --role=trading_migrator --exit-on-error --single-transaction --no-owner --no-acl',
        'sh',
        name,
      ],
      { stdio: [fd, 'pipe', 'pipe'] },
    );
  } finally {
    closeSync(fd);
  }
  execute(['run', '--rm', '--no-deps', '-e', `POSTGRES_DB=${name}`, 'database-access']);
  const check = openSync(new URL('./restore-check.sql', import.meta.url), 'r');
  try {
    execute(
      [
        'exec',
        '-T',
        'db',
        'sh',
        '-ec',
        'psql -X -U "$POSTGRES_USER" -d "$1" -v ON_ERROR_STOP=1',
        'sh',
        name,
      ],
      { stdio: [check, 'pipe', 'pipe'] },
    );
  } finally {
    closeSync(check);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'backup' && process.argv[3]) backup(process.argv[3]);
    else if (process.argv[2] === 'restore' && process.argv[3])
      restore(process.argv[3], process.argv[4] ?? '');
    else
      throw new Error(
        'Usage: node ops/database.mjs backup FILE | restore FILE trading_orders_restore_NAME',
      );
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
