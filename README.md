# PackRat

PackRat is a lightweight, self-hosted artifact repository built on Express. It serves Maven releases, NuGet packages,
Python packages, npm packages, OCI images and artifacts, and generic versioned build artifacts. It runs as one Docker
container with one data volume: a SQLite database by default, or Postgres when configured.

## What it is

- A single Express application that speaks the wire protocols real package-management tooling already expects —
  `mvn`/Gradle-compatible Maven repository endpoints (`/maven/<repository>`, with `releases` by default)
  NuGet's v3 protocol (`/nuget/main/v3`), the npm registry protocol (`/npm/main`), and the OCI distribution protocol
  (`/v2`) — plus a generic, zip-based artifact store (`/artifacts/main`) for build outputs that don't fit another ecosystem.
- A companion browser UI (`/maven-ui`, `/oci-ui`, `/llm-tools`, `/account/keys`, `/account`, `/admin/auth`,
  `/admin/roles`, `/admin/users`, `/monitoring`) for humans to browse published packages, inspect download history,
  download agent skills and configure MCP clients, manage personal API keys, and — for administrators — manage OIDC
  providers, RBAC roles and permission rules, service accounts, and API keys.
- Artifact bytes live on disk; the database (SQLite by default, Postgres as an option) holds accounts, service accounts,
  sessions, API keys, RBAC roles and permission rules, audit history, transactions and the catalog of what was published
  — never the bytes.

## Who it's for

- CI pipelines (GitHub Actions, primarily) that publish Maven releases, npm/NuGet/PyPI packages, or OCI images as part
  of a build, authenticating with an API key issued to a repository-scoped service account rather than a human login.
- Engineers who need to browse what's been published, inspect an artifact's provenance (who built it, from which
  commit, when) — through the browser UI, signed in with an account of the server.
- Anyone who'd rather run a small, self-hosted repository tailored to their own audit workflow than
  operate a heavier general-purpose artifact manager.

## What it does

- **Maven**: releases through transactional multi-file uploads (jar/pom/checksums/classified artifacts, staged then
  committed atomically). Every checksum is validated against the actual uploaded bytes at commit time, not just
  trusted from the client. Snapshots and promotion are not supported for now: a `-SNAPSHOT` deploy is refused with
  `snapshots_not_supported`.
- **NuGet**: a v3-protocol feed (service index, package content, flat container) that standard NuGet/`dotnet`
  tooling can push to and restore from directly.
- **npm**: a registry (`/npm/main`) that `npm publish` and `npm install` use directly, with an upload key as the
  registry's `_authToken`; scoped and unscoped packages, sealed versions, and package documents generated from the
  catalog. See [npm packages](packrat-server/docs/npm/README.md).
- **OCI**: a private distribution registry (`/v2`) for container images, Helm charts and other OCI artifacts, with
  resumable digest-checked uploads, multi-architecture indexes, mutable tags and byte-range pulls. Its browser catalog
  (`/oci-ui`) lists repositories, tags and manifests and supplies pull-by-tag and pull-by-digest commands. See
  [OCI registry](packrat-server/docs/oci/README.md).
- **Generic artifacts**: a package/version/artifact model for build outputs that aren't Maven or NuGet coordinates —
  zip bundles of build outputs, with build-info metadata (source commit, tool versions) attached per version. A
  generic package is only a generic package; to publish a NuGet package, push one to the NuGet feed.
- **Browsing and auditing**: a web UI listing every published Maven release and its provenance, an
  audit-log viewer, and self-service API-key management for each user.
- **Access control**: local password accounts and OIDC providers for the browser UI (`/admin/auth`), with RBAC roles,
  permission rules, and provider-group mappings managed at `/admin/roles`, and users and non-interactive service
  accounts managed at `/admin/users`. PackRat maintains server-made repository publish roles (`publish:all`,
  `publish:maven:releases`, `publish:npm:main`, `publish:oci:main`, etc.) alongside custom sub-path publish rules.
  Signed-in users mint multiple named `pr_...` API keys on `/account/keys` (with optional expiration and optional
  read-only ceiling), while administrators also issue named keys for service accounts (`service:<username>`). Secrets
  are revealed once and only their SHA-256 hashes are stored, with last-used timestamps tracked and per-key revocation
  or whole-account disablement at any time. Administrators can delete unused Maven releases or packages when they have
  no recorded downloads or same-repository dependents, and administrators or scoped OCI publish keys can soft-delete
  unused OCI repositories (with zero recorded pulls) while leaving shared CAS blobs intact.
- **Agent skills and MCP**: ships version-matched agent skills (`@quantgebra/packrat-skills`: `packrat-packages` and
  `packrat-server`, installable directly from a running server with `npx skills add <server-url>` via
  `/.well-known/agent-skills/index.json` or downloadable as `/api/skills.tar.gz`) and a built-in read-only Streamable
  HTTP Model Context Protocol endpoint (`/mcp`) documented at `/llm-tools`.

## Why

- **Protocol-compatible, not protocol-reinvented.** Publishing and consuming artifacts should work with the tools
  teams already use — `mvn deploy`, `dotnet nuget push`, `npm publish` — rather than requiring a bespoke client.
- **One container, one volume.** The default installation keeps its SQLite database and every repository's files
  under `/data`; there is no database server to run. Installations that want several server processes can use
  Postgres instead.
- **Transactions prevent partial publishes.** A release's files are staged under an open transaction and only
  become visible on an explicit commit that validates every declared file and checksum is present — a failed or
  interrupted upload can't leave a half-published, broken release in the repository.

## Packages

All three workspace packages are published to public npm under `@quantgebra/*` (`latest` on `v*` release tags, `dev` on `main`):

| Package | CLI binary | Purpose |
| --- | --- | --- |
| [`@quantgebra/packrat-server`](packrat-server/README.md) | `packrat-server` | Express artifact repository server, browser UI, `/mcp` endpoint, and `packrat-server auth` recovery CLI. |
| [`@quantgebra/packrat-cli`](packrat-cli/README.md) | `packrat` | Multi-profile CLI for API key verification (`whoami`), upload transactions, `buildinfo`, Maven settings, PyPI uploads, and generic artifact downloads. |
| [`@quantgebra/packrat-skills`](packrat-skills/README.md) | `packrat-skills` | Official LLM agent skills (`packrat-packages` and `packrat-server`) and local skill installer. |

## Development

This repository is a pnpm workspace with three packages: `packrat-server/` (the `@quantgebra/packrat-server` Express
server), `packrat-cli/` (the `@quantgebra/packrat-cli` command-line client), and `packrat-skills/` (the
`@quantgebra/packrat-skills` agent skills package).

- `pnpm --filter @quantgebra/packrat-server dev` — starts the server locally with hot reload, using `packrat-server/.env.dev` for configuration.
- `pnpm test` — runs every package's tests; the server's run on an in-memory SQLite database, or on Postgres when
  `TEST_DATABASE_URL` names one.
- `pnpm --filter @quantgebra/packrat-server build` and `pnpm --filter @quantgebra/packrat-server start` — compiles and runs the production build.

The database is SQLite in `packrat.db` under the data root unless `DATABASE_URL` is a `postgres://` URL. The server
creates and updates its tables when it starts; until PackRat is released there are no migrations, and existing data is
not converted. On its first start the server logs a link where the first administrator, `admin`, chooses a password;
see `packrat-server/docs/sign-in.md` for that, invitations and the `auth` command. Maven
upload flow details are in `packrat-server/docs/packrat-maven-upload-guide.md`. CI publishes with a service-account API
key that an administrator creates via `/admin/users` and `/account/keys/new`, stored as the CI secret
(`PACKRAT_API_KEY`).

### Docker

Build and start the example Compose configuration from the repository root:

```sh
docker compose -f docker/compose.yaml up --build -d
docker compose -f docker/compose.yaml logs packrat
```

The first administrator's link is in the log. Everything PackRat keeps is under `/data`, which the example mounts from
`docker/data`. The container never runs as `root`: it defaults to `10002:10002` (`PACKRAT_UID=10002`,
`PACKRAT_GID=10002`), and you can override `PACKRAT_UID` and `PACKRAT_GID` at deployment time to run as any host system
user. On Linux, create a bind-mounted data directory owned by your chosen `PACKRAT_UID:PACKRAT_GID` first:

```sh
sudo install -d -o 10002 -g 10002 -m 750 docker/data
```

Set `DATABASE_URL=postgres://...` to keep the database in Postgres. Public links use each request's address, including
the host and protocol forwarded by a reverse proxy. To use the published image instead of building locally:

```sh
PACKRAT_IMAGE=ghcr.io/quantgebra/packrat:latest docker compose -f docker/compose.yaml up -d
```

To build the image without Compose:

```sh
docker build -f docker/Dockerfile -t packrat:local .
```
