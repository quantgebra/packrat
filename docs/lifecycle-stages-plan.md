# Repository Lifecycle Schemes, Exact Build-Dependency Provenance & Public-Release Promotion Plan

Design and phased implementation plan for:
1. **Multi-stage package lifecycles** (`dev -> stage -> prod -> public-release`) and uniform `stage--<tag>` URL filtering across all six PackRat repository formats (Maven, npm, NuGet, PyPI, Generic Artifacts, and OCI).
2. **Exact build-time dependency capture in provenance ("flatten-POM for every language")** — recording the exact resolved dependency coordinates tested at build time across TypeScript/npm, Python/PyPI, .NET/NuGet, Java/Maven, Generic Artifacts, and OCI container images.
3. **Transitive dependency stage cascading & outbound GitHub OIDC public-release dispatch** — advancing first-party dependencies monotonically inside PackRat and dispatching single-repo GitHub Actions workflows (`promote.yaml` via `quantgebra/yarddog-workflows`) to publish vetted bytes to `npmjs.org`, `pypi.org`, `ghcr.io`, and GitHub Releases without long-lived registry tokens.

---

## 1. Goals & Core Design Decisions

1. **Publish once, promote immutable artifacts**
   - Every artifact or container image is built and uploaded once on `main` to its canonical repository mount (`/maven/releases`, `/npm/main`, `/nuget/main`, `/pypi/main`, `/artifacts/main`, `/v2/`).
   - Promoting a version records stage progression metadata in the database (and, when crossing a public-release boundary, publishes those exact verified bytes downstream) rather than recompiling packages or copying files across separate `dev`, `stage`, and `prod` repositories.

2. **Inclusive downward stage membership (`PUBLIC-RELEASE ⊆ PROD ⊆ STAGE ⊆ DEV`)**
   - A lifecycle scheme defines an ordered pipeline of stages, e.g. `dev -> stage -> prod` (for private-only repositories) or `dev -> stage -> prod -> public-release` (when public open-source releases sit downstream of production soak/canary waves).
   - Entering stage `k` means the version has passed stages `0..k`.
   - Querying `stage--prod` exposes versions at `prod` (or higher); querying `stage--stage` exposes versions at `stage`, `prod`, or higher; querying `stage--dev` exposes all versions from `dev` upward.
   - Because stages are inclusive downward, each environment configures **one** repository URL and still resolves stable dependencies promoted in earlier releases.

3. **Derived stage heads — no mutable head pointers to clobber backwards**
   - Package versions within a stage are ordered deterministically using each format's existing version comparator (`MavenVersion`, `NpmVersion`, `NugetVersion`, `PypiVersion`, or SemVer / publish order for Generic Artifacts and OCI).
   - Wherever a protocol or UI needs "the latest version in stage `S`" (such as npm `"dist-tags"`), PackRat computes `max(versions in stage S)` dynamically. There is no mutable head-pointer column to fall out of sync, promoting an older transitive dependency into `prod` never clobbers `max(prod)` backwards when a newer version is already in `prod`, and demoting a bad release out of `prod` automatically reverts `max(prod)` to the prior `prod` version.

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

6. **Exact build-time dependency capture as part of Provenance ("flatten-POM for every ecosystem")**
   - Native package archives in most ecosystems omit exact build-tested versions: npm `package.json` inside `.tgz` stores caret ranges (`"^0.1.0"`), Python `METADATA` inside `.whl` stores floor ranges (`">=0.1.0"`), NuGet `.nuspec` stores range brackets (`"[0.1.0, )"`), and OCI container images store opaque filesystem tar layers with no package dependency list at all.
   - Just as `flatten-maven-plugin` resolves exact Maven dependency coordinates at build time, PackRat's **provenance model** (`PUT /api/provenance`, `PATCH /transactions/:id/metadata`, and `packrat provenance set`) is extended to capture the **exact resolved dependencies** from the build's lockfile or freeze output (`pnpm-lock.yaml`, `package-lock.json`, `uv.lock`, `uv pip freeze`, flattened `pom.xml`, `project.assets.json`).
   - Recording exact dependencies in provenance gives PackRat both **accurate forward/reverse dependency impact views** (*"which services and OCI images in `prod` were built with `barnowl-auth@0.1.12`?"*) and **deterministic transitive promotion cascading** (never promoting an untested newer version matched by a loose `^` or `>=` range).

7. **PackRat-driven dependency cascading & GitHub Actions OIDC public-release dispatch**
   - When an application or library is promoted in PackRat (triggered by **YardDog**, **PackRat's Web UI**, or **`packrat lifecycle promote`**), PackRat traverses its exact build-dependency graph in SQL and promotes its first-party PackRat-hosted runtime dependencies (plus sibling monorepo packages from the same `(githubRepo, githubCommit, version)`) in the same transaction.
   - When a promotion advances a public open-source repository's highest version at a configured **public-release trigger stage** (e.g. `public-release`), **PackRat dispatches that repository's single-repo `.github/workflows/promote.yaml` via GitHub App `workflow_dispatch`**.
   - **Why PackRat dispatches GitHub Actions rather than calling `npmjs.org` / `pypi.org` directly:** `npmjs.org` caps publish tokens (`NPM_TOKEN`) at 90 days, phases out unattended bypass-2FA token publishing on February 28, 2027 in favor of **OIDC Trusted Publishing**, and only issues Sigstore `--provenance` attestations from hosted CI OIDC runners. Dispatching GitHub Actions via a GitHub App (`actions: write`) eliminates expiring registry tokens completely and eliminates cross-repo cascade tokens on GitHub (`yarddog`'s workflow never has to call `barnowl-ts`'s workflow — PackRat dispatches each affected repo directly).

---

## 2. Data Model & Persistence (`packrat-server`)

### 2.1 `LifecycleSchemeEntity` (`lifecycle_schemes` table)

Stores reusable server-wide lifecycle definitions:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `string` (UUID PK) | Primary key. |
| `name` | `string` (unique) | URL-safe scheme identifier, e.g. `standard` or `open-source` (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). |
| `description` | `string` | Optional human-readable summary. |
| `stagesJson` | `text` (JSON `string[]`) | Ordered array of `>= 2` unique stage slugs (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, no `--`). Example: `["dev", "stage", "prod", "public-release"]`. |
| `publicReleaseStage` | `string \| null` | Optional stage slug in `stagesJson` (typically the terminal stage, e.g. `"public-release"`) that triggers outbound GitHub `workflow_dispatch` when a public repository reaches a new highest version at that stage. |
| `createdAt` | `Date` | Creation timestamp. |
| `updatedAt` | `Date` | Last update timestamp. |

### 2.2 `RepositoryEntity` extensions (`repositories` table)

Extend `RepositoryEntity` (`packrat-server/src/core/namespace/repository-entity.ts`):

| Column | Type | Notes |
| :--- | :--- | :--- |
| `lifecycleSchemeId` | `string \| null` | Nullable FK to `lifecycle_schemes.id` (`on delete restrict`). `null` means lifecycle stages are disabled on this repository. |
| `defaultLifecycleStage` | `string \| null` | Nullable stage slug belonging to the bound scheme. `null` = bare URLs expose all versions; `<stage>` = bare URLs filter to versions that have reached at least `<stage>`. |
| `requirePromotePermission` | `boolean` | Default `false`. When `true`, `publish` keys can only publish into `stages[0]`, and advancing stages requires an explicit `promote` grant or admin session. |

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
   - `action` (`"publish" | "promote" | "cascade-promote" | "demote" | "backfill"`)
   - `fromStage` (`string | null`)
   - `toStage` (`string | null`)
   - `triggeredByResource` (`string | null` — e.g. `"/oci/main:acme/billing-api@0.1.33"` when promoted via transitive dependency cascade)
   - `actorDisplay` (`string` — e.g. `service:github-ci`, `service:yarddog`, or `admin`)
   - `note` (`string | null` — optional reason or CI/YardDog link)
   - `createdAt` (`Date`)

### 2.4 Attaching, Editing, or Detaching a Scheme on an Existing Repository

- **Attaching a scheme to a non-empty repository:** The Admin binding form requires choosing an **existing-versions backfill stage** (defaulting to `prod` so historical dependencies remain visible to `stage--prod` consumers; or `dev` if starting fresh). Binding updates all existing `lifecycleStage IS NULL` versions/manifests in that repository inside one transaction.
- **Editing a scheme:** Adding new stages (e.g. inserting `qa` between `dev` and `stage`, or appending `public-release` after `prod`) is always safe because stage comparison uses the current ordered `stages` array (`indexOf(version.lifecycleStage) >= indexOf(targetStage)`). Removing or renaming a stage is refused (`409 stage_in_use`) while any bound repository's `defaultLifecycleStage`, `publicReleaseStage`, or version rows currently hold that stage, unless an explicit replacement stage is chosen in the edit dialog.
- **Detaching a scheme:** Sets `lifecycleSchemeId = null` and `defaultLifecycleStage = null` on the repository; existing `lifecycleStage` columns may be retained inertly or cleared.

### 2.5 Exact Build-Time Dependency Provenance (`BuildDependencyEntity`)

Extend PackRat's write-once provenance domain (`TransactionSource`, `ProvenanceService`, `PUT /api/provenance`, and `PATCH /transactions/:id/metadata`) so every published `CatalogVersionEntity` or `OciManifestEntity` records its exact resolved dependency closure alongside `githubRepo`, `githubCommit`, `buildUrl`, and `buildLabel`.

#### `BuildDependencyEntity` (`build_dependencies` table)

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | `string` (UUID PK) | Primary key. |
| `sourceCatalogVersionId` | `string \| null` | Nullable FK to `catalog_versions.id` (`on delete cascade`). |
| `sourceOciManifestId` | `string \| null` | Nullable FK to `oci_manifests.id` (`on delete cascade`). Exactly one of `sourceCatalogVersionId` or `sourceOciManifestId` is non-null. |
| `dependencyFormat` | `ProvenanceFormat` | `"maven" \| "npm" \| "nuget" \| "pypi" \| "artifacts" \| "oci"`. |
| `dependencyPackageKey` | `string` | Normalized canonical package lookup key matching PackRat's catalog convention (lowercase PEP 503 normalized name for PyPI, lowercase NuGet ID, `groupId:artifactId` for Maven, `@scope/name` for npm, `<repo>` for OCI). |
| `dependencyDisplayName` | `string` | Human-readable package coordinate as recorded by the build tool. |
| `dependencyVersionKey` | `string` | Exact resolved version string (`0.1.13`, never a range expression; or `sha256:...` for base OCI image dependencies). |
| `dependencyIntegrity` | `string \| null` | Optional cryptographic hash from the lockfile (`sha512-...` or `sha256:...`). |
| `scope` | `"runtime" \| "dev" \| "optional"` | Dependency scope (defaults to `"runtime"`). Only `"runtime"` dependencies participate in lifecycle promotion cascading. |
| `isDirect` | `boolean` | `true` for direct dependencies of the built package/app; `false` for resolved transitive dependencies in the lockfile closure. |

**Indexes:**
- Forward BOM index: `(sourceCatalogVersionId)` and `(sourceOciManifestId)` — renders the exact **"Build Dependencies"** table for any version or OCI image in O(1) indexed query time.
- Reverse "Used By" & Cascade index: `(dependencyFormat, dependencyPackageKey, dependencyVersionKey)` — powers **"Used By"** impact analysis on library versions (e.g. showing every app and container image built against `barnowl-auth@0.1.12`) and links directly to `CatalogVersionEntity` / `OciManifestEntity` rows hosted in PackRat without brittle foreign keys when third-party dependencies (`express`, `fastapi`, `zod`) are also recorded in the BOM!

#### Language-Specific Exact Dependency Extraction (Replicating `flatten-maven-plugin` Everywhere)

1. **Maven (`Catalog.commit` + `packrat provenance set --maven-pom`):**
   - When a Maven release commits with a flattened POM (`flatten-maven-plugin`), PackRat automatically extracts exact compile/runtime `<dependencies>` (ignoring unresolved `${...}` property placeholders or version range brackets `[1.0,2.0)`).
   - For OCI images wrapping JVM services, `packrat provenance set --format oci ... --maven-pom target/.flattened-pom.xml` attaches the exact resolved Maven BOM directly to the container manifest.
2. **TypeScript / Node.js (`packrat provenance set --pnpm-lock` / `--npm-lock`):**
   - Parses `pnpm-lock.yaml` (v6/v9) or `package-lock.json` starting from the target workspace importer (`--workspace-dir .` or `--package-dir <pkg>`), walking the production `dependencies` graph (excluding `devDependencies` unless `--include-dev` is passed) to emit exact `(format: "npm", packageName, version, integrity, isDirect)` records.
   - Works identically whether attached to a published `@scope/pkg` npm version or an `oci` application container image!
3. **Python (`packrat provenance set --uv-lock` / `--python-freeze`):**
   - Parses `uv.lock` (walking `[package]` production dependency edges from the target project/package) or `uv pip freeze` / `pip freeze` (`name==version` lines), normalizing project names via PEP 503 (`[-_.]+` &rarr; `-`) so `barnowl_auth` and `barnowl-auth` match `CatalogVersionEntity` deterministically.
4. **.NET / NuGet (`packrat provenance set --nuget-assets` / `--nuget-lock`):**
   - Parses `obj/project.assets.json` (`targets[tfm]` runtime libraries) or `packages.lock.json` to emit exact `(format: "nuget", packageName, version)` records.
5. **Base OCI Images (`--base-image <repo@sha256:...>`):**
   - Optional flag recording the exact base container digest (`format: "oci"`) so base-image lineage is tracked alongside language packages.

### 2.6 Outbound Public-Release Dispatch Configuration & Audit (`PublicReleaseDispatchEntity`)

To publish `public-release`-promoted open-source packages to `npmjs.org`, `pypi.org`, `ghcr.io`, and GitHub Releases via GitHub Actions OIDC without expiring tokens:

1. **GitHub App configuration (`/admin/lifecycles` or `GitHubDispatchSettingsEntity`):**
   - Stores GitHub App `appId`, `installationId`, encrypted/owner-only PEM private key (or `0600` key file under `PACKRAT_DATA_ROOT`), default workflow filename (default: `"promote.yaml"`), and allowed public GitHub organization prefixes (e.g. `["quantgebra/"]` — ensuring private organizations such as internal repositories are **never** dispatched externally even if they share a lifecycle scheme).
2. **Delivery & retry ledger `PublicReleaseDispatchEntity` (`public_release_dispatches`):**
   - `id` (UUID PK)
   - `lifecycleEventId` (`string`, FK to `lifecycle_events.id`)
   - `githubRepo` (`string` — e.g. `"quantgebra/barnowl-ts"`)
   - `githubCommit` (`string` — 40-char SHA from provenance)
   - `version` (`string` — e.g. `"0.1.13"`)
   - `workflowFile` (`string` — `"promote.yaml"`)
   - `status` (`"pending" | "dispatched" | "failed"`)
   - `httpStatus` (`number | null`)
   - `errorMessage` (`string | null`)
   - `attempts` (`number`)
   - `createdAt` / `dispatchedAt` (`Date`)

---

## 3. Publish, Promotion, Cascading, Public Dispatch & RBAC Rules

### 3.1 Initial Stage on Publish

- **Catalog modules (Maven, npm, NuGet, PyPI, Generic Artifacts):** When `Catalog.commit(...)` creates a `CatalogVersionEntity` in a repository with a bound scheme, it initializes `lifecycleStage = scheme.stages[0]` (e.g. `dev`) and records a `"publish"` `LifecycleEventEntity`.
- **OCI (`/v2/`):** When `OciRepository.publishManifest(...)` creates (or restores) an `OciManifestEntity` in `/oci/main` while a scheme is bound, a newly published manifest initializes `lifecycleStage = scheme.stages[0]`. Re-pushing an already-promoted manifest digest **never downgrades** its existing `lifecycleStage`.
- **Writes to `stage--<tag>` URLs are always rejected:** All uploads, transaction staging URLs, `npm publish`, `dotnet nuget push`, and OCI blob/manifest pushes must use the canonical repository mount. Any write targeting a `stage--<tag>` path returns `405` / `400` (`stage_url_read_only`).

### 3.2 Sequential Promotion & Demotion Semantics

- **Sequential promotion (default):**
  - Promoting version `V` to `targetStage` checks `V.lifecycleStage`:
    - If `indexOf(V.lifecycleStage) >= indexOf(targetStage)`: **idempotent `200 OK`** (`already_at_or_above_stage`) so CI and YardDog retries are safe.
    - If `indexOf(V.lifecycleStage) === indexOf(targetStage) - 1`: advances `V.lifecycleStage = targetStage` and records a `"promote"` event.
    - Otherwise (skipping an intermediate stage, e.g. `dev -> prod` skipping `stage`): returns `409 invalid_stage_transition` unless `allowFastTrack: true` is passed by an administrator (or an actor explicitly granted fast-track rights).
- **Demotion / withdrawal:**
  - `POST /api/lifecycle/demote` sets `V.lifecycleStage` to a lower stage (e.g. `prod -> stage` so it remains in `stage--stage` and `stage--dev` while disappearing from `stage--prod`) or `null` (withdrawn from all `stage--*` views while keeping audit history and CAS bytes intact). Demotion never cascades downward to shared dependencies (since other `prod` services may still rely on them).

### 3.3 Transitive First-Party Dependency & Monorepo Sibling Cascading

When `POST /api/lifecycle/promote` runs with `cascadeDependencies: true` (the default):

1. **Resolve First-Party Runtime Closure in SQL:**
   - Starting from the promoted root artifact (`CatalogVersionEntity` or `OciManifestEntity`), `LifecycleService` performs a breadth-first traversal over `BuildDependencyEntity` rows where `scope = "runtime"` and `(dependencyFormat, dependencyPackageKey, dependencyVersionKey)` matches a `CatalogVersionEntity` or `OciManifestEntity` hosted in PackRat (ignoring third-party packages like `express` or `sqlalchemy` that have no PackRat catalog row).
2. **Sibling Monorepo Expansion:**
   - For the root artifact and every matched first-party dependency that carries `(githubRepo, githubCommit)` provenance, `LifecycleService` also includes all sibling `CatalogVersionEntity` rows in PackRat published from that exact same `(githubRepo, githubCommit, version)` — ensuring multi-package monorepos (such as `@quantgebra/yarddog-*`, `@quantgebra/barnowl-*`, or `barnowl-*` Python packages) always advance all sibling packages in lockstep even if the consuming app only imported a subset of them.
3. **Monotonic Upward-Only Advancement:**
   - For each artifact `D` in the expanded closure whose repository has a bound lifecycle scheme containing `targetStage`:
     - If `D.lifecycleStage` is already at or above `targetStage` (`indexOf(D.lifecycleStage) >= indexOf(targetStage)`), `D` is left untouched (`skipped`).
     - If `D.lifecycleStage` is below `targetStage`, `D.lifecycleStage` advances to `targetStage` (cascaded dependencies advance up to `targetStage` directly without failing on intermediate stage gaps so shared libraries that do not have standalone `stage` deployments advance cleanly alongside the first app that proves them in `stage` or `prod`), recording a `"cascade-promote"` `LifecycleEventEntity` with `triggeredByResource` pointing to the root artifact.

### 3.4 Outbound GitHub Actions OIDC Public-Release Dispatch

```mermaid
sequenceDiagram
    participant YD as YardDog / Admin / CLI
    participant PR as PackRat Server (LifecycleService)
    participant GH as GitHub Actions (promote.yaml)
    participant Pub as npmjs.org / pypi.org / ghcr.io

    YD->>PR: POST /api/lifecycle/promote (app@0.1.33 -> public-release, cascade=true)
    PR->>PR: SQL transaction: advance app@0.1.33 & barnowl@0.1.13 -> public-release
    PR->>PR: Check strict version monotonicity per githubRepo at public-release
    PR-->>YD: 200 OK (promoted: [app@0.1.33, barnowl@0.1.13], dispatches queued)
    PR->>GH: GitHub App workflow_dispatch: quantgebra/yarddog promote.yaml (version=0.1.33)
    PR->>GH: GitHub App workflow_dispatch: quantgebra/barnowl-ts promote.yaml (version=0.1.13)
    GH->>PR: Fetch exact verified .tgz / .whl / OCI bytes (read-only PACKRAT_API_KEY)
    GH->>Pub: OIDC Trusted Publish (--provenance) + GHCR :latest + GitHub Release v...
```

When a promotion transaction commits on a scheme with `publicReleaseStage = targetStage`:

1. **Group by `(githubRepo, version, githubCommit)`:**
   - Collect all artifacts (root + cascaded libraries) that **newly transitioned** into `publicReleaseStage` during this promotion and carry valid `githubRepo` + `githubCommit` provenance matching an allowed public GitHub organization prefix (e.g. `quantgebra/`).
2. **Strict Public Monotonicity Guard (`version > priorHighestAtPublicReleaseStage`):**
   - Suppose `barnowl-ts@0.1.13` was already promoted to `public-release` yesterday, and today another app pinning older `barnowl-ts@0.1.10` is promoted to `public-release`.
   - Even though `0.1.10` enters `public-release` internally in PackRat, `0.1.10 < 0.1.13` (`priorHighestAtPublicReleaseStage`), so PackRat **does not** dispatch `promote.yaml` for `0.1.10` — preventing an older patch from moving public `latest` backwards or cutting out-of-order GitHub Releases.
3. **Out-of-Transaction GitHub App Dispatch:**
   - Strictly *after* the database transaction commits `PublicReleaseDispatchEntity` rows as `"pending"`, PackRat mints a short-lived GitHub App installation token (`actions: write`) and calls:
     ```text
     POST https://api.github.com/repos/{owner}/{repo}/actions/workflows/promote.yaml/dispatches
     { "ref": "main", "inputs": { "version": "<version>", "commit": "<githubCommit>" } }
     ```
   - Each repository's thin `.github/workflows/promote.yaml` (delegating to `quantgebra/yarddog-workflows`) pulls the exact SHA-256-verified `.tgz` / `.whl` / OCI artifacts from PackRat using a read-only `pr_...` key, publishes those exact bytes to `npmjs.org` / `pypi.org` / `ghcr.io` via repo-scoped OIDC Trusted Publishing, and creates Git tag `v<version>` + GitHub Release notes via built-in `GITHUB_TOKEN`.
   - Any failed HTTP dispatch (e.g. transient GitHub 5xx) records `"failed"` with `errorMessage` on `PublicReleaseDispatchEntity` and can be retried with one click from `/admin/lifecycles` or `POST /api/lifecycle/dispatches/:id/retry`.

### 3.5 RBAC Permissions (`GrantRule` & `Permissions`)

- **Default ergonomic rule (zero extra setup for Git-Ops):**
  - Any API key with `publish` permission covering the target repository/package path (e.g. `publish:pypi:main`, `publish:oci:main`, `publish:all`, or a custom `/oci/main/quantgebra` rule) may both publish (entering `stages[0]`) and promote/demote packages within that path.
  - When `cascadeDependencies: true` is used, the actor must hold promote rights on the **root** artifact being promoted; first-party runtime dependencies recorded in that root artifact's sealed build provenance advance automatically as part of that authorized root promotion without requiring CI/YardDog keys to hold broad `publish:all` rights across every shared library path.
  - Browser administrators (`actor.isAdmin` with matching `Origin`) may promote, fast-track, retry GitHub dispatches, or demote any package from the Web UI.
- **Optional separation-of-duties extension on `GrantRule` (`packrat-server/src/core/auth/grant-rule.ts`):**
  - Add `"promote"` to `PERMISSION_NAMES` (`["publish", "promote", "admin"]`) with optional `stages?: string[]` on `GrantJsonSchema`:
    ```json
    {
      "permission": "promote",
      "path": "/oci/main/quantgebra",
      "stages": ["stage", "prod", "public-release"]
    }
    ```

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
       - For each stage `S` in the scheme that has `>= 1` version of the package, `"dist-tags"[S] = NpmVersion.latest(versionsInStage(S))`.
       - `"dist-tags".latest` resolves to `NpmVersion.latest(versionsInStage(highestOccupiedStage))` — meaning once any version reaches `prod`, `npm install @org/pkg` installs the latest `prod` release while `npm install @org/pkg@dev` installs the latest `dev` build!
   - **Stage-fenced registry `/npm/main/stage--:stage`:**
     - Packument `versions` and `time` include only versions at or above `:stage`.
     - `"dist-tags"` exposes `latest` (set to `NpmVersion.latest(versionsInStage(:stage))`) plus stages `>= :stage`, and `dist.tarball` URLs point to `/npm/main/stage--:stage/<pkg>/-/<tarball>.tgz`.
     - Tarball `GET`/`HEAD` requests under `stage--:stage` verify stage membership (`404` if unpromoted).

5. **Generic Artifacts (`ArtifactController`)**
   - Serves read-only package metadata, file downloads, and `<version>.zip` archive downloads under `/artifacts/main/stage--:stage/...`, returning `404` for versions below `:stage`.

6. **OCI (`OciController` & `OciRepository`)**
   - Route parser inspects the `<name>` segment after `/v2/`: if `<name>` starts with `stage--<tag>/<realRepositoryName>`, `OciController` validates `<tag>` against `/oci/main`'s bound lifecycle scheme (`404 NAME_UNKNOWN` if invalid) and sets `requestedStage = <tag>` on `realRepositoryName`.
   - **Write endpoints** (`POST/PATCH/PUT/DELETE .../blobs/uploads/...`, `PUT .../manifests/...`) reject `stage--<tag>/...` with `405 UNSUPPORTED`.
   - **`GET /v2/stage--<tag>/<repo>/tags/list`:** Lists only active tags whose target `OciManifestEntity` satisfies `<tag>`. Response JSON `name` and pagination `Link` header preserve `stage--<tag>/<repo>` so OCI clients paginating tags stay within the stage view.
   - **`GET|HEAD /v2/stage--<tag>/<repo>/manifests/<ref>`:** Resolves `<ref>` (tag or `sha256:...` digest) in `<repo>`; if the resolved manifest has not reached `<tag>`, throws `404 MANIFEST_UNKNOWN`.
   - **Multi-arch indexes & referrers:** When a multi-arch OCI image index (`oci.image.index.v1` or `docker.distribution.manifest.list.v2`) is published, promoted, or demoted in `<repo>`, `LifecycleService` propagates the stage transition to its referenced child platform `OciManifestEntity` rows (and attached `subjectDigest` referrer manifests) in `<repo>`.
   - **`GET|HEAD /v2/stage--<tag>/<repo>/blobs/<digest>`:** Serves the blob when it belongs to `<repo>` and `<repo>` has at least one active manifest at or above `<tag>`.

---

## 5. REST API, `packrat` CLI, Web UI & MCP

### 5.1 Extended Provenance REST API (`PUT /api/provenance` & `PATCH /transactions/:id/metadata`)

Extend `ProvenanceUpdateBodySchema` (backwards-compatible; `dependencies` is optional):

```json
{
  "format": "oci",
  "packageName": "quantgebra/yarddog-server",
  "version": "sha256:49d417254a592231e7fdde137e79022fab2c8a6f4d680bdf49373e2150460c9a",
  "githubRepo": "https://github.com/quantgebra/yarddog",
  "githubCommit": "8077d40082761217ea9061fa8b7b8bcd96a02859",
  "buildUrl": "https://github.com/quantgebra/yarddog/actions/runs/123456789",
  "buildLabel": "CI and Publish #33",
  "dependencies": [
    {
      "format": "npm",
      "packageName": "@quantgebra/barnowl-auth",
      "version": "0.1.13",
      "integrity": "sha512-zob2ouZ3uThwauFlkyVd5OsOJAwjuDqnH5eO+wf7hjlnJ8o2X+HXERKaj6GWT/VZWIvp3RZ/2GqtI62q/Ju55Q==",
      "scope": "runtime",
      "isDirect": true
    },
    {
      "format": "npm",
      "packageName": "express",
      "version": "5.3.0",
      "scope": "runtime",
      "isDirect": true
    }
  ]
}
```

### 5.2 Promotion & Demotion REST API (`LifecycleController`)

Modeled after `ProvenanceController`, authenticated via `requirePackageActor`:

- **`POST /api/lifecycle/promote`**
  ```json
  {
    "format": "oci",
    "repository": "main",
    "packageName": "quantgebra/yarddog-server",
    "version": "0.1.33",
    "stage": "public-release",
    "cascadeDependencies": true,
    "allowFastTrack": false,
    "note": "YardDog public-release promotion"
  }
  ```
  Returns `200 OK` including the root promotion, all cascaded first-party artifacts, and any queued GitHub OIDC dispatches:
  ```json
  {
    "status": "promoted",
    "format": "oci",
    "mountPath": "/oci/main",
    "packageName": "quantgebra/yarddog-server",
    "version": "0.1.33",
    "digest": "sha256:49d41725...",
    "previousStage": "prod",
    "stage": "public-release",
    "scheme": "open-source",
    "stages": ["dev", "stage", "prod", "public-release"],
    "cascaded": [
      {
        "format": "npm",
        "mountPath": "/npm/main",
        "packageName": "@quantgebra/yarddog-server",
        "version": "0.1.33",
        "previousStage": "prod",
        "stage": "public-release"
      },
      {
        "format": "npm",
        "mountPath": "/npm/main",
        "packageName": "@quantgebra/barnowl-auth",
        "version": "0.1.13",
        "previousStage": "dev",
        "stage": "public-release"
      }
    ],
    "dispatches": [
      {
        "id": "d8f1...",
        "githubRepo": "quantgebra/yarddog",
        "version": "0.1.33",
        "githubCommit": "8077d40...",
        "status": "dispatched"
      },
      {
        "id": "e4a2...",
        "githubRepo": "quantgebra/barnowl-ts",
        "version": "0.1.13",
        "githubCommit": "090a3b0...",
        "status": "dispatched"
      }
    ]
  }
  ```

- **`POST /api/lifecycle/demote`**
  ```json
  {
    "format": "pypi",
    "packageName": "bearpond",
    "version": "0.1.72",
    "toStage": "dev",
    "note": "Regression in integration suite"
  }
  ```

- **`POST /api/lifecycle/dispatches/:id/retry`** *(admin only)* — retries a failed GitHub `workflow_dispatch`.

### 5.3 `packrat` CLI Commands (`packrat-cli`)

1. **Exact lockfile dependency capture on `packrat provenance set` (and `packrat transaction update-metadata`):**
   ```bash
   # TypeScript / Node.js package or OCI image — resolves exact runtime dependencies from pnpm-lock.yaml:
   packrat --server https://packrat.example.com provenance set \
     --format oci \
     --package quantgebra/yarddog-server \
     --version 0.1.33 \
     --github-env \
     --pnpm-lock ./pnpm-lock.yaml \
     --package-dir ./yarddog-server

   # Python package or OCI image — resolves exact runtime wheels from uv.lock (or --python-freeze):
   packrat --server https://packrat.example.com provenance set \
     --format pypi \
     --package bearpond-http \
     --version 0.1.21 \
     --github-env \
     --uv-lock ./uv.lock \
     --package-dir ./bearpond-http

   # .NET / NuGet or flattened Maven POM:
   packrat --server https://packrat.example.com provenance set \
     --format nuget \
     --package Acme.OrderEngine \
     --version 2.4.1 \
     --github-env \
     --nuget-assets ./src/Acme.OrderEngine/obj/project.assets.json
   ```

2. **Lifecycle promotion & demotion commands (`packrat lifecycle`):**
   ```bash
   # Promote an app (cascading first-party runtime dependencies & triggering GitHub public-release OIDC if applicable):
   packrat --server https://packrat.example.com lifecycle promote \
     --format oci \
     --package quantgebra/yarddog-server \
     --version 0.1.33 \
     --stage public-release \
     --note "YardDog public-release promotion"

   # Promote without cascading dependencies (--no-cascade):
   packrat --server https://packrat.example.com lifecycle promote \
     --format npm \
     --package @quantgebra/barnowl-auth \
     --version 0.1.13 \
     --stage public-release \
     --no-cascade

   # Demote a release back to an earlier stage (or --withdraw-all):
   packrat --server https://packrat.example.com lifecycle demote \
     --format maven \
     --repo releases \
     --package com.example:order-orchestrator \
     --version 5.0.214 \
     --to-stage dev
   ```

### 5.4 Web UI Additions

1. **Admin -> Lifecycles (`/admin/lifecycles`)**
   - Create, inspect, and edit server-level lifecycle schemes (name, description, ordered stage list, and optional `Public-release GitHub trigger stage`).
   - Repository Lifecycle Bindings table listing every served repository (`/maven/releases`, `/npm/main`, `/nuget/main`, `/pypi/main`, `/artifacts/main`, `/oci/main`), its assigned scheme, bare-URL default visibility, and `Require explicit promote permission` toggle.
   - GitHub App Dispatch configuration card (`appId`, `installationId`, private key, workflow filename `promote.yaml`, allowed public org prefixes) plus a recent `Public-Release Dispatches` status table with one-click `Retry`.
2. **Overview & Package Pages (Levels 1, 2, and 3)**
   - **Stage badges & consume URL switcher:** Display each version's current stage pill (`public-release`, `prod`, `stage`, `dev`) and let users toggle install/pull snippets between the bare URL and any `stage--<tag>` URL.
   - **Exact Build Dependencies & Reverse "Used By" panels:** On Level 3 release/tag detail pages, display the exact build-time `Dependencies` table (linking internal first-party dependencies directly to their PackRat version page with their current stage badge!) and a reverse **`Used By`** table listing every downstream package version and OCI container image built against this version.
   - **Admin Promote / Demote controls & Lifecycle History:** One-click `Promote to <nextStage>` (showing a preview of which first-party dependencies will cascade) and chronological `Lifecycle History` timeline (`dev -> stage -> prod -> public-release`).

### 5.5 MCP Server (`/mcp`) & Agent Skills

- Include `lifecycleScheme`, `defaultLifecycleStage`, and `stageUrls` in `list_repositories` responses.
- Include `lifecycleStage`, `buildDependencies`, and reverse `usedBy` consumers in `get_package_version` and OCI manifest inspection tools, plus optional `stage` filtering on `list_package_versions`.
- Document lockfile provenance flags (`--pnpm-lock`, `--uv-lock`, `--nuget-assets`, `--maven-pom`), `stage--<tag>` client URLs, `packrat lifecycle promote|demote`, and `/admin/lifecycles` administration in `packrat-packages` and `packrat-server` skills.

---

## 6. Phased Implementation Roadmap

1. **Phase 1 — Exact Build-Dependency Provenance (`BuildDependencyEntity` & CLI Lockfile Collectors)**
   - Add `BuildDependencyEntity` to `Database.schemas`, auto-extract flattened Maven POM dependencies on `Catalog.commit`, and extend `ProvenanceService` / `PUT /api/provenance` / `PATCH /transactions/:id/metadata` to persist `dependencies[]`.
   - Implement `--pnpm-lock`, `--npm-lock`, `--uv-lock`, `--python-freeze`, `--maven-pom`, and `--nuget-assets` parsers in `packrat-cli` (`packrat provenance set` & `packrat transaction update-metadata`).
   - Add `Build Dependencies` and reverse `Used By` panels to Level 3 package & OCI detail views and `/mcp`.

2. **Phase 2 — Core Lifecycle Schema, `LifecycleRegistry`, `LifecycleService` & Dependency Cascade**
   - Add `LifecycleSchemeEntity`, `LifecycleEventEntity`, and lifecycle columns on `RepositoryEntity`, `CatalogVersionEntity`, and `OciManifestEntity`.
   - Implement `LifecycleRegistry` and `LifecycleService`: entry-stage assignment on publish, sequential promote/demote, multi-arch OCI child-manifest propagation, transitive first-party `BuildDependencyEntity` + monorepo sibling cascading, and repository backfill.
   - Extend `GrantRule` / `Permissions` with optional `"promote"` grants and `AuditService` action constants.

3. **Phase 3 — Promotion REST API, `packrat lifecycle` CLI & Outbound GitHub App Dispatch**
   - Implement `LifecycleController` (`POST /api/lifecycle/promote`, `POST /api/lifecycle/demote`, `POST /api/lifecycle/dispatches/:id/retry`) and `packrat lifecycle promote|demote` CLI commands.
   - Implement `PublicReleaseDispatchEntity` and GitHub App `workflow_dispatch` delivery (strictly outside DB transactions, guarded by allowed public org prefixes and strict version monotonicity).

4. **Phase 4 — `stage--<tag>` Routing Across All 6 Formats**
   - Wire `stage--<tag>` read routes and bare-URL `defaultLifecycleStage` filtering across Maven, PyPI, NuGet, Generic Artifacts, npm (including dynamic multi-stage `"dist-tags"` in `buildPackument`), and OCI (`/v2/stage--<tag>/<repo>/...` including `/tags/list`, `/manifests/<ref>`, `/referrers/<digest>`, `/blobs/<digest>`, and multi-arch index pulls).
   - Verify write attempts to `stage--<tag>` return `405`/`400` and unknown stages return `404`.

5. **Phase 5 — Admin UI (`/admin/lifecycles`), Package Workbench UI, MCP & Skills**
   - Build `/admin/lifecycles` (schemes, repository bindings, GitHub App dispatch config & retry ledger).
   - Add stage pills, `stage--<tag>` consume URL selector, cascade preview on Promote, and `Lifecycle History` timeline across all 6 format UIs; update `/mcp` and `packrat-packages` + `packrat-server` skills.

6. **Phase 6 — End-to-End Verification**
   - Run full behavior test suite on both SQLite and PostgreSQL 16 (`TEST_DATABASE_URL`), plus `pnpm run check` (`tsc` + `depcruise`).
