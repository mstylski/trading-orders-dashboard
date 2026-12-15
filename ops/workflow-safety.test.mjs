import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { format } from 'prettier';

const root = resolve(import.meta.dirname, '..');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const bashAvailable = spawnSync(bash, ['--version'], { windowsHide: true }).status === 0;

test('dependency updates have no Dependabot version-update configuration', () => {
  for (const extension of ['yml', 'yaml'])
    assert.equal(existsSync(join(root, '.github', 'dependabot.' + extension)), false);
});

test('workflows parse, retain action pins and provide verification without remote delivery', async () => {
  const directory = join(root, '.github/workflows');
  const files = readdirSync(directory).sort();
  assert.deepEqual(files, ['ci.yml', 'security.yml']);
  for (const file of files) {
    const workflow = readFileSync(join(directory, file), 'utf8');
    await format(workflow, { parser: 'yaml' });
    assert.match(workflow, /permissions:\s+contents: read/);
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /timeout-minutes: \d+/);
    for (const action of workflow.matchAll(/uses: ([^\s]+)/g))
      assert.match(action[1], /@[a-f0-9]{40}$/);
    assert.doesNotMatch(
      workflow,
      /packages:|secrets\.|docker (?:push|login)|ghcr\.io|\b(?:ssh|scp)\b|environment: production|continue-on-error/,
    );
  }
  const ci = readFileSync(join(directory, 'ci.yml'), 'utf8');
  assert.match(ci, /on:\s+pull_request:\s+push:/);
  assert.match(ci, /run: npm ci/);
  assert.match(ci, /run: npm run ci:local/);
  assert.doesNotMatch(ci, /scan-images\.sh|trivy|npm audit/i);
  assert.match(ci, /group: ci-\$\{\{ github\.ref \}\}\s+cancel-in-progress: true/);
  assert.match(ci, /if: always\(\)/);
  assert.match(ci, /logs --no-color --tail 200/);
  assert.match(ci, /down -v --remove-orphans/);
  assert.match(ci, /name: diagnostics-\$\{\{ github\.sha \}\}/);
  assert.match(ci, /retention-days: 7/);
  assert.doesNotMatch(ci, /images\.tar|release\/|needs: verify/);
});

test('security scanning runs weekly and on demand with fresh vulnerability data', () => {
  const security = readFileSync(join(root, '.github/workflows/security.yml'), 'utf8');
  assert.match(security, /on:\s+schedule:\s+- cron: '37 5 \* \* 1'\s+workflow_dispatch:/);
  assert.doesNotMatch(security, /^\s+(?:push|pull_request):/m);
  assert.match(security, /group: security-scan\s+cancel-in-progress: false/);
  for (const service of ['api', 'migrate', 'ssr'])
    assert(security.includes('-t trading-orders-' + service + ':ci .'));
  assert.match(security, /run: bash ops\/scan-images\.sh/);

  const script = readFileSync(join(root, 'ops/scan-images.sh'), 'utf8');
  assert.match(script, /set -euo pipefail/);
  assert.match(script, /docker volume create/);
  assert.match(script, /fs --scanners vuln/);
  assert.match(script, /image --image-src docker --scanners vuln/);
  assert.equal([...script.matchAll(/--severity HIGH,CRITICAL --exit-code 1/g)].length, 2);
  assert.doesNotMatch(script, /--skip-(?:db|java-db)-update|--ignore-unfixed/);
  assert.match(script, /for service in api ssr migrate/);
  assert.match(script, /--entrypoint node trading-orders-migrate:ci/);
  for (const file of ['seed.ts', 'seed-safety.ts']) assert(script.includes("'" + file + "'"));
});

for (const failure of ['fs', 'image', 'seed']) {
  test(
    `image scan rejects ${failure} failure and removes its cache`,
    { skip: !bashAvailable },
    () => {
      mkdirSync(join(root, 'tmp'), { recursive: true });
      const dir = mkdtempSync(join(root, 'tmp', 'scanner-test-'));
      try {
        const script = readFileSync(join(root, 'ops/scan-images.sh'), 'utf8');
        const shim = `
docker() {
  printf '%s\\n' "$*" >> "$MOCK_LOG"
  if [[ "$1 $2" == 'volume create' ]]; then printf 'disposable-cache\\n'; fi
  if [[ "$1" == run ]]; then
    case "$*" in
      *' fs '*) [[ "$MOCK_FAIL" != fs ]] || return 73;;
      *' image '*) [[ "$MOCK_FAIL" != image ]] || return 73;;
      *'--entrypoint node'*) [[ "$MOCK_FAIL" != seed ]] || return 73;;
    esac
  fi
  return 0
}
`;
        const log = join(dir, 'calls.log');
        const result = spawnSync(bash, ['-c', shim + '\n' + script], {
          cwd: dir,
          env: { ...process.env, MOCK_LOG: log, MOCK_FAIL: failure },
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(result.status, 73, result.stderr);
        const calls = readFileSync(log, 'utf8');
        assert.match(calls, /volume rm disposable-cache/);
        if (failure === 'fs') assert(!calls.includes(' image '));
        if (failure === 'image') assert(!calls.includes('--entrypoint node'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}
