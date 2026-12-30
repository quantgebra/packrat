<!-- this explains the shared upload lifecycle, native deployment URLs, recovery, and its current limits. -->

# Upload transactions

A transaction is a private container for a set of related writes. Open it, write files into it, then explicitly commit it. Writing never commits automatically. A transaction has no format and no target: each file is written to a repository's path, and the module owning that repository checks the file and says which package version it belongs to. One transaction can hold several package versions, and files for several repositories. Maven, Python, generic and NuGet files use this lifecycle. A native `dotnet nuget push` goes through it too: the server opens, writes and commits one transaction within the push request.

## Repository paths

Every repository has a path in one namespace, `/<module>/<repository>`. Maven repositories are `/maven/<name>`, with `/maven/releases` by default; PyPI, NuGet and generic artifacts each have one repository, `/pypi/main`, `/nuget/main` and `/artifacts/main`. A repository's downloads are served beneath its path. Files are written into a transaction beneath `/transactions/<id>` followed by the repository's path, such as `/transactions/<id>/maven/releases/`.

## Shared endpoints

All calls require authentication. Use HTTP Basic with your PackRat key as the password, or the existing `X-NuGet-ApiKey` header. The transaction ID selects the container; it does not replace the key. Only the key or signed-in user that opened a transaction can use it. Any authenticated key can open one, but only an upload key can write to it, and only into the repositories the key was given when an administrator created it: a key limited to `/maven/releases` gets 403 `upload_forbidden` for a file under `/pypi/main`. Commit checks the key's repositories again for every file it publishes, so revoking a key or narrowing its repositories stops a transaction that has not committed.

| Request | Meaning |
| --- | --- |
| `POST /transactions` | Open an empty transaction; any request body is ignored. The response contains `id`, `status`, `expiresAt`, and `uploadUrl`, the transaction's root `/transactions/<id>`. |
| `GET /transactions/:id` | Show the state, the source information, and every accepted file: its path, size, SHA-256 hash, and the package version it belongs to. |
| `POST /transactions/:id/commit` | Validate every package version and publish them. Repeating a successful commit is safe. |
| `POST /transactions/:id/cancel` | Discard an open upload. Repeating cancellation is safe. |
| `PATCH /transactions/:id/metadata` | Set the optional `githubCommit` / `githubRepo` the files were built from, while open. They are kept with the transaction and shown with every package version it publishes. |

A client opens a transaction like this; every example below starts from it:

```bash
export PACKRAT_URL=http://127.0.0.1:3030
read -r -s -p 'PackRat publishing key: ' PACKRAT_API_KEY
export PACKRAT_API_KEY
printf '\n'

curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" -X POST \
  "$PACKRAT_URL/transactions" > transaction.json
TRANSACTION_ID=$(jq -r .id transaction.json)
UPLOAD_URL=$(jq -r .uploadUrl transaction.json)
```

## Maven with its native tools

These Bash examples use `curl`, `jq`, Maven, and a configured Maven Deploy Plugin 3.x. Maven publishing requires an upload client key, which an administrator creates at `/upload-keys`; personal keys can download Maven packages.

Save this as `packrat-settings.xml`. The file refers to an environment variable and contains no actual key:

```xml
<settings>
  <servers>
    <server>
      <id>packrat</id>
      <username>token</username>
      <password>${env.PACKRAT_API_KEY}</password>
    </server>
  </servers>
</settings>
```

From your Java project, deploy into the repository's path under the transaction:

```bash
mvn -s packrat-settings.xml deploy \
  "-DaltDeploymentRepository=packrat::$UPLOAD_URL/maven/releases/"

# inspect what Maven uploaded
curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID"

# publish only after Maven succeeds
curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" -X POST \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID/commit"
```

The deployment URL is `/transactions/<id>/maven/<repository>/`. Maven adds its usual paths for JARs, POMs, checksums and metadata, so every request carries the transaction ID and the repository in its URL. A multi-module build deploys every module into the same transaction, and commit publishes them together. The POM needs no PackRat transaction property. The `packrat` repository ID selects the credentials from settings.xml. See the [Maven Deploy Plugin documentation](https://maven.apache.org/plugins/maven-deploy-plugin/deploy-mojo.html#altDeploymentRepository).

Snapshots are not supported: an upload whose version ends in `-SNAPSHOT` is refused with 400 `snapshots_not_supported`. Metadata PUTs are acknowledged; PackRat generates download metadata from published state.

Published downloads are served from the named repositories, by default `/maven/releases/...`. Releases cannot overwrite a published version.

## Python with Twine

Publishing requires an upload key. Build the packages, open a transaction, send the files with Twine, then commit:

```bash
python -m build

TWINE_USERNAME=__token__ TWINE_PASSWORD="$PACKRAT_API_KEY" \
  python -m twine upload --repository-url "$UPLOAD_URL/pypi/main/" dist/*

curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" -X POST \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID/commit"
```

The upload URL is `/transactions/<id>/pypi/main/`. Wheels and source archives for several projects and versions can share one transaction; each project version is checked as a whole at commit, and every file of the transaction enters the catalog, and the pip index, in the one database transaction that commits it. Additional wheels can be added to a release later through another transaction. A file name already published with other bytes is refused with 409 `file_already_exists`, and the transaction stays open. Python files are read from the catalog and the blob store; see [the Python guide](../pypi/README.md) for the metadata kept for each file and withdrawals. Installation continues to use `/pypi/main/simple/`.

## NuGet with dotnet

`dotnet nuget push` discovers the transactional publish endpoint from `/transactions/<id>/nuget/main/v3/index.json` and stages the `.nupkg` archive into the open transaction (bare pushes to `/nuget/main/api/v2/package` return `405 transaction_required`):

```bash
dotnet nuget push bin/Release/Demo.1.0.0.nupkg \
  --source "$UPLOAD_URL/nuget/main/v3/index.json" \
  --api-key "$PACKRAT_API_KEY"

curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" -X POST \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID/commit"
```

The staged push endpoint is `PUT /transactions/<id>/nuget/main/api/v2/package`. A successful stage returns 201 and the package becomes discoverable and downloadable once the transaction commits. Pushing an existing id/version returns 409 `version_exists`; an unreadable package returns 400 `invalid_package`; a missing or wrong key returns 401, and a key not allowed to publish to `/nuget/main` returns 403 `upload_forbidden`. Unlisting and deletion are not supported.

## npm

Bare `npm publish` against `/npm/main/` is rejected with `405 transaction_required`. Open a transaction and use its npm URL (`<uploadUrl>/npm/main/`) as the registry; each publish is staged, and one commit publishes them all:

```bash
TRANSACTION=$(curl --fail-with-body -sS -H "Authorization: Bearer $PACKRAT_NPM_TOKEN" -X POST "$PACKRAT_URL/transactions")
TRANSACTION_ID=$(jq -r .id <<<"$TRANSACTION")
REGISTRY="$(jq -r .uploadUrl <<<"$TRANSACTION")/npm/main/"
npm config set "${REGISTRY#http*:}:_authToken" "$PACKRAT_NPM_TOKEN" --location project
npm publish --workspaces --registry "$REGISTRY"
curl --fail-with-body -sS -H "Authorization: Bearer $PACKRAT_NPM_TOKEN" -X POST \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID/commit"
```

npm sends a token only to the registry URL it is configured for, so the transaction's URL needs its own `_authToken` line. Each tarball is written to `/npm/main/<name>/-/<name>-<version>.tgz`; its `package.json` must name that package and version. A published version is sealed (409 `version_exists`). A refused publish into a transaction leaves the transaction open. See [the npm guide](../npm/README.md).

## Generic files

A generic package version is written to `/artifacts/main/<package>/<version>/`: its build declaration as `buildinfo.json`, and every file the declaration names. Each multipart request sends files in the `artifacts` field:

```bash
# repeat -F for each declared file
curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" \
  -F 'artifacts=@buildinfo.json' -F 'artifacts=@payload.zip' \
  "$UPLOAD_URL/artifacts/main/demo/1.0.0"
curl --fail-with-body -sS --user "token:$PACKRAT_API_KEY" -X POST \
  "$PACKRAT_URL/transactions/$TRANSACTION_ID/commit"
```

A malformed `buildinfo.json` is refused when it is written, with 400 `invalid_buildinfo`. Once the declaration is staged, each later file is checked against it as it arrives; files sent before the declaration are checked at commit. Commit requires the declaration, every file it names, and nothing else, for a version not yet published: a published version is sealed, and committing it again is refused with 409 `version_exists` while the transaction stays open. Generic packages are the first module to read only from the core store: a commit records their files in the catalog and copies them nowhere, and downloads read the catalog and stream the blobs. A generic package is only a generic package; no NuGet package is made from it.

## State and recovery

- `open`: accept files and source updates. Incomplete or invalid uploads stay open for correction, and so does a commit the catalog refuses.
- `committed`: publication completed. Further commits return the saved result.
- `cancelled` / `expired`: the transaction cannot be reused; its staged blobs are left for the sweep. The upload deadline is 24 hours, with `now >= expiresAt` treated as expired. A request refused because the deadline has passed (410 `transaction_expired`) stores nothing; the status report (`GET /transactions/<id>`) and the periodic cleanup store the expiry.

Transactions live in the database: one `transactions` row each, and one `transaction_files` row per staged file, its manifest, which is kept after commit as the record of what the transaction published. Each upload writes the file's bytes to the content-addressed blob store under `<dataRoot>/blobs/`, named by their SHA-256 and flushed to disk before the upload is acknowledged, then stages the file's row and forgets any staged files it makes stale such as old checksums. Each request is one database transaction, opened by its handler, which every service it calls works in; no database transaction spans requests. No module copies files anywhere: published files are the catalog's rows over the same blobs.

Blobs nothing refers to, such as those of cancelled or expired transactions, are removed by the periodic cleanup once they are older than 48 hours, longer than a transaction may stay open. A blob stays while a catalog file or an open transaction refers to it.

Commit locks the transaction's row and the sequence counters of the repositories it writes to, so that a second commit to the same repository waits for the first and then sees what it published, and validates every group. Then, in the same database transaction, it records every file in the catalog, with the next sequence number of each repository the transaction wrote to, and saves `committed`; a file already published at the same path with different bytes fails the commit with `file_already_exists`, and a sealed version published by another transaction with `version_exists`. Staged blobs remain until success is saved. A refused or interrupted commit leaves the transaction open with nothing published, so commit can simply be retried. Periodic cleanup expires abandoned open records and sweeps unreferenced blobs.

Every package version of a transaction becomes visible with the catalog write, so a transaction is published all at once or not at all. The locks are rows of the database (on SQLite its one writer does the same), so several server processes may write to one Postgres database, as long as they share the blob storage. A commit that still races another one past those locks, such as the first two pushes to a new repository at the same instant, is refused by the catalog's unique keys with 409 `publication_conflict`.

## Package versions

Each staged file belongs to a package version, `{name, version}`, chosen by the module that accepted it. A name with several parts joins them with `/`: a Maven package is `<groupId>/<artifactId>`, such as `com.example/demo`. Maven supports the JAR/POM package shape and supported release attachments, plus the `<packaging>` values `jar`, `pom`, `zip`, `war`, `ear`, `maven-plugin`, and `bundle`; each non-`pom` packaging requires its own main artifact file (`maven-plugin` and `bundle` publish a JAR). A POM that declares `<packaging>pom</packaging>`, such as a parent POM, is published without a main artifact and recorded with `pom` packaging. Any other packaging value is rejected.

Existing Maven `/api/maven/transactions` control URLs remain aliases to the same service. Uploads go only through the transaction URL, which carries the transaction ID. Native Maven and Twine can use it without PackRat CLI.

Finish or cancel in-flight uploads before upgrading; transaction records are not converted between versions. Already published packages need no migration. Disabling a module stops writes to its repositories without affecting the others.

## Code ownership and tests

`src/core/transactions/` owns the lifecycle and its records, `src/core/storage/blobs/` the blob store, `src/core/catalog/` the catalog, and `src/http/transactions/` the root HTTP routes. `ArtifactTransactionPublisher`, `MavenTransactionPublisher`, `PypiTransactionPublisher`, and `NugetTransactionPublisher` check the files written to their module's repositories, and validate each package version; none of them copies files anywhere, since the catalog write publishes them. `PackRatServer` connects them. Native upload controllers parse their protocols and call the shared service with the repository's mount.

Tests live under `tests/server/core/transactions/` and `tests/server/http/transactions/`, with the real Maven deploy in `tests/server/http/modules/maven/api/native-maven.test.ts`, with fixtures under `tests/support/transactions/` and `tests/support/maven/`. Optional native Maven testing uses `PACKRAT_TEST_MAVEN`, `PACKRAT_TEST_JAVA_HOME`, and `PACKRAT_TEST_MAVEN_CACHE` (a pre-populated cache copied to temporary storage). Real Python testing uses `PACKRAT_PYPI_TEST_PYTHON` with build, Twine, setuptools, and wheel installed.
