# HTTP API & MCP Integration Reference

## 1. Core HTTP Endpoints

| Method & Path | Authentication | Purpose |
| :--- | :--- | :--- |
| `GET /health` | None | Liveness and stamped build identity: `{ "status": "ok", "version": "0.1.0-...", "commit": "abc1234", "builtAt": "..." }`. |
| `GET /api/features` | None | Boolean map of enabled package modules (`maven`, `nuget`, `pypi`, `artifacts`, `oci`, `npm`). |
| `GET /.well-known/agent-skills/index.json` *(alias `/.well-known/skills/index.json`)* | None | Agent Skills Discovery v0.2.0 manifest consumed by `npx skills add <server-url>`, listing per-skill `type: "archive"` URLs and `sha256:...` digests. |
| `GET /.well-known/agent-skills/<skill>.tar.gz` *(alias `/.well-known/skills/<skill>.tar.gz`)* | None | Per-skill `.tar.gz` archive (with `SKILL.md` at the archive root) matching the `digest` advertised in `index.json`. |
| `GET /.well-known/agent-skills/<skill>/<file>` *(alias `/.well-known/skills/<skill>/<file>`)* | None | Raw file from a shipped skill directory (for example `SKILL.md` or `references/api-and-mcp.md`). |
| `GET /api/skills` | API key (`Bearer pr_...`) | Fallback JSON list of every agent skill shipped with this server (`name`, `description`, `files`). |
| `GET /api/skills.tar.gz` | API key (`Bearer pr_...`) | Fallback combined `packrat-skills.tar.gz` archive ready to unpack straight into `~/.agents/skills`. |
| `GET /llm-tools` | Browser login session | Interactive Web UI guide for installing skills (`npx skills` or `.tar.gz`) and connecting MCP clients. |
| `GET /llm-tools/skills.tar.gz` *(alias `/account/keys/skills.tar.gz`)* | Browser login session | Browser download of `packrat-skills.tar.gz`. |
| `POST /mcp` *(alias `POST /api/mcp`)* | API key (`Bearer pr_...`) | Stateless Streamable HTTP Model Context Protocol (JSON-RPC 2.0) endpoint (`GET`/`DELETE` return `405`). |
| `DELETE /api/oci/repositories/<name>` | API key with publish scope on `/oci/main/<name>` *(or admin session + `Origin`)* | Soft-deletes an unused OCI repository's tag, manifest, dependency, and blob pointers (`409 oci_repository_has_downloads` if recorded pulls exist) while leaving shared CAS blobs in `oci/blobs/` untouched. |
| `POST /transactions`, `/transactions/:id/*`, & `/v2/transactions/:id/*` | API key (`Bearer pr_...`) with publish permission | Atomic staging across all six formats (including OCI container pushes), build provenance & resolved dependency metadata (`PATCH /transactions/:id/metadata`), status inspection, commit, and cancel. |

*(Note: Cookie-only browser requests to `/api/skills*` and `/mcp` are rejected with `401 Unauthorized` so cross-site pages cannot invoke API or MCP endpoints with ambient cookies. Always pass `Authorization: Bearer pr_...`.)*

---

## 2. Connecting MCP Clients to `/mcp`

Save an API key (generated on **Integrate -> API keys** at `/account/keys/new`, ideally with **Read-only** ceiling enabled) in `~/.config/packrat/credentials.env` (mode `600`) as `PACKRAT_API_KEY=pr_...`.

### Claude Code (CLI one-liner)

```bash
(
  . ~/.config/packrat/credentials.env
  claude mcp add --transport http packrat https://packrat.example/mcp \
    --header "Authorization: Bearer ${PACKRAT_API_KEY:?Set PACKRAT_API_KEY in ~/.config/packrat/credentials.env}"
)
```

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "packrat": {
      "type": "http",
      "url": "https://packrat.example/mcp",
      "headers": {
        "Authorization": "Bearer pr_..."
      }
    }
  }
}
```

### Kimi Code (`~/.kimi-code/mcp.json`)

Export `PACKRAT_API_KEY` before launching `kimi` (`set -a && . ~/.config/packrat/credentials.env && set +a`), then reference `bearerTokenEnvVar`:

```json
{
  "mcpServers": {
    "packrat": {
      "url": "https://packrat.example/mcp",
      "bearerTokenEnvVar": "PACKRAT_API_KEY"
    }
  }
}
```

### Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "packrat": {
      "url": "https://packrat.example/mcp",
      "headers": {
        "Authorization": "Bearer pr_..."
      }
    }
  }
}
```

---

## 3. Read-Only MCP Tools Catalog

All eight MCP tools on PackRat are **read-only** (`readOnlyHint: true`) and work with any valid API key (including keys with a read-only ceiling):

| Tool | Arguments | What It Returns |
| :--- | :--- | :--- |
| `get_server_info` | *(none)* | Server build `version`, `commit`, `builtAt`, `enabledModules`, and total active `repositoryCount`. |
| `list_repositories` | `moduleName?` (`"maven" \| "npm" \| "nuget" \| "pypi" \| "oci" \| "artifacts"`) | Every active repository mount (`moduleName`, `repositoryName`, `mountPath`, `endpointPath`, `browseUrl`, `packageCount`), optionally filtered to one format. |
| `search_packages` | `query?`, `moduleName?`, `limit?` (`1`–`200`, default `50`) | Cross-ecosystem package search matching every query word across package coordinates, latest version/tag, repository mount, and summary, sorted newest-published first. |
| `list_packages` | `mountPath` (required, e.g. `"/maven/releases"`, `"/npm/main"`, `"/oci/main"`), `query?`, `limit?` (`1`–`200`, default `50`) | Lists packages in one repository mount with `versionCount`, `latestVersion`, `totalDownloads`, `publishedAt`, and optional `summary`. |
| `list_package_versions` | `mountPath` (required), `packageName` (required; Maven accepts `groupId/artifactId` or `groupId:artifactId`) | Every published version (or OCI tags & manifests) of one package, including `publishedAt`, `publishedBy`, `transactionId`, GitHub `source` (`githubRepo`, `githubCommit`, `buildUrl`, `buildLabel`), `downloadCount`, and format flags (`isWithdrawn`, `packaging`). |
| `get_package_version` | `mountPath` (required), `packageName` (required), `version` (required; OCI accepts a tag name or `sha256:...` digest) | Full dossier for one version: provenance, total & per-file download counts, every published file (`fileName`, `path`, `size`, `sha256`), parsed format metadata, exact lockfile `resolvedDependencies` (with internal PackRat `internalUrl` links when hosted locally), and reverse `usedBy` dependents. |
| `find_dependents` | `ecosystem` (required: `"npm" \| "pypi" \| "nuget" \| "maven" \| "oci" \| "system" \| "generic"`), `packageName` (required), `version?`, `limit?` (`1`–`500`, default `100`) | Reverse dependency lookup returning every published library version and OCI container image across PackRat whose resolved build dependencies include `packageName` (optionally pinned to `version`). |
| `get_transaction` | `transactionId` (required UUID) | Read-only inspection of a publish transaction (`id`, `status`, `actorLabel`, `createdAt`, `expiresAt`, `committedAt`, `source`, `dependencies`, and staged/committed `files` including OCI manifests). |
