// Failure injection and volume cleanup must target the same fixed disposable
// project and files. A stray project-name token is not proof of isolation.
export const CI_COMPOSE_ARGS = Object.freeze([
  'compose',
  '--env-file',
  'ops/empty.env',
  '-p',
  'trading-orders-ci',
  '-f',
  'compose.yaml',
  '-f',
  'compose.local.yaml',
  '-f',
  'compose.ci.yaml',
]);

export function assertCiStack(args) {
  if (
    !Array.isArray(args) ||
    args.length !== CI_COMPOSE_ARGS.length ||
    !CI_COMPOSE_ARGS.every((value, index) => args[index] === value)
  )
    throw new Error('Failure injection requires the exact isolated CI project and configuration.');
}
