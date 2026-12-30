# OCI registry

PackRat's `oci` module is a private registry for container images, Helm charts and other OCI artifacts. It serves the
standard OCI Distribution Specification API under `/v2`, so registry references have the usual form:

```text
<packrat-host>/<repository>:<tag>
<packrat-host>/<repository>@sha256:<digest>
```

For example, `localhost:3000/team/application:latest` names the `latest` tag in the slash-separated `team/application`
repository.

## Storage

The `oci` module is enabled by default. OCI data stays under `oci/` in PackRat's data root, with equal blob digests sharing their bytes on disk.

## Browser catalog

Signed-in users open `/oci-ui` from the OCI sidebar group. The catalog searches slash-separated repository names and
shows their tags, manifests, descriptions and download totals. A repository page selects any tag or manifest digest,
shows its media type, size, annotations and history, and supplies Docker commands for pulling by tag or digest. Repositories
whose manifests have no tags appear too and can be pulled by digest.

## Credentials

Every registry request requires a PackRat credential. A personal API key from `/profile` can pull. Publishing requires
an upload key from `/upload-keys`, scoped to `/oci/main`, a path beneath it such as `/oci/main/team`, or every
repository. Upload keys can also pull.

Docker uses the key as the password; the username is not significant. All OCI pushes stage inside an open PackRat
transaction under the reserved `transactions/<transaction-id>/` prefix (`transactions` cannot be used as the first
segment of a real OCI repository name), and become visible on `<repository>` when the transaction commits:

```sh
docker login localhost:3000 --username token --password '<upload-key>'
TXN_ID=$(packrat --server http://localhost:3000 transaction start --github-env)
docker tag local/application:latest "localhost:3000/transactions/$TXN_ID/team/application:latest"
docker push "localhost:3000/transactions/$TXN_ID/team/application:latest"
packrat --server http://localhost:3000 transaction commit "$TXN_ID"
docker pull localhost:3000/team/application@sha256:<manifest-digest>
```

The same API accepts OCI-compatible ORAS and Helm clients. Tags are mutable. Manifests addressed by digest are
immutable, and a manifest is accepted only after its referenced config, layers and child manifests exist with the
declared sizes. A referrer's subject may name content that is not present locally.

## Supported routes

- `GET /v2/` checks API access and credentials.
- `POST /v2/transactions/<txnId>/<name>/blobs/uploads/` starts a resumable upload inside an open transaction; a `digest` query accepts a monolithic upload, and `?mount=<digest>&from=<repo>` mounts an already-committed blob.
- `GET`, `PATCH`, `PUT` and `DELETE /v2/transactions/<txnId>/<name>/blobs/uploads/<id>` report, append to, complete and cancel a staged upload.
- `PUT`, `HEAD` and `GET /v2/transactions/<txnId>/<name>/manifests/<reference>` and `HEAD`/`GET /v2/transactions/<txnId>/<name>/blobs/<digest>` stage and read back manifests and blobs within the open transaction (falling back to already-committed blobs in `<name>`).
- `HEAD` and `GET /v2/<name>/blobs/<digest>` and `HEAD` and `GET /v2/<name>/manifests/<reference>` read committed blobs and manifests by tag or digest (bare writes to `/v2/<name>/...` return `405 UNSUPPORTED`).
- `GET /v2/<name>/referrers/<digest>` lists referring manifests, with optional `artifactType` filtering.
- `GET /v2/<name>/tags/list?n=<count>&last=<tag>` lists tags in lexical order with pagination.
- `DELETE /api/oci/repositories/<name>` (and `POST /oci-ui/repository/<encoded-name>/delete` for signed-in browser
  administrators) soft-deletes an entire OCI repository when it has zero recorded pulls, marking its tag, manifest, and
  blob pointer rows as deleted while leaving the underlying content-addressed blob files in `oci/blobs/` intact for any
  other repositories sharing those digests. Authorized for browser administrators (with matching `Origin` / CSRF) or API
  keys with publish permission on `/oci/main/<name>`.

Upload sessions expire after 24 hours. Chunks are limited to 64 MiB and manifest documents to 4 MiB. SHA-256 digests
are supported. OCI artifact `subject` references are validated and retained.

Per-manifest and per-blob `/v2` deletion (`DELETE /v2/<name>/manifests/<ref>` and `DELETE /v2/<name>/blobs/<digest>`),
CAS garbage collection, the distribution API `_catalog` endpoint, and upstream proxy caching are not enabled. OCI
uploads stage inside PackRat's shared transaction lifecycle (`/v2/transactions/<txnId>/<name>/...`) and promote
atomically on `POST /transactions/<txnId>/commit`.
