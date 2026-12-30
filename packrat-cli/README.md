# PackRat CLI

All package formats use one lifecycle: **start → upload → status → commit or cancel**.
Starting creates a private upload area. Uploading adds files. Committing validates and publishes them. Cancelling discards an unpublished upload. Each command performs only its own step, including when something fails.

## Install and connect

Use Node.js 20 or newer and pnpm:

```bash
pnpm install
pnpm build
pnpm link --global
packrat --version
packrat config set-server http://127.0.0.1:3030 --profile local
packrat config use local
packrat health
```

The CLI connects to an already running PackRat server; it does not start the server. The default address is `http://localhost:3000`. `--server <url>` overrides it for one command. Use HTTPS for a hosted server.

Supply a key from your shell or CI secret store:

```bash
export PACKRAT_API_KEY='your-api-key'
```

For local CLI use, `packrat authenticate --profile local` asks for a key without displaying what you type. Add `--stdin` to read it from a pipe. Saving a key does not check its server permissions; run `packrat whoami` to verify the key and inspect its owner, ceiling, roles, and writable repository paths.

Configuration and credentials live together in `~/.packrat/config.yaml`; the directory has owner-only access (`0700`) and the file has owner-only read/write access (`0600`). Each named profile keeps one server address and its saved key:

```yaml
defaultProfile: local
profiles:
  local:
    serverUrl: http://127.0.0.1:3030
    apiKey: local-key
  production:
    serverUrl: https://packrat.example.com
    apiKey: production-key
```

`--profile <name>` selects a profile for one command, `PACKRAT_PROFILE` selects it for the process, and `packrat config use <name>` changes the default. `packrat config list` shows every profile, its address, and whether it has a key without printing secrets. `packrat config` describes the selected profile and credential source.

For each command, `PACKRAT_API_KEY` takes precedence over the selected profile's saved key. `packrat logout --profile <name>` removes only that profile's saved key; it preserves the address, does not revoke the server key, and does not clear environment variables. `PACKRAT_CONFIG_DIR` selects a separate configuration directory for tests or isolated jobs.

`--server <url>` overrides the profile address for one command. A saved key is used only when that address matches its profile; an explicit `PACKRAT_API_KEY` can authenticate a different address. This prevents credentials for one server being sent to another.

Maven and Twine are separate programs. They do not automatically read the CLI's saved key. The native examples below pass credentials through environment variables. PackRat currently requires its CI publishing key for Maven uploads; saving a personal key does not grant this permission.

## Command reference

Add `--json` for machine-readable output. Diagnostics go to stderr. `transaction start` prints only its ID by default. Use `<command> --help` for all options.

| Command | Purpose |
| --- | --- |
| `config` | Show the selected server profile and credential source. |
| `config set-server <url> --profile <name>` | Create or update a named server profile. |
| `config use <name>` | Select the default server profile. |
| `config list` | List profiles and whether they have keys, without revealing secrets. |
| `authenticate --profile <name>` | Save a profile's key using hidden input, or use `--stdin` for a pipe. |
| `logout --profile <name>` | Remove a profile's saved key while preserving its server address. |
| `health` | Check availability, without checking publishing permission. |
| `whoami` | Verify the active API key and show its owner, read-only ceiling, roles, and publish paths. |
| `transaction start [--github-env] [--github-repo <url>] [--github-commit <sha>] [--build-url <url>] [--build-label <label>] [--dependencies-file <file>]` | Open an empty transaction for any mix of Maven, npm, NuGet, Python, OCI, and generic files, optionally with initial build provenance and resolved dependencies. |
| `transaction status <id>` | Show state, provenance, dependency bundles, package versions, files, expiry, and upload URL. |
| `transaction status <id> --field uploadUrl` | Print one field for a shell script. |
| `transaction upload <id> <files...> --package <name> --version <version> --buildinfo <file>` | Stage one generic package version: its build declaration and files, or files from flat directories. |
| `transaction commit <id>` | Validate and publish the upload, sealing provenance and resolved dependencies. |
| `transaction cancel <id>` | Discard the upload; cannot undo publication. |
| `transaction update-metadata <id> [--github-env] [--github-repo <url>] [--github-commit <sha>] [--build-url <url>] [--build-label <label>] [--dependencies-file <file>]` | Record or update the GitHub repository, commit, CI build URL, and/or resolved dependency bundles for an open transaction. |
| `buildinfo generate <files...> --repo <url> --commit <sha>` | Hash generic files and create `buildinfo.json`. |
| `packages` | List generic packages. |
| `versions <package>` | List a generic package's versions. |
| `artifacts <package> <version>` | List a generic version's files. |
| `download <package> <version> --out <file>` | Download a generic version ZIP; add `--file <name>` for one file. |
| `maven settings-generate --out <file>` | Create reusable Maven settings. |
| `pypi upload <id> <files...>` | Run Twine for an existing transaction; requires Python with Twine installed. |
| `pypi withdraw <project> <version> --reason <text>` | Mark a published Python version as discouraged, without deleting its files. |

`status --field` also accepts `id`, `status`, `expiresAt`, `source`, `dependencies`, and `files`. `uploadUrl` is the transaction's root; native tools append the repository's path, such as `/maven/releases/`, `/npm/main/`, `/nuget/main/v3/index.json`, or `/pypi/main/` (while OCI tools push to `<oci-host>/transactions/<id>/<oci-repo>:<tag>`). Objects and lists print as JSON. Catalog and download commands cover generic packages; Maven, npm, NuGet, Python, and OCI keep their own protocols.

## Generic packages and ZIP files

Build-info declares the exact filenames, sizes, and SHA-256 hashes. Generate it once, then upload those same files:

```bash
packrat buildinfo generate ./dist/example.zip \
  --repo https://github.com/example/project --commit deadbeef --out buildinfo.json

TX_ID=$(packrat transaction start)
packrat transaction upload "$TX_ID" ./dist/example.zip \
  --package example --version 1.0.0 --buildinfo buildinfo.json
packrat transaction status "$TX_ID"
packrat transaction commit "$TX_ID"

packrat artifacts example 1.0.0
packrat download example 1.0.0 --out example-1.0.0.zip
```

`buildinfo generate` also accepts `--builder`, repeated `--tool name=version`, and `--media-type`. It accepts files or flat directories, not recursive trees. Keep its output outside a directory you plan to upload: `transaction upload` sends `buildinfo.json` itself, alongside the files it declares, so it must not also be listed as an artifact. The CLI checks the declaration before sending anything. Duplicate filenames are rejected.

A generic package is published as it is: PackRat does not also turn it into a NuGet package. Publish NuGet packages with `dotnet nuget push`. A published version is sealed, so committing the same package version again is refused with 409 `version_exists`. Downloads refuse to overwrite an existing output file and remove partial results after failure.

## Maven: native deploy, shared transaction

Create the settings file once:

```bash
packrat maven settings-generate --out packrat-settings.xml
```

The `packrat` server entry uses username `token` and password `${env.PACKRAT_API_KEY}`. It contains no literal key or transaction ID. Maven reads it locally; you do not upload this file.

For a release, the POM must have a release version such as `1.0.0`:

```bash
TX_ID=$(packrat transaction start)
UPLOAD_URL=$(packrat transaction status "$TX_ID" --field uploadUrl)
mvn -s packrat-settings.xml \
  "-DaltDeploymentRepository=packrat::$UPLOAD_URL/maven/releases/" deploy
packrat transaction status "$TX_ID"
packrat transaction commit "$TX_ID"
```

Run these as separate steps. In CI, stop on a failed deployment before reaching commit. Use Maven Deploy Plugin 3.x for the `id::url` syntax above. Maven sends its POM, JAR, checksums, and metadata. The transaction URL connects those requests to one upload.

The server does not accept snapshots: deploying a POM version ending in `-SNAPSHOT` fails with `snapshots_not_supported`. One transaction accepts every module of a multi-module reactor, and commit publishes them together.

Source information belongs on the transaction:

```bash
packrat transaction update-metadata "$TX_ID" \
  --github-repo https://github.com/example/project --github-commit deadbeef
```

`settings-generate` writes a fixed template with server ID `packrat`. Use `--out` to choose its path. It refuses to replace an existing file unless given `--overwrite`. The CLI does not edit or merge your other Maven settings.

Use Maven or Gradle to consume dependencies. The CLI does not duplicate dependency resolution or native deployment.

## Python: build, stage with Twine, then commit

```bash
python -m pip install build twine
python -m build
TX_ID=$(packrat transaction start)
```

Choose one upload method. This helper runs Twine with the CLI's selected key in its child environment:

```bash
packrat pypi upload "$TX_ID" dist/*
```

Use `--python /path/to/python` if Twine is in another environment. Alternatively, run Twine directly:

```bash
UPLOAD_URL=$(packrat transaction status "$TX_ID" --field uploadUrl)
TWINE_USERNAME=__token__ TWINE_PASSWORD="$PACKRAT_API_KEY" \
  python -m twine upload --non-interactive --repository-url "$UPLOAD_URL/pypi/main/" dist/*
```

Both methods stage files only. The files may describe several Python projects and versions; each is published as a whole at commit. Finish with:

```bash
packrat transaction status "$TX_ID"
packrat transaction commit "$TX_ID"
```

Use pip to install from `/pypi/main/simple/`. For an authenticated index, pip can prompt for a password when the URL supplies username `token`:

```bash
python -m pip install \
  --index-url http://token@127.0.0.1:3030/pypi/main/simple/ \
  'example-package==1.0.0'
```

Enter the API key as the password. For unattended installation, configure pip's supported credential mechanism; pip does not automatically read `PACKRAT_API_KEY` or the CLI's saved file. A withdrawn version remains available for exact version installs. Withdrawal warns package consumers; it is not deletion.

## Failures and migration

After a failure, inspect `transaction status <id>`. The CLI never automatically creates another transaction, retries publication, or cancels your work. A lost response can mean the server completed the operation: check the same ID. Repeating a completed commit is safe. An expired transaction requires a new upload.

The old compatibility commands and settings options have been removed. Update scripts before using this version:

| Removed interface | Replacement |
| --- | --- |
| `transaction-init <package> <version> --buildinfo <file> --files ...` | `transaction start`, then `transaction upload <id> <files...> --package <package> --version <version> --buildinfo <file>`. |
| `transaction-upload <id> <files...>` | `transaction upload <id> <files...>` |
| `transaction-commit <id>` | `transaction commit <id>` |
| `maven transaction-init` | `transaction start`, then deploy to `<uploadUrl>/maven/<repository>/` |
| `maven transaction-commit <id>` | `transaction commit <id>` |
| `maven transaction-cancel <id>` | `transaction cancel <id>` |
| `--all` | `--json` |
| `authenticate <key>` | `authenticate` for hidden input, or `authenticate --stdin` for a pipe. |
| `maven configure` | Generate a separate file and pass it to Maven with `-s`. |
| Settings flags `--transaction-id`, `--github-repo`, `--github-commit` | Use the returned deployment URL and `transaction update-metadata`. |
| Settings flags `--username`, `--password`, `--token`, `--server-id` | The fixed template uses ID `packrat`, username `token`, and `${env.PACKRAT_API_KEY}`. |

All transaction commands use `/transactions` and the shared response shape. Each file in the report names its package version as `package.name` and `package.version`; a Maven name is `groupId/artifactId`. Maven settings generation returns `serverId: "packrat"` in JSON. Existing saved CLI keys continue to work.

Exit codes: `0` success, `2` invalid input, `3` missing credentials or denied access, `4` connection/native-tool failure, `5` server/protocol failure, `1` unexpected local failure. An interrupted hidden credential prompt exits with `130`.

## Code structure

Behavior lives in classes. Wire data shapes remain TypeScript types validated with Zod; they do not own state or need constructors.

| Folder | Responsibility |
| --- | --- |
| `src/app/` | `CliApplication` connects dependencies, registers commands, and handles the exit code. |
| `src/client/` | `PackRatClient` owns HTTP, authentication, and reply validation. `protocol.ts` contains exchanged data shapes and schemas. |
| `src/configuration/` | `CliConfiguration` owns server preferences and saved credentials. |
| `src/transactions/` | `TransactionCommands` calls each shared lifecycle operation directly. |
| `src/provenance/` | `provenance-flags.ts` resolves `--github-env`, provenance flags, and `--dependencies-file` JSON payloads for transaction commands. |
| `src/artifacts/` | `ArtifactFiles` selects files; `BuildInfoBuilder` hashes and declares them; `ArtifactCommands` handles generic operations. |
| `src/maven/` | `MavenSettings` writes the fixed template; `MavenCommands` exposes generation. |
| `src/pypi/` | `PypiUploader` runs Twine; `PypiCommands` exposes upload and withdrawal. This feature can be removed independently. |
| `src/infrastructure/` | `CliOutput` formats results and `CliError` translates failures. |
| `tests/` | Command tests and isolated server tests, separate from application code. |

`CliApplication` creates one client when a remote command first needs it, after argument parsing. Commands receive access to that client rather than constructing their own. Local operations need no server configuration.

Command input is validated before sending it; the client validates replies at the HTTP boundary. The CLI owns no server transaction state or storage model. `@/` imports avoid directory-depth dependencies. The build resolves them into `dist/cli.js`; consumers need no alias loader. `pnpm dev --help` builds and runs this same executable; there is no separate TypeScript runtime.

```bash
pnpm check
pnpm test
pnpm test:server
```

Integration tests use the sibling `@quantgebra/packrat-server`, or `PACKRAT_SERVER_PROJECT`. They start a temporary localhost server with real routes, authentication, validation, and storage. Database audit writes are replaced for isolation. The generic test always runs. Native tests require:

- `PACKRAT_TEST_MAVEN`: path to `mvn`; set `JAVA_HOME` as needed.
- `PACKRAT_TEST_MAVEN_CACHE`: optional Maven cache copied into the temporary directory.
- `PACKRAT_TEST_PYTHON`: Python with build, setuptools, wheel, Twine, and pip installed.

Native tests are skipped when their executable variable is unset. Tests never use your saved key or publish into a running server.
