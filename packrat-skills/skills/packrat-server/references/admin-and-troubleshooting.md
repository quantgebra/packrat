# Administration & Troubleshooting Guide

## 1. Reverse Proxy & External URLs

- PackRat defaults `PACKRAT_TRUST_PROXY` to `false` so untrusted direct clients cannot spoof `X-Forwarded-*` headers. Behind a reverse proxy, set `PACKRAT_TRUST_PROXY=1` (for one proxy hop, `2` for CDN + reverse proxy, or a trusted subnet/CIDR such as `loopback` or `172.16.0.0/12`) so PackRat derives external URLs (OIDC callback redirects, NuGet v3 service-index URLs, npm tarball `dist.tarball` URLs, transaction `uploadUrl`, and `/llm-tools` copy snippets) and client IPs from `X-Forwarded-Proto`, `X-Forwarded-Host`, and `X-Forwarded-For`.
- Always terminate TLS at your reverse proxy (Caddy, Nginx, Traefik, AWS ALB) and forward `Host`, `X-Forwarded-Proto: https`, and `X-Forwarded-For`.
- Configure generous request body limits on your reverse proxy (for example `client_max_body_size 512m;` in Nginx) so large OCI layers, `.nupkg` archives, Python wheels, and generic artifact bundles are not truncated before reaching PackRat.

---

## 2. OIDC Providers, RBAC Roles & Permission Rules (`/admin/auth` & `/admin/roles`)

Administrators configure OpenID Connect providers on **Admin -> Authentication** (`/admin/auth`) and RBAC roles, permission rules, and OIDC group mappings on **Admin -> Roles** (`/admin/roles`):

1. **Adding an OIDC provider (`/admin/auth`)**:
   - Supply a URL-safe provider name, display label, OIDC issuer URL (supporting `.well-known/openid-configuration`), client ID, client secret, and optional group claim path (for example `groups` or `realm_access.roles`).
   - Register the callback URL `<external-origin>/auth/oidc/<provider-name>/callback` in your identity provider (Authentik, Keycloak, Okta, Auth0, Entra ID).
2. **Server-made publish roles & custom permission rules (`/admin/roles`)**:
   - Built-in role `administrators` (and custom `admin` rules) grant browser server administration only and **never** implicitly grant package publishing on API keys; assign a `publish:*` role or custom `publish` rule whenever an account needs to publish.
   - PackRat automatically maintains server-made repository publish roles: `publish:all` (`/`), `publish:maven:releases` (`/maven/releases`), `publish:npm:main` (`/npm/main`), `publish:nuget:main` (`/nuget/main`), `publish:pypi:main` (`/pypi/main`), `publish:oci:main` (`/oci/main`), `publish:artifacts:main` (`/artifacts/main`), plus `publish:maven:<repo>` for any additional Maven repositories.
   - Administrators can also create custom roles on `/admin/roles/new` and attach `publish` rules (scoped to `/`, `/<module>/<repo>`, or sub-paths such as `/oci/main/team` or `/nuget/main/demo.auth`) or `admin` rules on `/admin/roles/rules/new`, and map seen OIDC provider groups directly to any role.

---

## 3. Managing Service Accounts & API Keys (`/admin/users` & `/account/keys`)

- **Personal API keys**: Any signed-in user can mint multiple named `pr_...` keys on **Integrate -> API keys** (`/account/keys/new`), with an optional expiration in days and an optional **read-only ceiling** (recommended for workstation package reads and LLM/MCP agents). Existing personal and service-account keys can be regenerated in place on `/account/keys` or `/account/keys/<id>` (immediately invalidating the old secret while preserving the key's ID, name, ceiling, and audit log history).
- **Service accounts for CI publishing**:
  - Create one non-interactive service account (`service:<username>`) per CI pipeline or repository owner on **Admin -> Users -> + New service account** (`/admin/users/service-accounts/new`).
  - Assign only the narrowest publish role(s) the pipeline needs (for example `publish:maven:releases` or a custom sub-path role), then click **Issue key** to mint a named `pr_...` key on `/account/keys/new`.
  - Provenance and `/monitoring` audit logs record the real account identity (`service:<username>` or `user:<username>`), and keys can be revoked individually on `/account/keys` or disabled all at once by disabling the service account on `/admin/users`.
- If a CI job fails with `403 upload_forbidden`, verify on `/admin/users/<id>/roles` and `/account/keys` that the key's owner holds a publish role covering the target mount and that the key does not have a **read-only ceiling** enabled.

---

## 4. Maven Repositories & Safe Maven / OCI Deletion

- **Multiple Maven repositories**:
  - Every new PackRat server starts with `/maven/releases`.
  - Administrators can create additional hosted Maven repositories (for example `internal` -> `/maven/internal`, browsed at `/maven-ui/internal`) directly from the **+ New repository** popover on any Maven repository page. Repository names match `^[a-z0-9][a-z0-9-]*$`.
- **Deleting unused Maven releases or artifacts**:
  - PackRat enforces immutability to protect downstream builds, allowing administrators to delete a Maven release (or an entire `groupId:artifactId` package) **only when it is unused**:
    1. Its recorded download count is `0`, **and**
    2. No other published release in the same Maven repository declares it as a POM dependency.
  - If deletion is refused in the UI, inspect the release's download count and same-repository POM dependents.
- **Soft-deleting unused OCI repositories**:
  - Administrators (via the **Delete OCI repository** disclosure on `/oci-ui/repository/<encoded-name>`) or API keys with publish permission on `/oci/main/<name>` (via `DELETE /api/oci/repositories/<name>`) can delete an entire OCI repository **only when its recorded pull count is `0`**.
  - Deletion marks the repository's `oci_tags`, `oci_manifests`, and `oci_blobs` pointer rows with `deletedAt` without deleting the content-addressed blob files in `oci/blobs/`, so other OCI repositories pointing to the same shared layer or manifest digests continue serving normally. Re-pushing to the deleted repository name later revives its pointers cleanly.

---

## 5. Investigating Failures with Audit Monitoring (`/monitoring`)

Open **Admin -> Monitoring** (`/monitoring`) to filter recorded audit events by action, actor, resource type, path prefix, HTTP status, or date range:

| Common Problem | What to Check |
| :--- | :--- |
| `401 Unauthorized` from Maven / Gradle / pip / npm / Docker | Client did not send credentials or sent a revoked, expired, disabled-account, or malformed key (`pr_...`). Note that Docker requires `docker login <host>` first, and Maven `<server><id>` in `settings.xml` must match `<repository><id>` / `-DaltDeploymentRepository=<id>::<url>`. |
| `403 Forbidden` / `upload_forbidden` on publish | The API key has a **read-only ceiling**, or its owner account (user or service account) lacks an RBAC publish role/rule covering the target mount. |
| `400 snapshots_not_supported` | Maven build attempted to deploy a `-SNAPSHOT` version. Strip `-SNAPSHOT` before deploying to PackRat. |
| `400 invalid_checksum` / `checksum_mismatch` on transaction commit | A staged checksum sidecar (`.sha1`, `.md5`, `.sha256`, `.sha512`) or `buildinfo.json` hash disagreed with the uploaded file bytes. Fix/re-stage the file or cancel the transaction. |
| `409 version_exists` / `publication_conflict` | That exact package version is already committed. Bump the version number; sealed versions are never overwritten. |
| `409 oci_repository_has_downloads` | An OCI repository with recorded pulls cannot be deleted (`DELETE /api/oci/repositories/<name>` or `/oci-ui`). |
| `410 transaction_expired` | Open transactions expire 24 hours after `POST /transactions`. Start a fresh transaction and re-upload. |

---

## 6. Storage Layout & Automatic Cleanup

Under `PACKRAT_DATA_ROOT`:
- `packrat.db` — SQLite database (when `DATABASE_URL` is unset). Never stores package bytes.
- `blobs/` — Content-addressed SHA-256 blob store shared by staged transaction files and committed catalog files across Maven, npm, NuGet, PyPI, and Generic Artifacts.
- `oci/blobs/` & `oci/uploads/` — Content-addressed OCI blobs/manifests and in-progress resumable OCI layer uploads.

Once per hour (when `cleanupIntervalMs > 0`), PackRat automatically:
1. Marks open transactions past their 24-hour window as `expired`.
2. Sweeps unreferenced files in `blobs/` older than the 48-hour grace period (`blobGracePeriodMs`) that are neither published in the catalog nor staged in an open transaction.
