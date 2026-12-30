<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/packrat-wordmark-dark.svg">
    <img src="./docs/images/packrat-wordmark-light.svg" alt="PackRat" width="360">
  </picture>
</p>

<h3 align="center">Self-hosted multi-format artifact repository with atomic publish transactions, verifiable CI provenance, and built-in MCP &amp; agent skills</h3>

<p align="center">
  6 Native Package Protocols · Atomic Multi-File Transactions · Clickable CI Build Provenance · Path-Scoped OIDC &amp; RBAC · Built-in MCP &amp; Agent Skills
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@quantgebra/packrat-server">
    <img src="https://img.shields.io/npm/v/@quantgebra/packrat-server/dev?label=npm&logo=npm&logoColor=white" alt="npm version">
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue?logo=apache&logoColor=white" alt="Apache-2.0 License">
  </a>
  <img src="https://img.shields.io/badge/TypeScript-5.4-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.4">
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/HTTP-Express%205-000000?logo=express&logoColor=white" alt="Express 5">
  <img src="https://img.shields.io/badge/database-SQLite%20%7C%20PostgreSQL-4169E1?logo=postgresql&logoColor=white" alt="SQLite or PostgreSQL">
  <img src="https://img.shields.io/badge/AI-MCP%20%2B%20Skills-7C3AED" alt="MCP and Agent Skills">
  <img src="https://img.shields.io/badge/self--hosted-Docker-2496ED?logo=docker&logoColor=white" alt="Self-hosted Docker">
</p>

<p align="center">
  <a href="#about-packrat"><strong>About PackRat</strong></a>
  ·
  <a href="#who-packrat-is-for"><strong>Who PackRat is for</strong></a>
  ·
  <a href="#why-packrat"><strong>Why PackRat</strong></a>
  ·
  <a href="#concepts"><strong>Concepts</strong></a>
  ·
  <a href="#features"><strong>Features</strong></a>
  ·
  <a href="#view-more-screenshots"><strong>View more screenshots</strong></a>
  ·
  <a href="#ai-and-mcp-integration"><strong>AI and MCP integration</strong></a>
  ·
  <a href="#quick-start"><strong>Quick Start</strong></a>
  ·
  <a href="#configuration"><strong>Configuration</strong></a>
  ·
  <a href="#repository-structure"><strong>Repository Structure</strong></a>
  ·
  <a href="#technology-stack"><strong>Technology Stack</strong></a>
  ·
  <a href="#local-development"><strong>Local Development</strong></a>
  ·
  <a href="#building-docker-images"><strong>Building Docker Images</strong></a>
  ·
  <a href="#versioning"><strong>Versioning</strong></a>
  ·
  <a href="#project-status"><strong>Project Status</strong></a>
  ·
  <a href="#roadmap"><strong>Roadmap</strong></a>
  ·
  <a href="#contributing"><strong>Contributing</strong></a>
  ·
  <a href="#licensing"><strong>Licensing</strong></a>
  ·
  <a href="#security"><strong>Security</strong></a>
  ·
  <a href="#links"><strong>Links</strong></a>
</p>

<p align="center">
  <img src="./docs/images/overview-dashboard.png" alt="PackRat — Multi-format artifact repository overview" width="1440" style="max-width: 100%;">
</p>

<p align="center">
  PackRat speaks the native wire protocols of Maven, npm, NuGet v3, PyPI (PEP 503), and OCI containers &amp; artifacts (<code>/v2/</code>), alongside a versioned Generic Artifacts store—all inside one Node.js server and one persistent <code>/data</code> volume backed by SQLite or PostgreSQL. Multi-file releases stage inside atomic transactions, verify cryptographic digests before becoming visible, and link every published version back to its source repository, Git commit, and CI workflow run without requiring JVM clusters, external search nodes, or S3/MinIO object-store gateways.
</p>

---

## About PackRat

Most teams publishing private packages across languages end up choosing between two painful extremes: stitching together four or five single-language daemons behind custom reverse-proxy rules, or operating a multi-service platform that demands multi-gigabyte JVM heaps, Elasticsearch/OpenSearch indexing clusters, Redis coordination, S3/MinIO object-store clusters, and dedicated format-routing gateways. PackRat replaces those moving parts with a single Express 5 process that stores immutable artifact bytes on local disk and keeps catalog metadata, transactions, accounts, RBAC rules, download counters, and audit logs in SQLite (by default) or PostgreSQL.

PackRat keeps a strict boundary between the server and clients:

- **On the PackRat server (`@quantgebra/packrat-server`)**: The server owns the content-addressed blob stores (`blobs/` and `oci/` under `PACKRAT_DATA_ROOT`), the relational catalog, transaction state, and exact resolved dependency index (`packrat.db` or `DATABASE_URL`), native wire-protocol read endpoints (`/maven/<repo>`, `/npm/main`, `/nuget/main/v3/index.json`, `/pypi/main/simple/`, `/v2/`, and `/artifacts/main`), transactional staging routes (`/transactions/<id>/*` and `/v2/transactions/<id>/*`), local and OIDC authentication, path-scoped RBAC, the server-rendered Mustache Web UI, public Agent Skills Discovery (`/.well-known/agent-skills/index.json`), and the read-only Streamable HTTP MCP endpoint (`/mcp`).
- **On PackRat clients (`@quantgebra/packrat-cli` and standard ecosystem tools)**: Standard package managers (`mvn`, Gradle, `npm`, `pnpm`, `yarn`, `dotnet nuget`, `pip`, `uv`, `twine`, `docker`, `podman`, `oras`, `helm`) install from canonical mounts and publish into open transactions over their native HTTP protocols using `pr_...` API keys. The companion `packrat` CLI (storing named server profiles in `~/.packrat/config.yaml` or reading `PACKRAT_API_KEY` from CI secrets) drives explicit multi-file transactions (`start` &rarr; `upload` &rarr; `update-metadata` &rarr; `status` &rarr; `commit` or `cancel`), generates `buildinfo.json` declarations, and seals GitHub/CI build provenance (`--github-env`) and exact lockfile-resolved runtime dependencies (`--dependencies-file`) atomically at commit time.

*Your packages. Your infrastructure. Atomic publishes with end-to-end provenance.*

## Who PackRat is for

- **Polyglot engineering teams** publishing internal libraries, CLIs, SDKs, and container images across Java/Kotlin, TypeScript/Node.js, .NET, Python, Go/Rust binaries, and Docker/OCI from one private server.
- **CI/CD pipelines (such as GitHub Actions)** that authenticate with repository-scoped service-account API keys (`service:<username>`), stage multi-file releases atomically so failed jobs never expose half-published versions, and link every published artifact back to its commit and CI build run.
- **Platform and security operators** who want OIDC single sign-on, path-scoped publish permissions, read-only workstation API keys, and a queryable audit log without running an external identity proxy or search cluster.
- **Teams adopting AI coding agents** (Claude Code, Antigravity, Cursor, Kimi Code, Codex) that benefit from live, read-only `/mcp` catalog inspection and version-matched `SKILL.md` operational guides served directly by the registry.

**Design sweet spot**: First-party private package and container hosting for small-to-mid-sized organizations and platform teams (tens to thousands of internal packages and container images on fast local SSD/NVMe storage, deployed as a single container with SQLite or horizontally backed by PostgreSQL).

## Why PackRat

- **Native protocols, zero bespoke wrappers for consumers**: Developers install packages and pull images with unmodified `mvn`, Gradle, `npm`, `pnpm`, `dotnet`, `pip`, `uv`, `docker`, and `helm`.
- **Atomic transactions across all six formats**: Every publish (Maven POM + JAR + checksums, npm workspace tarballs, NuGet `.nupkg` archives, Python wheels + sdists, OCI container images & multi-arch Buildx indexes under `/v2/transactions/<id>/<repo>`, and Generic Artifact bundles) stages inside an isolated transaction and becomes visible together in one commit only after every file, manifest, and digest validates.
- **Sealed CI provenance & lockfile-resolved dependency graph**: Every transaction seals clickable source repo, commit SHA, and CI workflow run links (`--github-env`) alongside exact lockfile-resolved runtime dependencies (`pnpm-lock.yaml`, `uv.lock`, `packages.lock.json`, and flattened Maven POMs), powering clickable internal PackRat dependency links and cross-ecosystem **Used By** blast-radius views.
- **Single container, single `/data` volume**: Runs unprivileged (`10002:10002` by default, or any host `UID:GID` via `libnss_wrapper`) with read-only root filesystem compatibility and zero mandatory external services.

| Approach | Correctness & operational gaps | Performance vs. PackRat |
| :--- | :--- | :--- |
| **DIY S3 buckets & static index scripts** | Concurrent CI jobs overwrite index manifests (`maven-metadata.xml`, PEP 503 HTML, npm packuments) with race conditions; interrupted uploads leave partial releases visible; no RBAC, audit log, or OCI `/v2/` support. | Rebuilding and re-uploading full index files scales as `O(N)` per publish across object-store round trips; PackRat commits catalog metadata transactionally in `O(Δ)` staged files. |
| **Separate single-format daemons** *(Verdaccio + pypiserver + BaGetter + Distribution)* | Four+ containers, separate credential stores, inconsistent auth/OIDC support, no shared audit trail, and no unified UI or cross-format provenance links. | Multiple runtimes multiply idle memory and cold-start overhead; PackRat serves all six formats from one Node.js event loop and one shared blob/database pool. |
| **Multi-service repository suites** *(Nexus Repository / Artifactory)* | Multi-GB JVM heap baselines, embedded or external search clusters, complex upgrade paths, and heavyweight UI workflows for straightforward first-party publishing. | Seconds-to-minutes startup and search-index lag; PackRat starts in under a second and queries indexed SQLite WAL / PostgreSQL tables directly with zero indexing delay. |
| **Cloud SaaS registries** *(GitHub Packages / cloud artifact feeds)* | Artifacts and container layers traverse external WAN links on every CI build and cluster pull; format coverage is uneven (e.g., missing PyPI or generic bundles) and tied to vendor seat/egress pricing. | WAN latency and registry rate limits slow image pulls and dependency restores; PackRat streams blobs straight from local LAN/VPC NVMe disk at wire speed. |

### Why PackRat is fast

- **Zero-copy content-addressed commits (`O(1)` blob promotion)**: Uploaded files are hashed once into SHA-256 content-addressed storage (`blobs/` and `oci/blobs/`). Committing a transaction validates digests and flips relational catalog pointers in a single database transaction without copying or repacking archive bytes.
- **Direct disk streaming with `ETag` and byte-range support**: Package tarballs, wheels, JARs, and OCI layers never live inside SQL `BLOB` columns; Express streams immutable files directly from the filesystem with strong SHA-256 `ETag` headers and OCI HTTP `Range` support.
- **No external search-cluster hop**: SQLite runs in `WAL` (write-ahead logging) mode so concurrent readers never block on writers, and package indexes are served from normalized catalog tables in single-digit milliseconds.
- **Non-blocking telemetry**: Download counters and audit events flush asynchronously outside the critical transfer path so download throughput is never throttled by telemetry writes.

PackRat trades distributed multi-region storage engines for direct local-disk simplicity, giving single-server and VPC-local deployments immediate consistency and minimal operational overhead.

### What PackRat is not

- **Not a caching upstream proxy or mirror**: PackRat hosts your own first-party releases; it does not proxy or cache Maven Central, npmjs.org, pypi.org, nuget.org, or Docker Hub. Configure public registries alongside PackRat in client configs (such as `--extra-index-url` or scoped `.npmrc` entries).
- **Not a mutable Maven `-SNAPSHOT` scratchpad**: Maven repositories in PackRat are release-only (`-SNAPSHOT` versions are rejected with `snapshots_not_supported`) so every published coordinate is immutable and reproducible.
- **Not a CVE scanner or SBOM policy engine**: PackRat verifies cryptographic digests, enforces RBAC publish scopes, and links artifacts to CI build provenance; pair it with dedicated scanners (such as Trivy or Grype) in CI for vulnerability gating.

## Concepts

| Concept | What it is |
| :--- | :--- |
| **Mount** | A two-segment namespace path (`/<module>/<repository>`, such as `/maven/releases`, `/npm/main`, `/nuget/main`, `/pypi/main`, `/oci/main`, `/artifacts/main`) binding a format module to an isolated repository catalog. |
| **Transaction** | A 24-hour isolated staging area (`POST /transactions` &rarr; `/transactions/<id>/...`) owned by the opening API key identity. Staged files remain invisible to consumers until `POST /transactions/<id>/commit` atomically validates and publishes them. |
| **Content-Addressed Blob (CAS)** | Immutable on-disk storage keyed by SHA-256 digest. Identical bytes uploaded across tags or repositories are stored once; soft-deleting an unused OCI repository removes its pointer rows while leaving shared CAS blobs intact. |
| **Sealed Version vs. OCI Tag** | Published catalog package versions (Maven, npm, NuGet, PyPI, Generic Artifacts) and OCI `sha256:...` manifests are immutable (`409 version_exists` on duplicate publish). OCI tags (such as `latest` or `main`) are mutable pointers to immutable manifests, consolidated by digest in the UI. |
| **Build Provenance & Resolved Dependencies** | Validated `githubRepo`, `githubCommit`, `buildUrl`, `buildLabel`, and exact lockfile-resolved `dependencies` recorded inside the open transaction (`POST /transactions` or `PATCH /transactions/<id>/metadata`) and permanently sealed on commit, rendered as clickable links and **Used By** tables in every UI and `/mcp` response. |
| **Service Account & Key Ceiling** | Non-interactive identities (`service:<username>`) own CI API keys (`pr_...`), while human users mint personal `pr_...` keys with an optional **read-only ceiling** that strips publish capabilities for safe workstation and LLM agent use. |
| **Publish Role & Grant Rule** | Server-maintained roles (`publish:all`, `publish:maven:releases`, `publish:oci:main`, etc.) grant whole-repository write access, while custom roles carry path-prefix rules (e.g. `publish` on `/oci/main/platform`) and OIDC group mappings. |

## Features

### Multi-format native package registries
- **Maven (`/maven/<repository>`)**: Default `releases` repository plus administrator-created repositories; validates `.sha1`/`.md5`/`.sha256`/`.sha512` checksums against real bytes on commit and generates `maven-metadata.xml` dynamically.
- **npm (`/npm/main`)**: Scoped (`@org/pkg`) and unscoped packages; extracts `package.json` and `gitHead`/`repository` provenance directly from publish payloads and `.tgz` tarballs, computing `shasum` (SHA-1) and Subresource Integrity (`sha512-...`) server-side.
- **NuGet v3 (`/nuget/main/v3/index.json`)**: Service index, registration leaves, flat-container downloads, search query endpoint, and transactional `dotnet nuget push` (`/transactions/<id>/nuget/main/v3/index.json`).
- **PyPI (`/pypi/main/simple/`)**: PEP 503 simple repository index for `pip` and `uv`, transactional wheel/sdist upload via `twine` or `packrat pypi upload`, and PEP 592 release withdrawal (`data-yanked`) with mandatory reason tracking.
- **OCI Distribution v1.1 (`/v2/`)**: Transactional OCI staging (`/v2/transactions/<id>/<repo>`), chunked and monolithic resumable blob uploads, multi-architecture image indexes, Helm charts, ORAS artifacts, `Range` blob reads, digest-consolidated tag UI, OCI label/annotation provenance extraction, and safe zero-pull repository soft-deletion (`DELETE /api/oci/repositories/<name>`).
- **Generic Artifacts (`/artifacts/main`)**: Versioned multi-file bundles verified against a `packrat.v1.buildinfo` SHA-256 manifest, downloadable individually or streamed as `<version>.zip`.

### Atomic transactions, verifiable CI provenance & resolved dependencies
- Explicit caller-driven transaction lifecycle (`start`, `upload`, `update-metadata`, `status`, `commit`, `cancel`) across all six formats where bare non-transactional pushes are rejected and no command implicitly triggers another step.
- Automatic GitHub Actions environment detection (`--github-env`) populating repository URL, commit SHA, workflow run URL, and `<Workflow> #<RunNumber>` build label inside the open transaction.
- Exact resolved runtime dependency indexing (`--dependencies-file` / `artifact_dependencies`, plus automatic Maven flattened-POM extraction) linking internal dependencies directly to their PackRat release pages and tracking reverse **Used By** dependents across libraries and OCI images.

### Identity, OIDC SSO, and path-scoped RBAC
- Local password authentication (with one-time invite and reset links via `packrat-server auth`) alongside multiple OpenID Connect (Authorization Code + PKCE) providers configured in the browser at `/admin/auth`.
- Unified RBAC (`/admin/roles`) combining auto-maintained `publish:<module>:<repository>` roles, custom sub-path permission rules, and OIDC `groups` claim mappings (including pre-mapping groups before first login).
- SHA-256 hashed `pr_...` API keys (`/account/keys`) with per-key expiration, last-used tracking, read-only ceilings, and self-inspection via `GET /api/whoami` (`packrat whoami`).

### Server-rendered 3-level Workbench UI & audit monitoring
- Unified three-level package exploration across all six formats (**Repository List** &rarr; **Package Overview & Paginated Version History** &rarr; **Single Release Detail**) with full-width `Metadata & Provenance` tabs, copyable install/pull snippets, dependency tables, sanitized Markdown README rendering, and versioned static asset cache-busting.
- Safe cleanup controls: administrators can delete unpulled Maven releases/packages (checked for zero downloads and zero in-repository POM dependents) and unused OCI repositories without disturbing shared CAS blobs.
- Structured audit log (`/monitoring`) recording authentication, key lifecycle, uploads, downloads, provenance updates, withdrawals, and permission refusals.

### Built-in MCP server & Agent Skills Discovery
- Stateless, read-only Streamable HTTP Model Context Protocol server at `POST /mcp` (`POST /api/mcp`) authenticated via `Authorization: Bearer pr_...`.
- Public Agent Skills Discovery v0.2.0 endpoints (`/.well-known/agent-skills/index.json` and `/.well-known/skills/index.json`) serving SHA-256-verified `packrat-packages` and `packrat-server` skill archives matched to the running server version.

## View more screenshots

Explore the full UI gallery in [docs/screenshots.md](docs/screenshots.md):

- [Multi-Format Registry Overview](docs/screenshots.md#overview) — Active repository mounts, telemetry counters, and paginated recently published releases across all six formats.
- [OCI Container Registry & Consolidated Tag Provenance](docs/screenshots.md#oci-provenance) — Digest-grouped image tags, copyable pull commands, and clickable GitHub/CI provenance links.
- [Transactional Maven Release Workbench](docs/screenshots.md#maven-workbench) — Single-release inspection with server-verified `SHA1`/`MD5` sidecars, Maven/Gradle snippets, and per-file download activity.
- [Unified RBAC Roles, Path Grants & OIDC Group Mappings](docs/screenshots.md#access-control) — Custom path-prefix publish rules, auto-maintained repository roles, and SSO group mappings.
- [Agent Skills Discovery & Streamable HTTP MCP Server](docs/screenshots.md#llm-tools) — Built-in `npx skills` installer commands and copyable `/mcp` client configurations.

## AI and MCP integration

PackRat ships a stateless **Streamable HTTP MCP endpoint** at `/mcp` where every tool is strictly read-only (`readOnlyHint: true`). Authenticate MCP clients with a personal `pr_...` API key created on **Integrate &rarr; API keys** (`/account/keys/new`) with the **Read-only** ceiling enabled so coding assistants can search across all six formats, inspect versions, verify SHA-256 digests, read dependency manifests, and trace GitHub/CI build provenance without holding publish permissions. Ambient browser session cookies are rejected on `/mcp` with `401 Unauthorized`.

| MCP Tool | Purpose |
| :--- | :--- |
| `get_server_info` | Inspect server version, build commit, enabled package modules, and active repository count. |
| `list_repositories` | List active repository mounts (`mountPath`, client `endpointPath`, `browseUrl`, `packageCount`). |
| `search_packages` | Search packages and OCI repositories across all enabled formats by coordinate, version, or description. |
| `list_packages` | List packages within one mount (e.g. `/maven/releases`, `/npm/main`, `/oci/main`) with download totals. |
| `list_package_versions` | List published versions or OCI tags/manifests of a package with timestamps, downloads, and `source` provenance. |
| `get_package_version` | Inspect full version metadata, per-file SHA-256 hashes and sizes, resolved dependencies, reverse `usedBy` dependents, OCI descriptors, and provenance. |
| `find_dependents` | Find every published library version and OCI container image across PackRat that depends on a given package (and optional exact version). |
| `get_transaction` | Inspect an upload transaction's status, owner label, timestamps, provenance, dependency bundles, and staged/committed files. |

### Connecting an MCP client

Store a read-only personal API key in `~/.config/packrat/credentials.env` (`chmod 600`), or pass it directly in your MCP client's `mcpServers` configuration (Claude Code `~/.claude.json` or `.mcp.json`, Cursor, Antigravity `~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "packrat": {
      "type": "http",
      "url": "https://packrat.example.com/mcp",
      "headers": {
        "Authorization": "Bearer pr_..."
      }
    }
  }
}
```

Or register PackRat in Claude Code from the terminal:

```bash
(
  . ~/.config/packrat/credentials.env
  claude mcp add --transport http packrat https://packrat.example.com/mcp \
    --header "Authorization: Bearer ${PACKRAT_API_KEY:?Set PACKRAT_API_KEY in ~/.config/packrat/credentials.env}"
)
```

| Header / Variable | Required | Description |
| :--- | :--- | :--- |
| `Authorization` | Yes | `Bearer pr_<secret>` header sent to `POST https://packrat.example.com/mcp` (or `/api/mcp`). |
| `PACKRAT_API_KEY` | Recommended | Environment variable holding `pr_<secret>` when using CLI helpers or `bearerTokenEnvVar` (such as in Kimi Code). |

### Installing bundled agent skills

Install both version-matched skills (`packrat-packages` and `packrat-server`) directly from any running PackRat server using `npx skills` (no API key required for public discovery):

```bash
# Install all PackRat skills globally across detected coding agents:
npx skills add https://packrat.example.com -g --skill '*' -y

# Refresh installed skills after upgrading the PackRat server:
npx skills update -g
```

For air-gapped environments or offline installation without `npx`:

```bash
# Download the combined tarball with curl using a Bearer API key:
mkdir -p ~/.agents/skills
curl -fsSL -H "Authorization: Bearer ${PACKRAT_API_KEY:?}" \
  https://packrat.example.com/api/skills.tar.gz | tar -xz -C ~/.agents/skills

# Or install locally from the @quantgebra/packrat-skills npm package:
npx @quantgebra/packrat-skills install
```

## Quick Start

1. **Start PackRat with Docker Compose and claim the administrator account**:

   ```bash
   # On Linux, create the persistent data directory owned by UID:GID 10002:10002 first:
   sudo install -d -o 10002 -g 10002 -m 750 docker/data

   docker compose -f docker/compose.yaml up --build -d
   docker compose -f docker/compose.yaml logs packrat
   ```

   > **First-boot bootstrap**: When `packrat.db` has no accounts, PackRat creates the initial `admin` user and prints a one-time `/invite/<token>` password-setup URL to the container log. Open that URL in your browser (using `PACKRAT_ALLOW_INSECURE_HTTP=true` only if testing over plain local HTTP without TLS) to set your password.

2. **Create a CI API key and configure the `packrat` CLI**:

   Sign in to the Web UI (`http://127.0.0.1:3000`), create a service account on **Admin &rarr; Users** (`/admin/users/service-accounts/new`), assign it `publish:all` (or specific `publish:<module>:<repo>` roles), and mint an API key (`pr_...`) on **Integrate &rarr; API keys** (`/account/keys/new`). Then verify connectivity with the CLI:

   ```bash
   npm install --global @quantgebra/packrat-cli

   export PACKRAT_API_KEY="pr_..."
   packrat config set-server http://127.0.0.1:3000 --profile local
   packrat config use local
   packrat health
   packrat whoami
   ```

3. **Publish a versioned artifact bundle transactionally with CI provenance**:

   ```bash
   mkdir -p ./out && printf 'hello packrat\n' > ./out/app-linux-amd64

   packrat buildinfo generate ./out/app-linux-amd64 \
     --repo https://github.com/example-org/edge-agent \
     --commit 5d2a9f18c3b4e5f60718293a4b5c6d7e8f90a1b2 \
     --out buildinfo.json

   TX_ID=$(packrat transaction start \
     --github-repo https://github.com/example-org/edge-agent \
     --github-commit 5d2a9f18c3b4e5f60718293a4b5c6d7e8f90a1b2 \
     --build-url https://github.com/example-org/edge-agent/actions/runs/1001 \
     --build-label "Release Build #1001")

   packrat transaction upload "$TX_ID" ./out/app-linux-amd64 \
     --package edge-agent \
     --version 1.0.0 \
     --buildinfo buildinfo.json

   packrat transaction commit "$TX_ID"
   ```

   *(In GitHub Actions, replace the four `--github-*` / `--build-*` flags with `--github-env`, stage native pushes against `/transactions/$TX_ID/<mount>` or `<oci-host>/transactions/$TX_ID/<repo>:<tag>`, optionally attach lockfile dependencies with `packrat transaction update-metadata "$TX_ID" --dependencies-file deps.json`, and run `packrat transaction commit "$TX_ID"`.)*

4. **Consume artifacts from the CLI or native package managers**:

   ```bash
   packrat packages
   packrat versions edge-agent
   packrat download edge-agent 1.0.0 --out ./edge-agent-1.0.0.zip
   ```

   > **Account lockout recovery**: If all administrators lose their password, generate a fresh one-time reset link directly against the live database with `docker compose -f docker/compose.yaml exec packrat node dist/main.js auth reset-link admin`.

## Configuration

### Server configuration

PackRat reads all server settings from environment variables (or a local `.env` file when started via `node dist/main.js`):

```dotenv
# Network & reverse proxy
PORT=3000
HOST=0.0.0.0
PACKRAT_TRUST_PROXY=1

# Storage (SQLite under PACKRAT_DATA_ROOT/packrat.db when DATABASE_URL is unset)
PACKRAT_DATA_ROOT=/data
# DATABASE_URL=postgres://packrat:secret@db.example.com:5432/packrat
```

| Variable | Required | Description |
| :--- | :--- | :--- |
| `PORT` | No | TCP port the HTTP server listens on (`1`–`65535`; defaults to `3000`). |
| `HOST` | No | Bind address (`0.0.0.0` in Docker; defaults to all interfaces when unset). |
| `PACKRAT_DATA_ROOT` | No | Directory storing `blobs/`, `oci/`, and (when `DATABASE_URL` is unset) `packrat.db`. Defaults to `/data` in Docker or `packrat-server/` locally. |
| `DATABASE_URL` | No | `postgres://` or `postgresql://` URL. When unset, PackRat uses SQLite at `<PACKRAT_DATA_ROOT>/packrat.db` in `WAL` mode. |
| `PACKRAT_TRUST_PROXY` | No | Express `trust proxy` setting for `X-Forwarded-Proto`, `X-Forwarded-Host`, and client IP resolution (`false` by default; set `1` behind one reverse proxy hop, `true`, or subnet CIDRs). Required behind HTTPS proxies so OIDC redirect URIs and upload URLs resolve as `https://`. |
| `PACKRAT_ALLOW_INSECURE_HTTP` | No | Set `true` (`1`) **only** for plain-HTTP local testing so `packrat_session` omits the `Secure` cookie attribute (`false` by default). |
| `STATIC_CACHE` | No | Browser caching for `/public` CSS/JS assets (`true` by default; set `false` during UI development). |
| `NODE_ENV` | No | Runtime mode (`production` in Docker). When `test`, disables the hourly abandoned-transaction and unreferenced-blob cleanup timer. |
| `PACKRAT_UID` / `PACKRAT_GID` | No | Host `UID:GID` used by `docker/compose.yaml` (`10002:10002` by default; mapped cleanly via `libnss_wrapper`). |
| `PACKRAT_HOST_PORT` | No | Host loopback port bound to container port `3000` in `docker/compose.yaml` (`3000` by default). |
| `PACKRAT_DATA_DIRECTORY` | No | Host directory mounted at `/data` in `docker/compose.yaml` (`./data` relative to `docker/` by default). |
| `PACKRAT_IMAGE` | No | Container image used by `docker/compose.yaml` (`packrat:local` by default, or `ghcr.io/quantgebra/packrat:latest`). |

### Client configuration

The `packrat` CLI stores named server profiles in `~/.packrat/config.yaml` (directory mode `0700`, file mode `0600`). Saved keys are bound to their profile's `serverUrl` and are never forwarded when `--server` points at a different origin:

```yaml
defaultProfile: production
profiles:
  local:
    serverUrl: http://127.0.0.1:3000
  production:
    serverUrl: https://packrat.example.com
    apiKey: pr_...
```

| Variable | Required | Description |
| :--- | :--- | :--- |
| `PACKRAT_API_KEY` | Yes *(in CI)* | `pr_...` API key used for HTTP authentication. Takes precedence over any key saved in `config.yaml` and allows `--server` overrides safely. |
| `PACKRAT_PROFILE` | No | Default profile name selected when `--profile <name>` is not passed on the command line (falls back to `default`). |
| `PACKRAT_CONFIG_DIR` | No | Directory containing `config.yaml` (defaults to `~/.packrat`). Useful for isolated CI jobs or test runners. |

## Repository Structure

```text
packrat/
├── docker/
│   ├── Dockerfile              # Multi-stage Node 24 Bookworm build & unprivileged tini/libnss_wrapper runtime
│   ├── compose.yaml            # Hardened Docker Compose deployment (read-only rootfs, cap_drop ALL, /data volume)
│   └── entrypoint.sh           # Arbitrary UID:GID nss_wrapper pass-through (never runs as root)
├── docs/
│   ├── images/                 # Theme-aware SVG wordmarks & Retina UI screenshots
│   ├── lifecycle-stages-plan.md# Design plan for repository lifecycle schemes & stage--<tag> progression
│   └── screenshots.md          # Full product UI screenshot gallery
├── packrat-server/             # @quantgebra/packrat-server — Express 5 server, UI, protocols, RBAC, and /mcp
│   ├── docs/                   # Sign-in, Maven transactional deploy, npm, PyPI, and OCI protocol guides
│   ├── src/
│   │   ├── core/               # Auth/RBAC, audit log, catalog, blob store, dependencies, stats, and transactions
│   │   ├── modules/            # Format modules: maven, npm, nuget, pypi, oci, and artifacts
│   │   ├── server/             # PackRatServer composition root and background lifecycle wiring
│   │   └── http/               # Express routers, Mustache page controllers, transactions, Skills, and /mcp
│   ├── ui/                     # Mustache templates (views/) and static workbench styles/scripts (public/)
│   └── tests/                  # Vitest behavior & protocol integration suites (SQLite & PostgreSQL)
├── packrat-cli/                # @quantgebra/packrat-cli — `packrat` command-line client
│   ├── src/                    # Multi-profile config, transaction commands, provenance flags, buildinfo, Maven, PyPI
│   └── tests/                  # CLI subprocess and live-server integration tests
└── packrat-skills/             # @quantgebra/packrat-skills — bundled LLM agent skills & local installer
    ├── skills/                 # packrat-packages and packrat-server SKILL.md + progressive references
    └── tests/                  # Skill discovery and symlink installer tests
```

### Main packages

| Directory | Published npm Package | CLI Binary | Purpose |
| :--- | :--- | :--- | :--- |
| [`packrat-server/`](./packrat-server/README.md) | `@quantgebra/packrat-server` | `packrat-server` | Multi-format artifact repository server, Mustache Web UI, `/mcp` endpoint, and `packrat-server auth` recovery CLI. |
| [`packrat-cli/`](./packrat-cli/README.md) | `@quantgebra/packrat-cli` | `packrat` | Multi-profile CLI for API key verification (`whoami`), upload transactions, provenance & dependency metadata, `buildinfo`, Maven settings, PyPI uploads/withdrawals, and generic artifact downloads. |
| [`packrat-skills/`](./packrat-skills/README.md) | `@quantgebra/packrat-skills` | `packrat-skills` | Official LLM agent skills (`packrat-packages` and `packrat-server`) served by PackRat and installable locally. |

## Technology Stack

- **Runtime & Language**: Node.js (`>=22.13.0` for the server, `>=20` for the CLI and skills installer) and TypeScript 5.4 (`strict` mode) with architectural layering enforced by `dependency-cruiser`.
- **HTTP & Web UI**: Express 5, server-rendered Mustache templates, `marked` (sanitized Markdown README rendering), and `multer` (bounded multipart streaming).
- **Persistence**: MikroORM 7 supporting built-in Node SQLite (`WAL` mode, zero native C++ addon compilation) and PostgreSQL 16+, with on-disk content-addressed SHA-256 blob storage.
- **Authentication & RBAC**: `@quantgebra/barnowl-auth`, `@quantgebra/barnowl-rbac`, and `@quantgebra/barnowl-http` providing local password invites/sessions, OIDC Authorization Code + PKCE, `pr_...` SHA-256 hashed API keys, and hierarchical path-grant authorization.
- **Archive, Parsing & Validation**: Zod 4 schema validation at every HTTP/CLI boundary, `tar`, `adm-zip`, `xml2js` (Maven POM and NuGet Nuspec parsing), and `@renovatebot/pep440` (Python PEP 440 version ordering).
- **CLI & Container Runtime**: Commander, Axios, `esbuild` single-file CLI bundle, Debian `node:24-bookworm-slim`, `tini`, and `libnss_wrapper`.

## Local Development

Install workspace dependencies from the repository root with Node.js 22.13+ and `pnpm`:

```bash
pnpm install

# Run TypeScript checks (server, browser scripts, tests, CLI, skills) + dependency-cruiser layering rules:
pnpm run check

# Build all three workspace packages (skills -> CLI -> server):
pnpm run build

# Run all unit and HTTP integration tests against in-memory SQLite:
pnpm test

# Run CLI-to-live-server integration tests:
pnpm --filter @quantgebra/packrat-cli run test:server

# Run the server test suite against PostgreSQL 16+:
TEST_DATABASE_URL="postgres://packrat:packrat_test_password@127.0.0.1:5432/packrat_test" \
  pnpm --filter @quantgebra/packrat-server test
```

To run the server locally with hot reload against `packrat-server/.env.dev`:

```bash
pnpm --filter @quantgebra/packrat-server dev
```

## Building Docker Images

Build the production container image from the repository root:

```bash
docker build -f docker/Dockerfile \
  --build-arg BUILD_VERSION=0.1.0-local \
  --build-arg BUILD_COMMIT="$(git rev-parse --short HEAD)" \
  --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t packrat:local .

docker images packrat:local
```

Run the container unprivileged as your current host `UID:GID` with a persistent `/data` bind mount:

```bash
mkdir -p /tmp/packrat-data

docker run --rm -d \
  --name packrat-local \
  --user "$(id -u):$(id -g)" \
  --read-only \
  --tmpfs /tmp \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -p 127.0.0.1:3000:3000 \
  -e PACKRAT_ALLOW_INSECURE_HTTP=true \
  -v /tmp/packrat-data:/data \
  packrat:local

# Verify liveness and stamped build metadata:
curl -fsSL http://127.0.0.1:3000/health
```

For persistent deployments, use [`docker/compose.yaml`](./docker/compose.yaml) (`docker compose -f docker/compose.yaml up -d`), or pull the prebuilt image by setting `PACKRAT_IMAGE=ghcr.io/quantgebra/packrat:latest`.

## Versioning

PackRat follows Semantic Versioning (`MAJOR.MINOR.PATCH`) synchronized across all three workspace packages (`@quantgebra/packrat-server`, `@quantgebra/packrat-cli`, and `@quantgebra/packrat-skills`):

- **Mainline builds (`main`)**: Every push to `main` after full SQLite and PostgreSQL verification stamps monotonic `<MAJOR>.<MINOR>.<PATCH>` versions across all three workspace packages and the container image, publishing them transactionally to PackRat with sealed GitHub provenance and resolved lockfile dependencies.
- **Promoted public releases**: Running the **Promote Release to Public npm & GHCR** workflow promotes a verified PackRat `<MAJOR>.<MINOR>.<PATCH>` release byte-for-byte to npmjs.org (via GitHub Actions OIDC Trusted Publishing) and GHCR, and tags `v<MAJOR>.<MINOR>.<PATCH>` on the source commit.
- **Wire contracts**: Transaction reports (`packrat.v1.transaction`), generic artifact declarations (`packrat.v1.buildinfo`), Agent Skills Discovery (`/.well-known/agent-skills/index.json`), and `/mcp` JSON-RPC schemas carry explicit schema/version identifiers validated at client and server boundaries.

## Project Status

PackRat is currently in **active pre-1.0 development (`0.1.0`)** and runs in daily CI/CD production across Maven, npm, NuGet, PyPI, OCI container, and generic artifact workloads.

- **Database schema upgrades**: While in `0.x`, PackRat applies additive schema updates automatically on startup (`Database.open` / MikroORM safe schema sync).
- **Before upgrading**: Always back up your `/data` directory (including `packrat.db` when using SQLite, plus `blobs/` and `oci/`) or snapshot your PostgreSQL database (`pg_dump`) and review release commit notes before rolling forward.

## Roadmap

* [x] Native Maven release repositories with transactional staging and server-verified checksums
* [x] Native npm, NuGet v3, PyPI (PEP 503 + PEP 592 withdrawal), and Generic Artifact registries
* [x] OCI Distribution Spec v1.1 container & artifact registry with consolidated tag UI and safe soft-deletion
* [x] Local accounts, OIDC Authorization Code + PKCE SSO, path-scoped RBAC, service accounts, and read-only API key ceilings
* [x] Public Agent Skills Discovery (`/.well-known/agent-skills`) and stateless read-only Streamable HTTP `/mcp` server
* [x] End-to-end transactional GitHub & CI build provenance links and exact lockfile-resolved dependency graphs across all six 3-level package UIs and `/mcp`
* [ ] Repository lifecycle schemes (`dev -> stage -> prod`), uniform `stage--<tag>` URL filtering across all six formats, and build-dependency provenance ([design plan](./docs/lifecycle-stages-plan.md))
* [ ] Configurable retention policies and scheduled garbage collection for untagged OCI manifests and unreferenced CAS blobs
* [ ] Webhook and outbound event notifications on committed releases, promotions, and OCI tag updates
* [ ] Package cryptographic signature and SLSA attestation verification views
* [ ] Stabilized `1.0.0` schema baseline with versioned forward-only SQL migrations

## Contributing

PackRat follows an **open-source, not open-contribution** model:

- The full source code is freely available under the [Apache License 2.0](./LICENSE), while architecture and code changes are authored and maintained in-house—no external pull requests and no CLA paperwork.
- Community feedback is warmly encouraged through [**GitHub Issues**](https://github.com/quantgebra/packrat/issues):
  - **Bug reports**: Include the PackRat version (`/health`), database backend (SQLite or PostgreSQL), package client/OS version, and minimal reproduction steps.
  - **Protocol edge cases & operational feedback**: Share native client compatibility quirks (`mvn`, Gradle, `npm`, `pnpm`, `dotnet`, `pip`, `uv`, `docker`, `oras`, `helm`) or reverse-proxy notes.
  - **Feature requests**: Describe the publishing or consumption workflow and the concrete problem you want solved.
- Please note that external pull requests are closed without review so community members do not spend time preparing unsolicited patches.

## Licensing

PackRat is licensed under the **Apache License, Version 2.0**. You may use, self-host, modify, and redistribute it under the terms of the license. See [`LICENSE`](./LICENSE) for the full license text and [`NOTICE`](./NOTICE) for third-party attribution notices.

## Security

Please **do not** report security vulnerabilities in public GitHub issues. Report suspected vulnerabilities privately via GitHub's Private Vulnerability Reporting as documented in [`SECURITY.md`](./SECURITY.md).

**Production hardening checklist**:

- **Terminate TLS in front of PackRat**: Serve all browser and package traffic over HTTPS, set `PACKRAT_TRUST_PROXY=1` (matching your proxy hop count or CIDR), and leave `PACKRAT_ALLOW_INSECURE_HTTP` unset (`false`) so session cookies enforce `Secure`, `HttpOnly`, and `SameSite=Lax`.
- **Run unprivileged with a read-only root filesystem**: Keep Docker's non-root `UID:GID` (`10002:10002` or custom host `PACKRAT_UID:PACKRAT_GID`), `read_only: true`, `cap_drop: [ALL]`, and `no-new-privileges:true` as configured in [`docker/compose.yaml`](./docker/compose.yaml).
- **Enforce least-privilege API keys**: Issue dedicated `service:<username>` accounts scoped to individual repository or path-prefix roles (`publish:oci:main`, `/oci/main/<team>`) for CI pipelines, and enable the **Read-only** ceiling on personal workstation and `/mcp` keys.
- **Keep secrets out of URLs and Git**: Supply credentials via `PACKRAT_API_KEY`, `~/.packrat/config.yaml` (`0600`), or `~/.config/packrat/credentials.env` (`0600`), and store `DATABASE_URL` and OIDC client secrets in your deployment secret manager.
- **Back up `/data` and PostgreSQL together**: Catalog rows reference SHA-256 digests under `<PACKRAT_DATA_ROOT>/blobs` and `<PACKRAT_DATA_ROOT>/oci`; back up the database and `/data` volume together for consistent point-in-time recovery.

## Links

- **Documentation**:
  - [Product UI screenshot gallery (`docs/screenshots.md`)](docs/screenshots.md)
  - [Repository lifecycle schemes & stage progression plan (`docs/lifecycle-stages-plan.md`)](./docs/lifecycle-stages-plan.md)
  - [PackRat Server package (`@quantgebra/packrat-server`)](./packrat-server/README.md)
  - [PackRat CLI reference (`@quantgebra/packrat-cli`)](./packrat-cli/README.md)
  - [PackRat Agent Skills (`@quantgebra/packrat-skills`)](./packrat-skills/README.md)
  - [Sign-in, OIDC & `auth` recovery CLI guide](./packrat-server/docs/sign-in.md)
  - [Maven transactional upload guide](./packrat-server/docs/packrat-maven-upload-guide.md)
  - [npm registry guide](./packrat-server/docs/npm/README.md)
  - [PyPI registry guide](./packrat-server/docs/pypi/README.md)
  - [OCI registry guide](./packrat-server/docs/oci/README.md)
- **Distributions**:
  - Container image: `ghcr.io/quantgebra/packrat`
  - npm packages: `@quantgebra/packrat-server`, `@quantgebra/packrat-cli`, `@quantgebra/packrat-skills`
- **Issue Tracker & Security**:
  - [GitHub Issues](https://github.com/quantgebra/packrat/issues)
  - [Security Policy (`SECURITY.md`)](./SECURITY.md)

---

Copyright © 2026 Quantelligent. Licensed under the [Apache License 2.0](./LICENSE).
