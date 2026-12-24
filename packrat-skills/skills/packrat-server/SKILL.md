---
name: packrat-server
description: >-
  Deploy, configure, administer, troubleshoot, and automate the PackRat artifact
  repository server: Docker Compose and Node daemon setup, environment variables
  (PORT, HOST, PACKRAT_TRUST_PROXY, PACKRAT_ALLOW_INSECURE_HTTP, PACKRAT_DATA_ROOT,
  DATABASE_URL), auth CLI account recovery,
  local and OIDC sign-in, RBAC roles, permission rules, OIDC group mappings,
  service accounts, and API keys (with optional read-only ceiling), Maven
  repository management and safe Maven/OCI deletion, audit log monitoring, public
  Agent Skills Discovery endpoints (/.well-known/agent-skills/index.json for
  npx skills) and skills archive API, and the Streamable HTTP MCP endpoint (/mcp).
  Use whenever the user asks about running, operating, securing, debugging, or
  integrating LLMs with a PackRat server.
---

# PackRat Server Administration & Operations (`packrat-server`)

PackRat (`@quantgebra/packrat-server`) is a self-hosted artifact repository built on Express 5 with a server-rendered Mustache Web UI, native package-manager wire protocols (Maven, npm, NuGet, PyPI, OCI, Generic Artifacts), public Agent Skills Discovery v0.2.0 endpoints (`/.well-known/agent-skills/*` and `/.well-known/skills/*`, plus `/api/skills*` fallback), and a stateless Streamable HTTP MCP endpoint (`/mcp`).

Artifact and staging blobs always live on disk under `PACKRAT_DATA_ROOT` (`/data` in Docker), while metadata, accounts, sessions, keys, transactions, download counters, and audit events live in SQLite (`<dataRoot>/packrat.db` by default) or Postgres (`DATABASE_URL=postgres://...`).

*(For configuring Maven, npm, NuGet, PyPI, OCI, Generic Artifacts, or the `packrat` CLI to consume and publish packages, use the `packrat-packages` skill.)*

---

## 1. Running the Server & Environment Variables

### Local Development / Production Node Process

```bash
# Development with hot reload (reads packrat-server/.env.dev):
pnpm --filter @quantgebra/packrat-server dev

# Production build & start:
pnpm --filter @quantgebra/packrat-server build
pnpm --filter @quantgebra/packrat-server start
```

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `3000` | TCP port the HTTP server listens on (`1`–`65535`). |
| `HOST` | *(all interfaces)* | Optional bind address (`0.0.0.0` in Docker, `127.0.0.1` behind a local reverse proxy). |
| `PACKRAT_TRUST_PROXY` | `false` | Reverse-proxy trust for `X-Forwarded-*` client IP, host, and scheme resolution (`1` behind one Nginx/Caddy/Traefik hop, `loopback`, or subnet CIDR). |
| `PACKRAT_DATA_ROOT` | `packrat-server/` *(or `/data` in Docker)* | Root directory holding `blobs/`, `oci/`, and (when `DATABASE_URL` is unset) `packrat.db`. |
| `DATABASE_URL` | *(unset -> SQLite)* | Optional `postgres://...` connection URL for multi-process or external Postgres deployments. |
| `PACKRAT_ALLOW_INSECURE_HTTP` | `false` | Set `true` (`1`) only in local plain-HTTP development to omit the `Secure` flag on `packrat_session` cookies. |
| `STATIC_CACHE` | `true` | Set `false` (or `0`) in local development so browser CSS/JS asset edits serve with `Cache-Control: no-store`. |
| `NODE_ENV` | `production` in Docker | When `test`, disables the hourly background abandoned-transaction / unreferenced-blob cleanup timer. |

### Docker & Docker Compose (`docker/`)

- Runs unprivileged (never `root`) with `tini` as PID 1 and `/data` as the single persistent volume. Defaults to **uid `10002`, gid `10002`**, and supports any deployment-time host `UID:GID` via `PACKRAT_UID` and `PACKRAT_GID` (`user: "${PACKRAT_UID:-10002}:${PACKRAT_GID:-10002}"` in `compose.yaml`, backed by `libnss_wrapper` in `/workspace/entrypoint.sh`).
- On Linux hosts, create the bind-mounted directory owned by your chosen `PACKRAT_UID:PACKRAT_GID` (`10002:10002` by default) before starting Compose:
  ```bash
  sudo install -d -o 10002 -g 10002 -m 750 docker/data
  docker compose -f docker/compose.yaml up -d
  docker compose -f docker/compose.yaml logs packrat
  ```

---

## 2. First Boot, Account Recovery (`auth` CLI) & Access Control

Authentication is **always enforced** on PackRat (except `GET /health`, `GET /api/features`, public `GET /.well-known/agent-skills/*` and `/.well-known/skills/*` discovery routes, and sign-in/invite routes).

1. **First boot**:
   - When the database has zero user accounts, PackRat automatically creates local user `admin` in the `administrators` role and prints a **one-time password setup URL** (`/invite/<token>`) to stdout.
2. **CLI account & lockout recovery** (runs against the same SQLite `packrat.db` or `DATABASE_URL`, even while the server is running):
   ```bash
   # Generate a one-time password reset link for an existing local user:
   node packrat-server/dist/main.js auth reset-link admin

   # Create an invite link for a new local user:
   node packrat-server/dist/main.js auth create-invite alice --name "Alice Example"
   ```
   *(In Docker: `docker compose -f docker/compose.yaml exec packrat node dist/main.js auth reset-link admin`.)*
3. **Unified account, service-account & API key model**:
   - **Browser sessions** (`/auth/login` via local password or OIDC provider): Human browsing and administration (`/account` shows your account and effective role traces). Browser sessions never publish packages directly; users in the `administrators` role (or a role with an `admin` rule) can manage authentication (`/admin/auth`), roles & permission rules (`/admin/roles`), users & service accounts (`/admin/users`), Maven repositories, unused Maven and OCI repository deletions, PyPI withdrawals, and `/monitoring` audit logs.
   - **Personal API keys (`pr_...`)**: Self-service on **Integrate -> API keys** (`/account/keys`, multiple named keys per user, optional expiration in days, optional **read-only ceiling**). Act as their owner across package repositories, `/api/skills*`, and `/mcp`, inheriting the owner's RBAC publish roles unless capped as read-only.
   - **Service accounts & CI API keys (`pr_...`)**: Administrators create non-interactive service accounts (`service:<username>`) on **Admin -> Users** (`/admin/users/service-accounts/new`), grant them server-made repository publish roles (`publish:all`, `publish:maven:releases`, `publish:npm:main`, `publish:oci:main`, etc.) or custom sub-path publish rules on **Admin -> Roles** (`/admin/roles`), and issue named API keys for them on `/account/keys/new`.

---

## 3. Installing Version-Matched Skills & Connecting MCP

Every running PackRat server publishes a public Agent Skills Discovery v0.2.0 index (`/.well-known/agent-skills/index.json` and `/.well-known/skills/index.json`), an offline `.tar.gz` fallback (`/api/skills.tar.gz` and `/llm-tools/skills.tar.gz`), and a stateless Streamable HTTP MCP endpoint (documented interactively in the Web UI under **Integrate -> LLM tools** at `/llm-tools`):

```bash
# Install all shipped PackRat skills globally across detected coding agents:
npx skills add https://packrat.example -g --skill '*' -y

# Or choose specific agents / skills interactively:
npx skills add https://packrat.example -g

# Refresh installed skills anytime after PackRat upgrades:
npx skills update -g
```

*(Offline / `curl` fallback when `npx` or public registry access is unavailable: store `PACKRAT_API_KEY=pr_...` in `~/.config/packrat/credentials.env` with mode `600`, then run `(. ~/.config/packrat/credentials.env && curl -fsSL -H "Authorization: Bearer ${PACKRAT_API_KEY:?}" https://packrat.example/api/skills.tar.gz) | tar -xz -C ~/.agents/skills` and symlink `~/.agents/skills/{packrat-packages,packrat-server}` into your agent skill folders.)*

- **MCP Endpoint**: `https://packrat.example/mcp` (Streamable HTTP transport, authenticated with `Authorization: Bearer pr_...`, exposing read-only catalog, version, file/checksum, metadata, and transaction provenance tools).

---

## Progressive References (Read for Details)

- **[Administration & Troubleshooting Guide](./references/admin-and-troubleshooting.md)** — Reverse-proxy setup, OIDC providers (`/admin/auth`), RBAC publish roles, custom permission rules & group mappings (`/admin/roles`), users & service accounts (`/admin/users`), API keys (`/account/keys`), creating Maven repositories & deleting unused Maven releases or OCI repositories, `/monitoring` audit log diagnosis, and background transaction/blob cleanup.
- **[HTTP API & MCP Integration Reference](./references/api-and-mcp.md)** — Server endpoints (`/health`, `/.well-known/agent-skills/*`, `/api/skills`, `/api/skills.tar.gz`, `/mcp`), complete catalog of every MCP tool and its input schema, and ready-to-paste client configs for Claude Code, Antigravity, and Kimi Code.
