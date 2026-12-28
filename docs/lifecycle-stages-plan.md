# Repository Lifecycle Schemes & Stage Progression Plan

Design and phased implementation plan for multi-stage package lifecycles (`dev -> stage -> prod`) and uniform `stage--<tag>` URL filtering across all six PackRat repository formats (Maven, npm, NuGet, PyPI, Generic Artifacts, and OCI).

---

## 1. Goals & Core Design Decisions

1. **Publish once, promote immutable artifacts**
   - Every artifact or container image is built and uploaded once to its canonical repository mount (`/maven/releases`, `/npm/main`, `/nuget/main`, `/pypi/main`, `/artifacts/main`, `/v2/`).
   - Promoting a version records stage progression metadata in the database rather than copying or rebuilding files across separate `dev`, `stage`, and `prod` repositories.

2. **Inclusive downward stage membership (`PROD ⊆ STAGE ⊆ DEV`)**
   - A lifecycle scheme defines an ordered pipeline of stages, e.g. `dev -> stage -> prod`.
   - Entering stage $k$ means the version has passed stages $0 \dots k$.
   - Querying `stage--prod` exposes versions at `prod`; querying `stage--stage` exposes versions at `stage` or `prod`; querying `stage--dev` exposes versions at `dev`, `stage`, or `prod`.
   - Because stages are inclusive downward, each environment (`dev`, `stage`, `prod`) configures **one** repository URL and can still resolve stable dependencies that were promoted to `prod` in earlier releases.

3. **Derived stage heads — no mutable head pointers**
   - Package versions within a stage are ordered deterministically using each format's existing version comparator (`MavenVersion`, `NpmVersion`, `NugetVersion`, `PypiVersion`, or publish order / SemVer for Generic Artifacts and OCI).
   - Wherever a protocol or UI needs "the latest version in stage $S$" (such as npm `"dist-tags"`), PackRat computes `max(versions in stage S)` dynamically. There is no separate head-pointer column to maintain or fall out of sync, and demoting a bad release out of `prod` automatically reverts `max(prod)` to the prior `prod` version.

4. **Uniform `stage--<tag>` URL segment across all 6 formats**
   - Every format uses the single-segment selector `stage--<tag>` (lowercase ASCII letters, digits, and single hyphens inside `<tag>`, separated from the `stage` prefix by a double hyphen `--`).
   - Why `stage--<tag>`:
     - Passes Docker's client-side OCI reference grammar (`[a-z0-9]+(([._]|__|[-]+)[a-z0-9]+)*`), unlike `~<tag>` or `@<tag>` which `docker pull` rejects locally before making an HTTP request.
     - Never collides with scoped npm packages (`@scope/pkg`) or GitHub user/organization names (GitHub forbids consecutive hyphens `--` in org/user names).

5. **Server-defined schemes bound per repository, with configurable bare-URL visibility**
   - Lifecycle schemes are defined at the server level under Admin and optionally attached to any repository (`RepositoryEntity`).
   - Repositories without a scheme behave identically to today.
   - Repositories with a scheme configure **Default (unprefixed) URL visibility**:
     - **`All versions`** *(default — backwards-compatible)*: bare URLs (`/pypi/main/simple/`, `/maven/releases/`, `/v2/<org>/<app>`) serve every published version regardless of stage.
     - **Pinned stage** *(e.g. `prod`)*: bare URLs filter to that stage by default, requiring callers that want unpromoted builds to opt into `stage--dev` or `stage--stage`.

6. **Driven by Git-Ops, YardDog, or Admin UI**
   - New publishes automatically enter the repository scheme's **first stage** (e.g. `dev`).
   - GitHub Actions workflows (Git-Ops), YardDog deployment pipelines, and PackRat administrators all promote or demote versions through the same REST endpoints (`POST /api/lifecycle/promote` and `POST /api/lifecycle/demote`) and CLI commands (`packrat lifecycle promote` and `packrat lifecycle demote`).

---

## 2. Data Model & Persistence (`packrat-server`)

### 2.1 `LifecycleSchemeEntity` (`lifecycle_schemes` table)

Stores reusable server-wide lifecycle definitions:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `string` (UUID PK) | Primary key. |
| `name` | `string` (unique) | URL-safe scheme identifier, e.g. `standard` or `release-train` (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). |
| `description` | `string` | Optional human-readable summary. |
| `stagesJson` | `text` (JSON `string[]`) | Ordered array of $\ge 2$ unique stage slugs. Each stage slug must match `^[a-z0-9]+(?:-[a-z0-9]+)*$` (no `--`, so `stage--<tag>` is unambiguous). Example: `["dev", "stage", "prod"]`. |
| `createdAt` | `Date` | Creation timestamp. |
| `updatedAt` | `Date` | Last update timestamp. |

### 2.2 `RepositoryEntity` extensions (`repositories` table)

Extend `RepositoryEntity` (`packrat-server/src/core/namespace/repository-entity.ts`):

| Column | Type | Notes |
| :--- | :--- | :--- |
| `lifecycleSchemeId` | `string \| null` | Nullable FK to `lifecycle_schemes.id` (`on delete restrict`). `null` means lifecycle stages are disabled on this repository. |
| `defaultLifecycleStage` | `string \| null` | Nullable stage slug belonging to the bound scheme. `null` = bare URLs expose all versions; `<stage>` = bare URLs filter to versions that have reached at least `<stage>`. |

> **In-memory lookup (`LifecycleRegistry`):** Similar to `MavenRepositoryRegistry`, keep active schemes and per-mount bindings cached in memory (refreshed transactionally on Admin edits) so every package-manager read resolves stage indices (`stageIndex(versionStage) >= stageIndex(requestedStage)`) without extra database joins.

### 2.3 Version Stage State & History

Because stages in a scheme are linearly ordered (`stages[0] -> stages[1] -> ... -> stages[n - 1]`), a version's current reach is completely represented by its highest active stage, paired with an append-only event table for auditability and UI provenance:

1. **Fast read columns on `CatalogVersionEntity` (`catalog_versions`) and `OciManifestEntity` (`oci_manifests`):**
   - `lifecycleStage: string | null` — current highest stage slug reached by this version/manifest (`null` when published while no scheme was bound, or when withdrawn from all stages).
   - `lifecycleUpdatedAt: Date | null` — when `lifecycleStage` was last set or changed.
2. **Promotion history table `LifecycleEventEntity` (`lifecycle_events`):**
   - `id` (UUID PK)
   - `repositoryId` (`string`, FK to `repositories.id`)
   - `catalogVersionId` (`string | null`, FK to `catalog_versions.id`, `on delete cascade`)
   - `ociManifestId` (`string | null`, FK to `oci_manifests.id`, `on delete cascade`)
   - `action` (`"publish" | "promote" | "demote" | "backfill"`)
   - `fromStage` (`string | null`)
   - `toStage` (`string | null`)
   - `actorDisplay` (`string` — e.g. `service:github-quantgebra`, `service:yarddog`, or `admin`)
   - `note` (`string | null` — optional reason or CI/YardDog link)
   - `createdAt` (`Date`)

### 2.4 Attaching, Editing, or Detaching a Scheme on an Existing Repository

- **Attaching a scheme to a non-empty repository:** The Admin binding form requires choosing an **existing-versions backfill stage** (defaulting to the scheme's final stage, e.g. `prod`, so historical dependencies remain visible to `stage--prod` consumers; or `dev` if starting fresh). Binding updates all existing `lifecycleStage IS NULL` versions/manifests in that repository inside one transaction.
- **Editing a scheme:** Adding new stages (e.g. inserting `qa` between `dev` and `stage`, or appending `lts`) is always safe because stage comparison uses the current ordered `stages` array (`indexOf(version.lifecycleStage) >= indexOf(targetStage)`). Removing or renaming a stage is refused (`409 stage_in_use`) while any bound repository's `defaultLifecycleStage` or version rows currently hold that stage, unless an explicit replacement stage is chosen in the edit dialog.
- **Detaching a scheme:** Sets `lifecycleSchemeId = null` and `defaultLifecycleStage = null` on the repository; existing `lifecycleStage` columns may be retained inertly or cleared.

---

## 3. Publish, Promotion, Demotion & RBAC Rules

### 3.1 Initial Stage on Publish

- **Catalog modules (Maven, npm, NuGet, PyPI, Generic Artifacts):** When `Catalog.commit(...)` creates a `CatalogVersionEntity` in a repository with a bound scheme, it initializes `lifecycleStage = scheme.stages[0]` (e.g. `dev`) and records a `"publish"` `LifecycleEventEntity`.
- **OCI (`/v2/`):** When `OciRepository.publishManifest(...)` creates (or restores) an `OciManifestEntity` in `/oci/main` while a scheme is bound, a newly published manifest initializes `lifecycleStage = scheme.stages[0]`. Re-pushing an already-promoted manifest digest (e.g. adding a new tag to an existing `prod` digest) **never downgrades** its existing `lifecycleStage`.
- **Writes to `stage--<tag>` URLs are always rejected:** All uploads, transaction staging URLs, `npm publish`, `dotnet nuget push`, and OCI blob/manifest pushes must use the canonical repository mount. Any write targeting a `stage--<tag>` path returns `405` / `400` (`stage_url_read_only`).

### 3.2 Promotion & Demotion Semantics

- **Sequential promotion (default):**
  - Promoting version $V$ to `targetStage` checks `V.lifecycleStage`:
    - If `indexOf(V.lifecycleStage) >= indexOf(targetStage)`: **idempotent `200 OK`** (`already_at_or_above_stage`) so CI and YardDog retries are safe.
    - If `indexOf(V.lifecycleStage) === indexOf(targetStage) - 1`: advances `V.lifecycleStage = targetStage` and records a `"promote"` event.
    - Otherwise (skipping an intermediate stage, e.g. `dev -> prod` skipping `stage`): returns `409 invalid_stage_transition` unless `allowFastTrack: true` is passed by an administrator (or an actor explicitly granted fast-track rights).
- **Demotion / withdrawal:**
  - `POST /api/lifecycle/demote` sets `V.lifecycleStage` to a lower stage (e.g. `prod -> stage` so it remains in `stage--stage` and `stage--dev` while disappearing from `stage--prod`) or `null` (withdrawn from all `stage--*` views while keeping audit history and CAS bytes intact).

### 3.3 RBAC Permissions (`GrantRule` & `Permissions`)

- **Default ergonomic rule (zero extra setup for Git-Ops):**
  - Any API key with `publish` permission covering the target repository/package path (e.g. `publish:pypi:main`, `publish:oci:main`, `publish:all`, or a custom `/oci/main/quantgebra` rule) may both publish (entering `stages[0]`) and promote/demote packages within that path.
  - Browser administrators (`actor.isAdmin` with matching `Origin`) may promote, fast-track, or demote any package from the Web UI.
- **Optional separation-of-duties extension on `GrantRule` (`packrat-server/src/core/auth/grant-rule.ts`):**
  - Add `"promote"` to `PERMISSION_NAMES` (`["publish", "promote", "admin"]`) with optional `stages?: string[]` on `GrantJsonSchema`:
    ```json
    {
      "permission": "promote",
      "path": "/oci/main/quantgebra",
      "stages": ["stage", "prod"]
    }
    ```
  - Add an optional per-repository boolean `requirePromotePermission: boolean` (default `false`):
    - When `false` *(default)*: `publish` grants also authorize `promote`/`demote`.
    - When `true`: `publish` keys can only publish into the entry stage (`stages[0]`), while promoting to higher stages requires either an administrator session or an API key whose roles include a matching `promote` grant covering the target stage.

---

## 4. Uniform `stage--<tag>` URL Specification Across All 6 Formats

Stage segment pattern: `^stage--([a-z0-9]+(?:-[a-z0-9]+)*)$`.

- Requesting `stage--<unknown>` (where the repository has no bound scheme, or `<unknown>` is not in the scheme's `stages` list) returns **`404 Not Found`** (`unknown_lifecycle_stage`) rather than silently falling back to unfiltered content.
- When a bare URL is requested on a repository with `defaultLifecycleStage !== null`, the controller applies the exact same filter predicate as `stage--<defaultLifecycleStage>`.

| Format | Canonical Base URL | Stage-Filtered URL (`stage--<tag>`) |
| :--- | :--- | :--- |
| **Maven** | `/maven/<repo>/...` | `/maven/<repo>/stage--<tag>/...` |
| **PyPI** | `/pypi/main/simple/...` | `/pypi/main/stage--<tag>/simple/...` |
| **NuGet** | `/nuget/main/v3/index.json` | `/nuget/main/stage--<tag>/v3/index.json` |
| **npm** | `/npm/main/...` | `/npm/main/stage--<tag>/...` |
| **Generic Artifacts** | `/artifacts/main/...` | `/artifacts/main/stage--<tag>/...` |
| **OCI** | `/v2/<name>/...` *(e.g. `docker pull host/org/app:1.2.3`)* | `/v2/stage--<tag>/<name>/...` *(e.g. `docker pull host/stage--prod/org/app:1.2.3`)* |

### Format-Specific Protocol Details

1. **Maven (`MavenHttpModule` / release & metadata handlers)**
   - Mounting `/maven/:repo/stage--:stage/*` shares the read-only `GET`/`HEAD` logic of `/maven/:repo/*` with a stage filter predicate.
   - `maven-metadata.xml` (and `.sha1` / `.md5` / `.sha256` / `.sha512` checksums) dynamically computes `<versions>`, `<latest>`, and `<release>` solely from versions satisfying `stageIndex >= requestedIndex` (returning `404` if zero versions of that `groupId:artifactId` satisfy the stage).
   - Artifact file `GET`/`HEAD` requests (`.pom`, `.jar`, sidecars, checksums) check that the requested coordinate version satisfies the stage; unpromoted versions return `404`.

2. **PyPI (`PypiController`)**
   - Serves `GET /pypi/main/stage--:stage/simple/`, `GET /pypi/main/stage--:stage/simple/:project/`, and `GET /pypi/main/stage--:stage/packages/:versionId/:fileName`.
   - The root simple index lists only projects that have at least one version in `:stage`.
   - Each project simple page lists only file links for versions in `:stage`, emitting download `href`s under `/pypi/main/stage--:stage/packages/...` so `pip` and `uv` remain inside the stage view.
   - Direct file downloads under `/pypi/main/stage--:stage/packages/:versionId/:fileName` also verify `:versionId` satisfies `:stage` (`404` if unpromoted or demoted).

3. **NuGet (`NugetDiscoveryController`, `NugetContentController`)**
   - Serves `/nuget/main/stage--:stage/v3/index.json` alongside registrations, flat-container (`PackageBaseAddress`), and search routes under `/nuget/main/stage--:stage/...`.
   - `NugetDiscoveryController` builds resource `@id` URLs using the request's base prefix (`/nuget/main/stage--:stage`), so `dotnet restore` and `nuget install` automatically keep all registration, version-list, search, and `.nupkg`/`.nuspec` downloads fenced to `:stage`.
   - `PUT /nuget/main/stage--:stage/api/v2/package` is rejected with `405` (`stage_url_read_only`).

4. **npm (`NpmRegistryController`, `buildPackument`)**
   - **Dynamic `"dist-tags"` on bare `/npm/main`:**
     - When `/npm/main` has a bound scheme (e.g. `dev -> stage -> prod`) and unfiltered bare visibility:
       - For each stage $S$ in the scheme that has $\ge 1$ version of the package, `"dist-tags"[S] = NpmVersion.latest(versionsInStage(S))`.
       - `"dist-tags".latest` resolves to `NpmVersion.latest(versionsInStage(highestOccupiedStage))` — meaning once any version reaches `prod`, `npm install @org/pkg` installs the latest `prod` release while `npm install @org/pkg@dev` installs the latest `dev` build!
   - **Stage-fenced registry `/npm/main/stage--:stage`:**
     - Packument `versions` and `time` include only versions at or above `:stage`.
     - `"dist-tags"` exposes `latest` (set to `NpmVersion.latest(versionsInStage(:stage))`) plus stages $\ge$ `:stage`, and `dist.tarball` URLs point to `/npm/main/stage--:stage/<pkg>/-/<tarball>.tgz`.
     - Tarball `GET`/`HEAD` requests under `stage--:stage` verify stage membership (`404` if unpromoted).

5. **Generic Artifacts (`ArtifactController`)**
   - Serves read-only package metadata, file downloads, and `<version>.zip` archive downloads under `/artifacts/main/stage--:stage/...`, returning `404` for versions below `:stage`.

6. **OCI (`OciController` & `OciRepository`)**
   - Route parser inspects the `<name>` segment after `/v2/`: if `<name>` starts with `stage--<tag>/<realRepositoryName>`, `OciController` validates `<tag>` against `/oci/main`'s bound lifecycle scheme (`404 NAME_UNKNOWN` if invalid) and sets `requestedStage = <tag>` on `realRepositoryName`.
   - **Write endpoints** (`POST/PATCH/PUT/DELETE .../blobs/uploads/...`, `PUT .../manifests/...`) reject `stage--<tag>/...` with `405 UNSUPPORTED`.
   - **`GET /v2/stage--<tag>/<repo>/tags/list`:** Lists only active tags whose target `OciManifestEntity` satisfies `<tag>`. Response JSON `name` and pagination `Link` header preserve `stage--<tag>/<repo>` so OCI clients paginating tags stay within the stage view.
   - **`GET|HEAD /v2/stage--<tag>/<repo>/manifests/<ref>`:** Resolves `<ref>` (tag or `sha256:...` digest) in `<repo>`; if the resolved manifest has not reached `<tag>`, throws `404 MANIFEST_UNKNOWN`. Note that if a floating tag like `latest` was moved by CI to a new `dev`-only build `0.1.0-25`, `stage--prod/.../manifests/latest` automatically returns `404 MANIFEST_UNKNOWN` while immutable promoted tags like `stage--prod/.../manifests/0.1.0-24` succeed.
   - **Multi-arch indexes & referrers:** When a multi-arch OCI image index (`oci.image.index.v1` or `docker.distribution.manifest.list.v2`) is published, promoted, or demoted in `<repo>`, `LifecycleService` propagates the stage transition to its referenced child platform `OciManifestEntity` rows (and attached `subjectDigest` referrer manifests) in `<repo>`. That guarantees `docker pull` can fetch `/v2/stage--<tag>/<repo>/manifests/sha256:<platformDigest>` immediately after fetching the index.
   - **`GET|HEAD /v2/stage--<tag>/<repo>/blobs/<digest>`:** Serves the blob when it belongs to `<repo>` and `<repo>` has at least one active manifest at or above `<tag>` (preventing blob enumeration on repositories with zero promoted manifests).

---

## 5. REST API, `packrat` CLI, Web UI & MCP

### 5.1 Promotion & Demotion REST API (`LifecycleController`)

Modeled after `ProvenanceController` (`PUT /api/provenance`), authenticated via `requirePackageActor` (API keys + `Origin`-checked browser admin sessions):

- **`POST /api/lifecycle/promote`**
  ```json
  {
    "format": "oci",
    "repository": "main",
    "packageName": "quantgebra/packrat",
    "version": "0.1.0-24-29c4744",
    "stage": "prod",
    "allowFastTrack": false,
    "note": "YardDog PROD rollout #42"
  }
  ```
  *(For `oci`, `version` accepts either a tag like `0.1.0-24-29c4744` or an immutable `sha256:...` digest, resolving to the `OciManifestEntity` and its child platform manifests.)*
  Returns `200 OK`:
  ```json
  {
    "status": "promoted",
    "format": "oci",
    "mountPath": "/oci/main",
    "packageName": "quantgebra/packrat",
    "version": "0.1.0-24-29c4744",
    "digest": "sha256:49d41725...",
    "previousStage": "stage",
    "stage": "prod",
    "scheme": "standard",
    "stages": ["dev", "stage", "prod"]
  }
  ```

- **`POST /api/lifecycle/demote`**
  ```json
  {
    "format": "pypi",
    "packageName": "bearpond",
    "version": "0.1.0.dev72",
    "toStage": "dev",
    "note": "Regression in integration suite"
  }
  ```
  *(Setting `"toStage": null` withdraws the version from all lifecycle stages.)*

### 5.2 `packrat` CLI Commands (`packrat-cli`)

Add a `lifecycle` command group mirroring `packrat provenance set`:

```bash
# Git-Ops promotion in GitHub Actions (e.g. on git tag v0.1.0 or release workflow):
packrat --server https://packrat.quantelligent.ai lifecycle promote \
  --format pypi \
  --package bearpond \
  --version 0.1.0 \
  --stage prod \
  --note "GitHub release v0.1.0"

# YardDog pipeline step promoting an OCI container image before/during environment rollout:
packrat --server https://packrat.quantelligent.ai lifecycle promote \
  --format oci \
  --package quantgebra/packrat \
  --version 0.1.0-24-29c4744 \
  --stage stage \
  --note "YardDog stage promotion"

# Demoting a release back to an earlier stage (or --withdraw-all):
packrat --server https://packrat.quantelligent.ai lifecycle demote \
  --format maven \
  --repo releases \
  --package com.fairfax:fairfax_orchestrator \
  --version 5.0-build-214 \
  --to-stage dev
```

### 5.3 Web UI Additions

1. **Admin -> Lifecycles (`/admin/lifecycles`)**
   - Create, inspect, and edit server-level lifecycle schemes (name, description, ordered stage list).
   - Repository Lifecycle Bindings table listing every served repository (`/maven/releases`, `/npm/main`, `/nuget/main`, `/pypi/main`, `/artifacts/main`, `/oci/main`), its assigned scheme (`None` or scheme dropdown), its bare-URL default visibility (`All versions` or stage dropdown), and the `Require explicit promote permission` toggle.
2. **Overview & Package Pages (Levels 1, 2, and 3)**
   - **Stage badges:** Display each version's current stage pill (e.g. `prod`, `stage`, `dev`) in the Level 2 `Versions` table, Level 1 repository list, and Level 3 version header.
   - **Stage filter & consume snippets:** On Level 1 & Level 2/3 pages of repositories with a bound scheme, let users toggle the consume/install/pull snippet between the default URL and any `stage--<tag>` URL (e.g. `pip install --index-url https://.../pypi/main/stage--prod/simple/ ...` or `docker pull .../stage--prod/...`).
   - **Admin Promote / Demote controls & Lifecycle History:** On Level 3 release detail pages, administrators get a one-click `Promote to <nextStage>` button (plus demote menu in `Metadata & Provenance`), and the `Metadata & Provenance` tab displays the chronological `Lifecycle History` timeline (`dev -> stage -> prod` with timestamps, actors, and notes).

### 5.4 MCP Server (`/mcp`) & Agent Skills

- Include `lifecycleScheme`, `defaultLifecycleStage`, and `stageUrls` in `list_repositories` responses.
- Include `lifecycleStage` (and optional `stage` filter parameter) in `list_package_versions`, `get_package_version`, and OCI tag/manifest inspection tools.
- Document `stage--<tag>` client URLs, `packrat lifecycle promote|demote`, and `/admin/lifecycles` administration in `.agents/skills/packrat-packages/` and `.agents/skills/packrat-server/`.

---

## 6. Phased Implementation Roadmap

1. **Phase 1 — Core Schema, `LifecycleRegistry` & `LifecycleService`**
   - Add `LifecycleSchemeEntity`, `LifecycleEventEntity`, and columns on `RepositoryEntity`, `CatalogVersionEntity`, and `OciManifestEntity` in `Database.schemas`.
   - Implement `LifecycleRegistry` (in-memory cache of schemes + mount bindings) and `LifecycleService` (entry-stage assignment on `Catalog.commit` and `OciRepository.publishManifest`, sequential promote/demote, multi-arch OCI child-manifest stage propagation, and backfill on repository binding).
   - Extend `GrantRule` / `Permissions` with optional `"promote"` grants and `AuditService` action constants (`LIFECYCLE_SCHEME_*`, `LIFECYCLE_PROMOTED`, `LIFECYCLE_DEMOTED`).

2. **Phase 2 — Promotion REST API & `packrat` CLI**
   - Implement `LifecycleController` (`POST /api/lifecycle/promote`, `POST /api/lifecycle/demote`).
   - Add `packrat lifecycle promote` and `packrat lifecycle demote` to `packrat-cli` with unit and HTTP integration tests.

3. **Phase 3 — `stage--<tag>` Routing Across Catalog Formats**
   - Wire `stage--<tag>` read routes and bare-URL `defaultLifecycleStage` filtering across Maven, PyPI, NuGet, Generic Artifacts, and npm (including dynamic multi-stage `"dist-tags"` in `buildPackument`).
   - Verify write attempts to `stage--<tag>` return `405`/`400` and unknown stages return `404`.

4. **Phase 4 — OCI `/v2/stage--<tag>/...` Support**
   - Update `OciController` and `OciRepository` to parse `stage--<tag>/<name>`, filter `/tags/list` (preserving `stage--<tag>` in `Link` headers), gate `/manifests/<ref>`, `/referrers/<digest>`, and `/blobs/<digest>`, and test multi-arch image index pulls after promotion.

5. **Phase 5 — Admin UI, Package Workbench UI, MCP & Skills**
   - Build `/admin/lifecycles` and add sidebar link under **ADMIN**.
   - Add stage pills, `stage--<tag>` consume URL selector, `Lifecycle History` metadata card, and Admin promote/demote actions across all 6 format UIs.
   - Expose lifecycle metadata and stage filtering on `/mcp` and update `packrat-packages` + `packrat-server` skills.

6. **Phase 6 — End-to-End Verification**
   - Run full behavior test suite on both SQLite and PostgreSQL 16 (`TEST_DATABASE_URL`), plus `pnpm run check` (`tsc` + `depcruise`).
