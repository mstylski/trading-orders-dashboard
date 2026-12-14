import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { format } from 'prettier';

const root = resolve(import.meta.dirname, '..');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const bashAvailable = spawnSync(bash, ['--version'], { windowsHide: true }).status === 0;

test('workflows parse, retain action pins and provide verification without remote delivery', async () => {
  const directory = join(root, '.github/workflows');
  const files = readdirSync(directory).sort();
  assert.deepEqual(files, ['ci.yml', 'security.yml']);
  for (const file of files) {
    const workflow = readFileSync(join(directory, file), 'utf8');
    await format(workflow, { parser: 'yaml' });
    assert.match(workflow, /permissions:\s+contents: read/);
    assert.match(workflow, /persist-credentials: false/);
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
  assert.match(ci, /run: bash ops\/scan-images.sh/);
  assert.match(ci, /if: always\(\)/);
  assert.doesNotMatch(ci, /images\.tar|release\/|needs: verify/);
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
