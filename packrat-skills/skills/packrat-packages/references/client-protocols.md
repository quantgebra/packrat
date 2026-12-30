# Native Client Setup & Publish Recipes

Replace `https://packrat.example` with your PackRat server origin. Use a **personal API key** (`/account/keys`, optionally with a **read-only ceiling**) on developer workstations for read/download access, and an API key issued for a **service account** (`/admin/users` + `/account/keys/new`) with the appropriate `publish:<module>:<repository>` role in CI pipelines for publishing.

All six package formats publish exclusively through an open transaction (`packrat transaction start` &rarr; stage via native tool &rarr; optional `update-metadata --dependencies-file` &rarr; `packrat transaction commit`). Bare pushes directly to canonical read endpoints (`/npm/main`, `/nuget/main/api/v2/package`, `/v2/<repo>`) are rejected with HTTP `405`.

---

## 1. Maven (`/maven/<repository>`, default `/maven/releases`)

### Generate `settings.xml` referencing `PACKRAT_API_KEY`

```bash
packrat maven settings-generate \
  --out packrat-settings.xml \
  --download-repository packrat-releases
```

Or configure `~/.m2/settings.xml` manually:

```xml
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
  <servers>
    <server>
      <id>packrat</id>
      <username>packrat</username>
      <password>${env.PACKRAT_API_KEY}</password>
    </server>
  </servers>
</settings>
```

### Consuming dependencies (`pom.xml` / Gradle)

```xml
<repositories>
  <repository>
    <id>packrat</id>
    <url>https://packrat.example/maven/releases</url>
    <releases><enabled>true</enabled></releases>
    <snapshots><enabled>false</enabled></snapshots>
  </repository>
</repositories>
```

In Gradle (`build.gradle.kts`):

```kotlin
repositories {
    maven {
        url = uri("https://packrat.example/maven/releases")
        credentials {
            username = "packrat"
            password = System.getenv("PACKRAT_API_KEY")
        }
    }
}
```

### Transactional Maven CI Deploy

Maven deploys multiple files (`.pom`, `.jar`, `-sources.jar`, `.sha1`, `.md5`, `.sha256`, `.sha512`) one `PUT` at a time. Deploying into a transaction URL stages every file, verifies all checksums atomically on commit, and automatically indexes concrete non-test dependencies from the deployed `.pom`:

```bash
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)

mvn -B -s packrat-settings.xml deploy \
  -DskipTests \
  -DaltDeploymentRepository="packrat::https://packrat.example/transactions/$TXN_ID/maven/releases"

packrat --server https://packrat.example transaction commit "$TXN_ID"
```

- **Important invariants**:
  - `-SNAPSHOT` versions are rejected (`400 snapshots_not_supported`). Cut immutable release versions (for example `1.4.0` or `1.4.0-<build>`).
  - Re-publishing an already committed `groupId:artifactId:version` fails with `409`.
  - Every uploaded checksum file (`.md5`, `.sha1`, `.sha256`, `.sha512`) must match the actual uploaded artifact bytes.

---

## 2. npm (`/npm/main`)

### Consuming packages (`.npmrc`)

For all packages or for a specific scope (`@myorg`):

```ini
# Scoped to @myorg (omit @myorg: to use PackRat as the default registry):
@myorg:registry=https://packrat.example/npm/main/
//packrat.example/npm/main/:_authToken=${PACKRAT_API_KEY}
always-auth=true
```

### Transactional npm / pnpm Publishing from CI

Open a transaction, point `npm publish` at `/transactions/$TXN_ID/npm/main/` (supplying `_authToken` for the transaction registry path), optionally attach resolved lockfile dependencies, and commit:

```bash
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)
TXN_REGISTRY="https://packrat.example/transactions/$TXN_ID/npm/main/"
TXN_AUTH_KEY="${TXN_REGISTRY#https:}:_authToken"

npm publish \
  --registry "$TXN_REGISTRY" \
  "--${TXN_AUTH_KEY}=${PACKRAT_API_KEY}"

# Optional: attach exact resolved runtime dependencies from pnpm-lock.yaml / package-lock.json
# packrat --server https://packrat.example transaction update-metadata "$TXN_ID" \
#   --dependencies-file resolved-dependencies.json

packrat --server https://packrat.example transaction commit "$TXN_ID"
```

- Multi-package monorepos stage every workspace package into the same `$TXN_ID` and publish them together in one atomic `commit`.
- PackRat extracts `package.json` directly from the uploaded `.tgz` archive (ignoring untrusted outer metadata claims) and computes `shasum` (SHA-1) and `integrity` (`sha512-...`) from the real bytes.
- Published versions are sealed and cannot be overwritten.

---

## 3. NuGet (`/nuget/main/v3/index.json`)

### Register feed for restore / install

```bash
dotnet nuget add source "https://packrat.example/nuget/main/v3/index.json" \
  --name packrat \
  --username packrat \
  --password "$PACKRAT_API_KEY" \
  --store-password-in-clear-text
```

### Transactional `.nupkg` Push from CI

The canonical `/nuget/main/v3/index.json` service index is read-only. To publish one or more `.nupkg` files atomically with GitHub provenance (and optional `packages.lock.json` resolved dependencies), push against the transaction's NuGet v3 index `/transactions/$TXN_ID/nuget/main/v3/index.json`:

```bash
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)

dotnet nuget push artifacts/*.nupkg \
  --source "https://packrat.example/transactions/$TXN_ID/nuget/main/v3/index.json" \
  --api-key "$PACKRAT_API_KEY"

# Optional: attach resolved dependencies from packages.lock.json
# packrat --server https://packrat.example transaction update-metadata "$TXN_ID" \
#   --dependencies-file resolved-dependencies.json

packrat --server https://packrat.example transaction commit "$TXN_ID"
```

---

## 4. Python / PyPI (`/pypi/main/simple/`)

### Installing with `pip` or `uv`

```bash
pip install \
  --index-url "https://__token__:${PACKRAT_API_KEY}@packrat.example/pypi/main/simple/" \
  my-package

# Or as an extra index alongside public PyPI:
pip install \
  --extra-index-url "https://__token__:${PACKRAT_API_KEY}@packrat.example/pypi/main/simple/" \
  my-package
```

### Publishing wheels & sdists transactionally

Build distributions (`python -m build` or `uv build`), stage all wheels and the `.tar.gz` sdist in a single transaction, optionally attach resolved `uv.lock` dependencies, and commit:

```bash
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)

# Runs twine against /transactions/$TXN_ID/pypi/main/ without committing automatically:
packrat --server https://packrat.example pypi upload "$TXN_ID" dist/*.whl dist/*.tar.gz

# Optional: attach resolved runtime dependencies from uv.lock
# packrat --server https://packrat.example transaction update-metadata "$TXN_ID" \
#   --dependencies-file resolved-dependencies.json

# Validate metadata and publish all files together:
packrat --server https://packrat.example transaction commit "$TXN_ID"
```

### Withdrawing (Yanking) a defective Python version

Withdrawing sets PEP 592 `data-yanked` on the simple index so `pip` and `uv` avoid selecting the version unless pinned explicitly, while keeping existing files downloadable:

```bash
packrat --server https://packrat.example pypi withdraw my-package 1.2.0 \
  --reason "Regression in connection pooling; upgrade to 1.2.1"
```

---

## 5. OCI Container Images & Artifacts (`/v2/`, publish role `publish:oci:main` / scope `/oci/main`)

OCI clients talk to `/v2/`. Ensure the service account (or user) owning the CI API key holds `publish:oci:main` (or `publish:all`, or a custom publish rule covering `/oci/main/<subpath>`).

Pushes stage under the reserved `transactions/<txnId>/` repository prefix (`<oci-host>/transactions/<txnId>/<repository>:<tag>`). Inside the open transaction, Docker / Buildx / ORAS / Helm can freely push blobs, mount already-committed blobs from `<repository>` or sibling repositories, push multi-arch child manifests and image indexes, and read staged manifests/blobs back before commit. Nothing appears on `<oci-host>/<repository>` until `packrat transaction commit` promotes the staged blobs, manifests (stamped with the transaction's provenance), tags, and resolved dependencies atomically:

```bash
# Authenticate Docker, Podman, ORAS, or Helm against the registry host:
echo "$PACKRAT_API_KEY" | docker login packrat.example -u packrat --password-stdin

# 1. Start a transaction carrying GitHub provenance:
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)

# 2. Build and push one or more tags (or multi-arch Buildx indexes) into transactions/$TXN_ID/<repo>:
docker build \
  -t "packrat.example/transactions/$TXN_ID/platform/worker:1.4.0" \
  -t "packrat.example/transactions/$TXN_ID/platform/worker:main" \
  .
docker push "packrat.example/transactions/$TXN_ID/platform/worker:1.4.0"
docker push "packrat.example/transactions/$TXN_ID/platform/worker:main"

# 3. Optional: attach exact resolved runtime dependencies baked into the image (pnpm-lock.yaml / uv.lock / packages.lock.json):
# packrat --server https://packrat.example transaction update-metadata "$TXN_ID" \
#   --dependencies-file resolved-dependencies.json

# 4. Atomically promote staged blobs, manifests, tags, provenance, and dependencies into platform/worker:
packrat --server https://packrat.example transaction commit "$TXN_ID"

# Pull from the canonical repository by mutable tag or immutable digest:
docker pull packrat.example/platform/worker:1.4.0
docker pull packrat.example/platform/worker@sha256:...

# Push arbitrary OCI artifacts or Helm charts transactionally:
helm push my-chart-0.3.0.tgz "oci://packrat.example/transactions/$TXN_ID/charts"
oras push "packrat.example/transactions/$TXN_ID/bundles/policy:1.0.0" ./policy.wasm:application/wasm

# Soft-delete an unused OCI repository (requires 0 recorded pulls; leaves shared CAS blobs intact):
curl -fsSL -X DELETE \
  -H "Authorization: Bearer ${PACKRAT_API_KEY:?}" \
  https://packrat.example/api/oci/repositories/platform/worker
```

---

## 6. Generic Build Artifacts (`/artifacts/main`)

Use Generic Artifacts for ZIPs, binaries, firmware bundles, or reports that are not Maven/npm/NuGet/PyPI/OCI packages. Every generic package version records a `buildinfo.json` declaration hashing every file in the version:

```bash
# 1. Hash the output files once and generate buildinfo.json:
packrat buildinfo generate ./out/app-linux-amd64 ./out/schema.sql \
  --repo "https://github.com/$GITHUB_REPOSITORY" \
  --commit "$GITHUB_SHA" \
  --builder "github-actions" \
  --tool "node=24.0.0" \
  --out buildinfo.json

# 2. Start a transaction (with --github-env to also record the CI build run URL), stage the files + buildinfo.json, and commit:
TXN_ID=$(packrat --server https://packrat.example transaction start --github-env)
packrat --server https://packrat.example transaction upload "$TXN_ID" \
  ./out/app-linux-amd64 ./out/schema.sql \
  --package my-service-bundle \
  --version 1.4.0 \
  --buildinfo buildinfo.json
packrat --server https://packrat.example transaction commit "$TXN_ID"
```

### Listing and downloading generic artifacts

```bash
packrat packages
packrat versions my-service-bundle
packrat artifacts my-service-bundle 1.4.0

# Download the entire version as a ZIP archive (files placed under artifacts/):
packrat download my-service-bundle 1.4.0 --out my-service-bundle-1.4.0.zip

# Download one specific file from the version:
packrat download my-service-bundle 1.4.0 --file app-linux-amd64 --out ./app-linux-amd64
```
