import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CI_COMPOSE_ARGS, assertCiStack } from './ci-stack.mjs';

test('failure injection permits only the known disposable Compose project', () => {
  assert.doesNotThrow(() => assertCiStack([...CI_COMPOSE_ARGS]));
  for (const spoofed of [
    [...CI_COMPOSE_ARGS, '-p', 'trading-orders-production'],
    [...CI_COMPOSE_ARGS, '--project-name', 'trading-orders-production'],
    [...CI_COMPOSE_ARGS, '-f', 'compose.production.yaml'],
    ['compose', '--env-file', 'trading-orders-ci', '-p', 'trading-orders-production'],
    ['compose', '-p', 'trading-orders-ci', '-f', 'compose.production.yaml'],
    null,
  ]) {
    assert.throws(() => assertCiStack(spoofed), /exact isolated CI project/);
  }
});
