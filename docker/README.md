# Local container image maintenance

Base images use multi-platform manifest digests, so the same reviewed reference
is used on every build. Docker Hub publishes the digests for the pinned tags.

| Image                        | Manifest digest                                                           | Source                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `node:24.21.0-alpine3.24`    | `sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1` | [Docker Hub](https://hub.docker.com/v2/namespaces/library/repositories/node/tags/24.21.0-alpine3.24) |
| `postgres:18.6-bookworm`     | `sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5` | [Docker Hub](https://hub.docker.com/v2/repositories/library/postgres/tags/18.6-bookworm)     |
| `caddy:2.10.2-alpine`        | `sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d` | [Docker Hub](https://hub.docker.com/v2/repositories/library/caddy/tags/2.10.2-alpine)        |
| `aquasec/trivy:0.69.3`       | `sha256:bcc376de8d77cfe086a917230e818dc9f8528e3c852f7b1aff648949b6258d1c` | [Docker Hub](https://hub.docker.com/v2/repositories/aquasec/trivy/tags/0.69.3)               |

Actions are pinned to full commits obtained from their publishers' release
pages: [checkout v4.3.1](https://github.com/actions/checkout/releases/tag/v4.3.1),
[setup-node v4.4.0](https://github.com/actions/setup-node/releases/tag/v4.4.0),
[upload-artifact v4.6.2](https://github.com/actions/upload-artifact/releases/tag/v4.6.2).
Review Dependabot's weekly updates for npm, Actions, Dockerfiles and Compose;
pins require ongoing updates when vulnerabilities are fixed upstream.

CI scans the lockfile and all three tested application images as a required verification step. `ops/scan-images.sh` rejects HIGH/CRITICAL vulnerabilities and
scanner/database-download errors; it uses a fresh vulnerability database and
does not upload application files or local secret configuration as artifacts.
Dependency matching runs locally with `--offline-scan`; vulnerability database
updates remain enabled. `--disable-telemetry` and `--skip-version-check` disable
usage telemetry and update notices. These flags are supported by the pinned
[Trivy 0.69.3 CLI](https://github.com/aquasecurity/trivy/blob/v0.69.3/pkg/flag/scan_flags.go).
The scheduled security workflow rebuilds and scans weekly to detect newly
disclosed vulnerabilities. Run it manually after major security advisories.
Neither a passing static check nor these configuration files prove that a scan
has run: retain the successful Actions URL as acceptance evidence.

The migration image starts from a fresh base and copies only migration and
non-destructive initialization entry points. Developer seed sources are absent
from every layer of the resulting image. Its production Prisma configuration
has no seed command.

API, SSR and migration stages inherit available Alpine package updates from
their base stages. The final images remove the base image's unused global
npm/Yarn installations. Startup, migration and initialization run Node entry
points directly. The image scan checks only
local, tested images (`--image-src docker`); the lockfile scan mounts only
`package.json` and `package-lock.json`, rather than traversing local caches.
Builds run sequentially and remove npm download caches before committing layers.
Allow roughly 20 GB of free disk space for clean local CI and its build cache.

The HIGH/CRITICAL gate does not ignore unfixed findings. A passing lockfile audit
does not imply a passing OS image scan: vendor-deferred or source-package
findings remain visible and can fail CI pending a reviewed remedy.

## Previous Debian Bookworm scan

The 2026-12-12 Trivy 0.69.3 scan reported **8 HIGH and 1 CRITICAL per image** on
the previous Debian Bookworm base. Bookworm had no available fixed versions for
these entries at the time. This scan prompted the switch to Alpine 3.24 for
API, SSR and migration images.

| Finding                   | Installed package(s)                 | Vendor evidence                                                                                                                                |
| ------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| CVE-2026-41992            | gzip                                 | [Debian: postponed, minor issue](https://security-tracker.debian.org/tracker/CVE-2026-41992)                                                   |
| CVE-2026-54369            | libacl1                              | [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2026-54369)                                                                   |
| CVE-2026-16742            | libsystemd0, libudev1                | [Debian: systemd-homed issue, postponed](https://security-tracker.debian.org/tracker/CVE-2026-16742)                                           |
| CVE-2025-69720            | libtinfo6, ncurses-base, ncurses-bin | [Debian: infocmp CLI issue, no DSA](https://security-tracker.debian.org/tracker/CVE-2025-69720)                                                |
| CVE-2026-9538             | perl-base                            | [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2026-9538)                                                                    |
| CVE-2023-45853 (CRITICAL) | zlib1g                               | [Debian: vulnerable contrib/minizip is not built into the affected binary package](https://security-tracker.debian.org/tracker/CVE-2023-45853) |

Refresh OS package layers without the build cache when new vendor patches
become available. Local reports from the Bookworm scan are under ignored
`tmp/review12-images-*`.

On 2026-12-11, the full lockfile audit identified 12 HIGH and one CRITICAL
package findings. Temporary, exact `package.json` overrides apply compatible
fixes without changing Angular or Prisma major versions or downgrading Prisma.
The public npm registry metadata and advisory patched ranges were checked
before selecting these versions:

| Override                       | Version  | Advisory                                                                                                                                                   |
| ------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@angular/build` → `vite`      | `8.3.3`  | [Editor command handling](https://github.com/advisories/GHSA-587h-7wmj-h5pm)                                                                               |
| `@modelcontextprotocol/server` | `2.3.0`  | [Shared transports](https://github.com/advisories/GHSA-jm63-cq47-j5jp), [validation memory exhaustion](https://github.com/advisories/GHSA-46jr-4wx8-v453)  |
| `cross-spawn`                  | `7.1.2`  | [Windows command injection](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [command/path handling](https://github.com/advisories/GHSA-w3gc-668g-rf8f) |
| `effect`                       | `3.22.6` | [TemplateLiteral regex denial of service](https://github.com/advisories/GHSA-7589-6fvf-x4pw); first patched version `3.22.1`                               |
| `multer`                       | `2.5.0`  | [File-filter teardown denial of service](https://github.com/advisories/GHSA-q7qp-rjg7-q26m)                                                                |
| `undici`                       | `8.12.2` | [Decompression denial of service](https://github.com/advisories/GHSA-xjj6-f33q-929c), [TLS validation](https://github.com/advisories/GHSA-2m5v-pch6-74hx)  |
| `ws`                           | `8.23.2` | [Unbounded pong buffering](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)                                                                              |
| `zod`                          | `4.6.7`  | [Constrained-collection memory exhaustion](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)                                                              |

The MCP server update also installs its matching `@modelcontextprotocol/core`
`2.3.0`. The `cross-spawn` advisories concern Windows subprocess handling;
the shared lockfile also covers native Windows development and test tooling.
The repeated full-lock audit reports zero HIGH/CRITICAL and 11 MODERATE
findings. This is separate from the required image scan and application tests.

Review overrides with each Dependabot parent update. Remove an override when
the parent resolves a patched dependency on its own, regenerate the lockfile,
and run the full audit, CI and image scans before merging. Keep the Prisma
`effect` override until `@prisma/config` replaces its exact vulnerable pin;
do not accept the audit tool's suggested downgrade to Prisma 6 as a fix.

Compose CPU/RAM limits are local defaults. Adjust them if Docker Desktop
needs more resources. Only the proxy listens on loopback; the application and
database use the private Compose network. No domain, DNS, registry credentials
or public certificate is required. CI additionally tests Secure cookies and WSS
with Caddy's local CA, trusted only by the test client.
