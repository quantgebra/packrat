# `@quantgebra/packrat-server`

The PackRat artifact repository server: one lightweight Node.js service hosting **Maven**, **npm**, **NuGet v3**, **PyPI (PEP 503 / Twine)**, **OCI Distribution v1.1** (container images, Helm charts, WASM, SBOMs), and **generic build artifact** registries with atomic upload transactions, content-addressed SHA-256 blob storage, BarnOwl OIDC / local / API-key authentication and RBAC, a server-rendered Web UI, and a Streamable HTTP MCP server (`/mcp`).

## Quick start

Requires **Node.js 22.13+** (uses Node's built-in `node:sqlite` by default, or PostgreSQL when `DATABASE_URL` is set):

```bash
npm install --global @quantgebra/packrat-server
PACKRAT_DATA_ROOT=./packrat-data PORT=3000 packrat-server
```

On first start with an empty database, PackRat seeds the `admin` account in the `administrators` role and prints a one-time password-setup link to stdout.

## Account recovery CLI

Run `packrat-server auth` against the same database (`DATABASE_URL` or `<PACKRAT_DATA_ROOT>/packrat.db`), even while the server is running:

```bash
packrat-server auth create-invite alice --name "Alice"
packrat-server auth reset-link admin
packrat-server auth help
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | TCP port to listen on. |
| `HOST` | *(all interfaces)* | Optional bind address (for example `127.0.0.1` or `0.0.0.0`). |
| `PACKRAT_TRUST_PROXY` | `false` | Reverse-proxy trust for `X-Forwarded-*` client IP, host, and scheme resolution (`1` behind one Nginx/Caddy/Traefik hop, `loopback`, or subnet CIDR). |
| `PACKRAT_DATA_ROOT` | `./packrat-server` *(or package dir)* | Directory for `blobs/`, `oci/`, and default `packrat.db`. |
| `DATABASE_URL` | *(unset — uses SQLite)* | Optional `postgres://` or `postgresql://` connection URL. |
| `PACKRAT_ALLOW_INSECURE_HTTP` | `false` | Omit the `Secure` attribute on `packrat_session` cookies (`true`/`1`) for local plain-HTTP development. |
| `STATIC_CACHE` | `true` | Set `false` (`0`) in local development to serve static UI assets with `Cache-Control: no-store`. |

## Container image & documentation

PackRat is also published as a multi-stage container image at `ghcr.io/quantgebra/packrat`. For full deployment, authentication, protocol, and architecture documentation, see the main repository at [github.com/quantgebra/packrat](https://github.com/quantgebra/packrat) and the bundled guides under `docs/`.
