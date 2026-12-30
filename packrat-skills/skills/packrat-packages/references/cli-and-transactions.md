# `packrat` CLI & Transaction REST API Reference

## 1. CLI Installation, Profiles & Credential Precedence

From the PackRat workspace (or installed `@quantgebra/packrat-cli` binary `packrat`):

| Environment Variable | Purpose |
| :--- | :--- |
| `PACKRAT_API_KEY` | API key (`pr_...`). Takes precedence over any key saved in `config.yaml`. |
| `PACKRAT_PROFILE` | Default profile name when `--profile` is omitted (falls back to `default`). |
| `PACKRAT_CONFIG_DIR` | Directory holding `config.yaml` (mode `0700` dir, `0600` file; defaults to `~/.config/packrat` or `~/.packrat`). |

Every command accepts global flags before or after the subcommand name:
- `-s, --server <url>` — Override the server origin (must be `http://` or `https://` with no embedded credentials, query, or fragment; never sends another server's saved key).
- `--profile <name>` — Select a named profile from `config.yaml`.
- `--json` — Emit machine-readable JSON on stdout.

### Local Configuration & Health Commands

```bash
# Save server URL and API key for a named profile:
packrat config set-server https://packrat.example --profile prod
packrat config use prod
printf '%s\n' "$PACKRAT_API_KEY" | packrat authenticate --stdin --profile prod

# Inspect active profile / list profiles (never reveals secrets):
packrat config
packrat config list

# Remove saved key from profile (environment variables still apply):
packrat logout --profile prod

# Public unauthenticated server liveness & version check:
packrat health --json

# Verify the active API key and inspect its owner, ceiling, roles, and publish paths:
packrat whoami
packrat whoami --json
```

---

## 2. Complete `packrat` Subcommand Summary

| Command | Arguments & Required Flags | Behavior |
| :--- | :--- | :--- |
| `packrat whoami` | *(none)* | Verifies the active API key against `GET /api/whoami` and prints key name/prefix, owner, ceiling, roles, and writable repository paths. |
| `packrat transaction start` | `[--out <file>] [--github-env] [--github-repo <url>] [--github-commit <sha>] [--build-url <url>] [--build-label <label>] [--dependencies-file <file>]` | Opens a new 24-hour `open` transaction (`POST /transactions`), optionally recording initial build provenance and resolved dependency bundles, and prints its UUID. With `--out`, writes the full JSON receipt with exclusive mode `0600`. |
| `packrat transaction status` | `<id> [--field id\|status\|expiresAt\|uploadUrl\|source\|dependencies\|files]` | Reads transaction state, provenance, staged dependency bundles, accepted files (including staged OCI manifests), and `uploadUrl` (`GET /transactions/:id`). |
| `packrat transaction update-metadata` | `<id> [--github-env] [--github-repo <url>] [--github-commit <sha>] [--build-url <url>] [--build-label <label>] [--dependencies-file <file>]` | Attaches or updates GitHub/CI build provenance and/or resolved dependency bundles on an open transaction (`PATCH /transactions/:id/metadata`). |
| `packrat transaction upload` | `<id> <files...> --package <name> --version <ver> -b, --buildinfo <file>` | Validates `buildinfo.json` locally and stages generic artifact files into `/artifacts/main` (`POST /transactions/:id/artifacts/main/:package/:version`). Does **not** commit. |
| `packrat transaction commit` | `<id>` | Validates every staged package/OCI manifest and dependency bundle, seals provenance and `artifact_dependencies`, and publishes atomically (`POST /transactions/:id/commit`). Idempotent on already-committed transactions. |
| `packrat transaction cancel` | `<id>` | Discards an open transaction and its staged catalog/OCI pointers (`POST /transactions/:id/cancel`). Never rolls back already-committed versions. |
| `packrat buildinfo generate` | `<files...> --repo <url> --commit <sha> [--builder <name>] [--media-type <type>] [--tool <k=v>] [-o, --out <file>]` | Hashes local files (SHA-256 + byte size) and writes `buildinfo.json` locally without contacting the server. |
| `packrat packages` | *(none)* | Lists published generic packages in `/artifacts/main`. |
| `packrat versions` | `<package>` | Lists published versions of a generic package, newest first. |
| `packrat artifacts` | `<package> <version>` | Lists file names inside a generic package version. |
| `packrat download` | `<package> <version> --out <path> [--file <name>]` | Downloads the version `.zip` bundle (or a single file with `--file`); refuses to overwrite an existing local file. |
| `packrat maven settings-generate` | `[--out <file>] [--download-repository <ids...>] [--overwrite]` | Writes a Maven `settings.xml` referencing `${env.PACKRAT_API_KEY}`. Works offline. |
| `packrat pypi upload` | `<id> <files...> [--python <exe>]` | Invokes `python -m twine upload` targeting `/transactions/<id>/pypi/main/`. Does **not** commit. |
| `packrat pypi withdraw` | `<project> <version> --reason <text>` | Marks a published Python release as withdrawn/yanked (PEP 592) with a required reason (1–500 chars). |

---

## 3. Transaction HTTP REST Protocol (`/transactions`)

If you are driving transactions directly over HTTP without the `packrat` CLI, authenticate every request with `Authorization: Bearer <api-key>`:

1. **Begin transaction**:
   - `POST /transactions` -> `201 Created` (accepts an empty `{}` body or optional initial provenance fields `githubRepo`, `githubCommit`, `buildUrl`, `buildLabel` and optional `dependencies` array)
   - Response JSON (`packrat.v1.transaction` + `uploadUrl`):
     ```json
     {
       "schema": "packrat.v1.transaction",
       "id": "550e8400-e29b-41d4-a716-446655440000",
       "ownerId": "key:...",
       "actorLabel": "service:github-ci",
       "status": "open",
       "createdAt": "2026-12-16T12:00:00.000Z",
       "expiresAt": "2026-12-17T12:00:00.000Z",
       "source": {},
       "dependencies": [],
       "files": [],
       "uploadUrl": "https://packrat.example/transactions/550e8400-e29b-41d4-a716-446655440000"
     }
     ```
2. **Stage package files & OCI images**:
   - Point native package clients at the transaction's protocol endpoint:
     - **Maven**: `PUT /transactions/:id/maven/<repo>/com/example/demo/1.0.0/demo-1.0.0.jar`
     - **npm**: `PUT /transactions/:id/npm/main/@org%2fpkg`
     - **NuGet**: `GET /transactions/:id/nuget/main/v3/index.json` &rarr; `PUT /transactions/:id/nuget/main/api/v2/package`
     - **PyPI**: `POST /transactions/:id/pypi/main/`
     - **OCI**: `/v2/transactions/:id/<oci-repo>/blobs/uploads/...` and `PUT /v2/transactions/:id/<oci-repo>/manifests/<tag-or-digest>` (push `<oci-host>/transactions/:id/<oci-repo>:<tag>`)
     - **Generic Artifacts**: `POST /transactions/:id/artifacts/main/:package/:version` (`multipart/form-data` field `artifacts` including `buildinfo.json`)
   - Only the identity (`ownerId`) that opened the transaction can inspect, stage into, commit, or cancel it (`403 transaction_forbidden` otherwise), and its API key must hold publish permission covering every staged mount (`403 upload_forbidden` / `DENIED` otherwise).
3. **Attach or update GitHub provenance & exact resolved dependencies**:
   - `PATCH /transactions/:id/metadata` with `Content-Type: application/json`:
     ```json
     {
       "githubRepo": "https://github.com/org/repo",
       "githubCommit": "0123456789abcdef0123456789abcdef01234567",
       "buildUrl": "https://github.com/org/repo/actions/runs/123456789",
       "buildLabel": "CI and Publish #42",
       "dependencies": [
         {
           "format": "oci",
           "packageName": "platform/worker",
           "version": "1.4.0",
           "dependencies": [
             {
               "ecosystem": "npm",
               "name": "@org/core",
               "version": "1.4.0",
               "isDirect": true,
               "integrity": "sha512-..."
             }
           ]
         }
       ]
     }
     ```
   - Supported bundle `format` values: `"maven"` (optional `"repository"`, default `"releases"`), `"npm"`, `"nuget"`, `"pypi"`, `"artifacts"`, and `"oci"` (`"version"` accepts either a tag staged in that transaction or its `sha256:...` manifest digest, normalized to `sha256:...` at commit).
   - Supported item `ecosystem` values: `"npm"`, `"pypi"`, `"nuget"`, `"maven"`, `"oci"`, `"system"`, `"generic"`.
   - With `--dependencies-file <file>` in `packrat transaction start` or `packrat transaction update-metadata`, `<file>` contains either a JSON array of bundles (`[...]`) or `{ "dependencies": [...] }`.
   - Every staged dependency bundle must match an artifact or OCI manifest committed in that same transaction (`400 unmatched_dependency_bundle` if a bundle names an artifact not staged in the transaction). Maven releases without an explicit bundle automatically extract concrete non-test dependencies from their flattened `.pom`.
4. **Inspect transaction**:
   - `GET /transactions/:id` -> `200 OK`
5. **Commit transaction**:
   - `POST /transactions/:id/commit` -> `200 OK` (or `400` with `{ "error": "...", "problems": [...] }` while keeping the transaction open so missing checksums/files/bundles can still be fixed, or `409` on version conflict). Provenance and resolved dependencies are permanently sealed on commit.
6. **Cancel transaction**:
   - `POST /transactions/:id/cancel` -> `200 OK`
