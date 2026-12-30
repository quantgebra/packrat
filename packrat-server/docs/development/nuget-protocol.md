<!-- this document describes the NuGet REST API that PackRat serves, the client flows that use it, and the usage scenarios it supports. -->

# NuGet protocol

PackRat keeps NuGet packages in the core store: each archive is a file in the catalog under
`/nuget/main/<id>/<version>/<id>.<version>.nupkg`, its bytes in the blob store and its Nuspec in the `nuget_nuspecs`
table, and every document below is generated from them on request. A package is named by its lower-cased id and a
version by its normalized, lower-cased form (leading zeros, build metadata and a zero fourth part dropped, missing parts
up to the third filled with zero), as nuget.org names them in URLs; a version requested in any equivalent form is found.
PackRat speaks the NuGet V3 HTTP protocol, plus the `PackagePublish/2.0.0` push endpoint. Everything is served
under `/nuget/main`, the NuGet repository's path. Every endpoint needs a credential: reads accept any
PackRat key or signed-in session, and pushes need an upload key allowed to publish to `/nuget/main`.

The implementation lives in three controllers under `src/http/modules/nuget/` (discovery, content, push), with the
wire documents built by `src/modules/nuget/protocol/nuget-documents.ts`.

## Service index

```
GET /nuget/main/v3/index.json
```

The entry point every NuGet client reads first, so the source URL you give tools for reading and restoring is
`http://host/nuget/main/v3/index.json` (which is strictly read-only and omits `PackagePublish/2.0.0`). For staging
packages inside an open transaction `:id`, `GET /transactions/:id/nuget/main/v3/index.json` additionally advertises
`PackagePublish/2.0.0` pointing at `{base}/transactions/{id}/nuget/main/api/v2/package`:

| `@type` | `@id` | Purpose |
| --- | --- | --- |
| `PackagePublish/2.0.0` *(transactional index only)* | `{txnBase}/api/v2/package` | Stage packages into transaction `:id` |
| `PackageBaseAddress/3.0.0` | `{base}/v3-flatcontainer/` | Flat container: version lists and downloads |
| `SearchQueryService` (+ `/3.0.0-beta`, `/3.0.0-rc`) | `{base}/v3/query` | Search packages |
| `RegistrationsBaseUrl` (+ `/3.0.0-beta`, `/3.0.0-rc`) | `{base}/v3/registration/` | Package metadata documents |
| `SearchAutocompleteService` (+ `/3.0.0-beta`) | `{base}/v3/autocomplete` | Package ID autocomplete |

`{base}` is the absolute `/nuget/main` URL built from the incoming request's protocol and host, so the index is
correct behind any address the client used to reach the server.

## Read endpoints

### Search

```
GET /nuget/main/v3/query?q=<text>&skip=0&take=20
```

Returns `totalHits` plus a `data` array of package entries (id, latest version, description, authors, tags,
the full version list with per-version registration links). Matching and pagination are done by
`NugetCatalog`; downloads are reported as `0` and `verified` as `false`.

### Autocomplete

```
GET /nuget/main/v3/autocomplete?q=<text>&skip=0&take=20&id=<packageId>
```

Returns matching package IDs, or matching versions of `id` when it is supplied.

### Registration

```
GET /nuget/main/v3/registration/{id}/index.json
GET /nuget/main/v3/registration/{id}/{version}.json
```

The index returns one `catalog:CatalogPage` containing every version of the package (lower/upper bounds,
per-version `PackageDetails` entries with authors, description, tags, published timestamp, and the download
URL). Each entry's `dependencyGroups` mirrors the Nuspec `<dependencies>` element, grouped by
`targetFramework` when the Nuspec declares groups; packages without dependencies return an empty list.
The version URL returns the single `PackageDetails` leaf. Unknown packages answer `404`.

### Flat container

```
GET /nuget/main/v3-flatcontainer/{id}/index.json
GET /nuget/main/v3-flatcontainer/{id}/{version}/{id}.{version}.nupkg
GET /nuget/main/v3-flatcontainer/{id}/{version}/{id}.nuspec
```

The version list (`{versions: [...]}` in descending order), the package archive itself (served with HTTP
range support), and the original `.nuspec` XML extracted from the archive. Downloads are audit-recorded as
`NUGET_PACKAGE_DOWNLOADED` / `NUGET_NUSPEC_DOWNLOADED`. Unknown id/version and unreadable nuspecs answer
`404`; archive read failures answer `500`.

## Push endpoint

```
PUT /transactions/:id/nuget/main/api/v2/package
X-NuGet-ApiKey: <key>            (or HTTP Basic with the key as the password)
Content-Type: multipart/form-data (part named "package")  OR  application/octet-stream (raw .nupkg bytes)
```

Bare pushes to `PUT /nuget/main/api/v2/package` are rejected with `405 transaction_required`. Body limit is 100 MB.
The server parses the archive, reads the `.nuspec` from inside it, stages it into transaction `:id`, and rejects
already-published versions. Committing `:id` publishes every staged `.nupkg` atomically.

| Status | When | Body |
| --- | --- | --- |
| 201 | Published | `{message, id, version}` |
| 400 | Unreadable zip/nuspec, or unsafe id/version characters | `{message, error: "invalid_package"}` |
| 401 | Missing or wrong API key | `{error: "Unauthorized"}` |
| 403 | The key may not publish to `/nuget/main`, or to this package | `{error: "upload_forbidden"}` |
| 409 | Same id + version already published | `{message, error: "version_exists"}` |
| 413 | Over the 100 MB limit | `{message, error: "upload_limit_exceeded"}` |

Every outcome is audit-recorded as `NUGET_PACKAGE_PUBLISHED`. NuGet DELETE (unlist/delete) is not
implemented; packages are immutable once published, the same rule as Maven releases.

Each push goes through the shared transaction lifecycle in one request: the server opens a transaction for the
pushing key, writes the archive to `/nuget/main/<id>/<version>/<id>.<version>.nupkg` in it, and commits it, so a
push follows the same key and version rules as any other upload. A refused push cancels its transaction. Which
transaction published an archive, and so which key, is recorded with its catalog row.

## Usage scenarios

### Add the source and restore packages

```sh
dotnet nuget add source http://localhost:3000/nuget/main/v3 --name packrat
dotnet restore                                  # or: dotnet add package <Id>
```

Client flow: `GET index.json` → resolve the package via flat container or registration →
`GET …/{id}/{version}/{id}.{version}.nupkg`. Visual Studio's package manager uses the same source entry and
additionally exercises `/v3/query` and `/v3/autocomplete` while browsing.

### Push a package transactionally

```sh
TXN_ID=$(packrat transaction start --github-env)
dotnet nuget push bin/Release/My.Package.1.0.0.nupkg \
  --source "http://localhost:3000/transactions/$TXN_ID/nuget/main/v3/index.json" \
  --api-key <key>
packrat transaction commit "$TXN_ID"
```

Client flow: `GET index.json` (finds `PackagePublish/2.0.0`) → `PUT /api/v2/package` with the archive as
multipart. Pushing requires an upload key, generated by an administrator on the server's Upload keys page
(`/upload-keys`); personal profile keys are download-only and are rejected with `403 upload_forbidden`.

### Direct download in scripts and CI

```sh
curl -O http://localhost:3000/nuget/main/v3-flatcontainer/my.package/1.0.0/my.package.1.0.0.nupkg
```

The flat container URLs are stable, so CI jobs can fetch exact versions with a key and without a NuGet client.

### Publish through the artifact upload flow

Packages uploaded through PackRat's generic artifact transaction flow (web UI or `@quantgebra/packrat-cli`) are converted
into `.nupkg` archives and stored in the same NuGet store, appearing in search and download immediately.
This path predates native push and remains supported.
