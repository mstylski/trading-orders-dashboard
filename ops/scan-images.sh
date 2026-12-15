#!/usr/bin/env bash
set -euo pipefail
# Review scanner and application base image pins manually when updates are needed.
# Never print secrets/config or scan a live production filesystem.
scanner='trading-orders-scanner:ci'
# Docker Desktop expects Windows bind sources, while container paths must stay
# literal. Git Bash otherwise rewrites /workspace and the Docker socket path.
workspace=$PWD
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    workspace=$(pwd -W)
    export MSYS_NO_PATHCONV=1
    ;;
esac
docker build -f docker/scanner.Dockerfile -t "$scanner" .
cache=$(docker volume create)
trap 'docker volume rm "$cache" >/dev/null' EXIT
# The root lockfile describes every application dependency. Mount only its two
# manifests: traversing a Windows checkout also visits unrelated local artifacts.
docker run --rm \
  -v "$workspace/package.json:/workspace/package.json:ro" \
  -v "$workspace/package-lock.json:/workspace/package-lock.json:ro" \
  -v "$cache:/root/.cache/" "$scanner" \
  fs --scanners vuln --severity HIGH,CRITICAL --exit-code 1 \
  --offline-scan --disable-telemetry --skip-version-check \
  /workspace
for service in api ssr migrate; do
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$cache:/root/.cache/" "$scanner" image --image-src docker --scanners vuln \
    --severity HIGH,CRITICAL --exit-code 1 \
    --offline-scan --disable-telemetry --skip-version-check "trading-orders-$service:ci"
done
docker run --rm --entrypoint node trading-orders-migrate:ci -e \
  "const fs=require('node:fs'); for(const name of ['seed.ts','seed-safety.ts']) if(fs.existsSync('/app/api/prisma/'+name)) process.exit(1)"
