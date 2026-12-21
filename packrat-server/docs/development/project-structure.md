<!-- this guide explains where files belong so application features, shared infrastructure, browser assets, and tests stay organized. -->

# Project structure

For a simple explanation of each individual file, see the [file guide](file-guide.md).

Code is grouped by layer first and by feature within each layer, so the tree is narrow at the top and deep below it:

- `src/core/` is the base: upload transactions, storage, identity, audit and download statistics. It knows no package format.
- `src/modules/` holds the package formats (`maven`, `nuget`, `npm`, `pypi`, `artifacts`, `oci`), each built on the core.
- `src/server/` assembles the core and the enabled modules into one `PackRatServer`.
- `src/http/` is the HTTP face beside them: the API, browser pages, sign-in, and each module's adapter under `src/http/modules/<format>/`, mirroring `src/modules/<format>/`.
- `src/main.ts` is the program.

Each layer imports only the layers listed above it, and only `src/http/` uses Express; `.dependency-cruiser.cjs` enforces both.

The repository is a pnpm workspace with three packages published under `@quantgebra/*`: `packrat-server/` (`@quantgebra/packrat-server`, the Express server described below), `packrat-cli/` (`@quantgebra/packrat-cli`, the `packrat` command-line client), and `packrat-skills/` (`@quantgebra/packrat-skills`, the shipped LLM agent skills and `packrat-skills` installer CLI). The workspace root holds only shared configuration, CI scripts, and documentation; each package keeps its own sources, tests, and toolchain configuration.

Use `@/` imports for project modules instead of relative imports. For example,
`import {Main} from "@/main"` points to `packrat-server/src/main.ts`. Classes, interfaces and types are imported by name; functions and constants through their module (`import * as registry from "@/server/module-registry"`), as AGENTS.md rule 7 describes.
`@/tests/` points to test helpers and `@/public/` points to browser files.
Keep browser imports' `.js` extensions. Application code must not import tests.

TypeScript and Vitest resolve these aliases through their configuration files.
Development commands load `tsconfig-paths/register`. The build runs `tsc-alias`
after TypeScript to turn aliases into paths that Node can load without extra setup.
Browser pages use an import map to resolve `@/public/` to the public web root.
When adding a browser page that imports these modules, include the same import map.

```text
packrat-server/               @quantgebra/packrat-server package: the Express server and browser UI
  src/
    main.ts                   the program: opens the database, builds PackRatServer and HttpServer, listens, and
                              shuts both down in order
    database.ts               the database: SQLite or Postgres, with the entity schemas of every record registered
    core/                     knows no package format
      packrat-module.ts       the contract every package module implements
      namespace/              Mount: a repository's path, /<module>/<repository>; the repositories table; checks of single path segments
      transactions/           one upload lifecycle for every format, the publisher contract, and the store of
                              transaction records and their staged files
      catalog/                what each committed transaction published: packages, versions, files, sequences
      storage/
        blobs/                content-addressed blob store for staged and published bytes
      validation/             shared Zod checks and error translation
      auth/                   actors, authorization, upload keys, profiles and authentication; users, local/OIDC
                              logins, personal API keys, roles and HTTP gates come from the shared auth packages
        persistence/          the upload key records, which find and store their own rows
      audit/                  audit event recording, its pending-write lifecycle, and the audit log pages read
        persistence/          the audit event record, which finds and stores its own rows
      stats/                  per-file package download counters
    modules/                  the package formats, each built on the core
      artifacts/              generic package validation, transaction publisher and catalog
        persistence/          published artifacts and package metadata
      maven/                  coordinates, releases, safe deletion, the repository registry and the transaction publisher
        persistence/          releases read from the catalog
        protocol/             POM parsing, Maven metadata XML, and repository path parsing
      npm/                    package names, versions, tarballs, package details and the transaction publisher; see docs/npm/README.md
        persistence/          published versions, and the manifest kept for each tarball
        protocol/             the package document npm installs from and the document npm publish sends
      nuget/                  NuGet manifests, package archives, version ordering and catalog
        protocol/             NuGet protocol wire documents and response builders
      pypi/                   private Python packages; see docs/pypi/README.md
        model/                Python names, versions, metadata, files, release groups, and Twine upload forms
        persistence/          isolated package storage
      oci/                    OCI digests, manifest validation, and the native distribution upload lifecycle
        persistence/          repository blobs, manifests, tags, resumable uploads, and their domain operations
    server/                   PackRatServer, server configuration, and the module registry
    http/                     HttpServer, the HTTP module contract and its registry
      pages/                  PageRenderer, the page shell's shared types, and the repository index page
      auth/                   login endpoints, shared session cookie and gates, OIDC redirects and provider/role settings,
                              upload keys page
      audit/                  request audit context and monitoring endpoints
      profile/                profile endpoints
      transactions/           root start, status, commit, cancel, and generic upload routes
      modules/                each module's routes and pages, mirroring src/modules/
        artifacts/            published artifact endpoints and browser pages
        maven/
          api/                Maven client and publication endpoints
          ui/                 server-rendered package pages and JSON listings
        npm/                  the npm registry, its place in each transaction's upload URL, and the browser pages
        nuget/                NuGet protocol endpoint controllers and pages
        pypi/                 Twine/pip endpoints and server-rendered browser pages
        oci/                  OCI distribution endpoints under /v2 and browser catalog pages under /oci-ui
      types/                  Express request type augmentations

  ui/
    public/
      pypi/                   Python-only styles and small browser helpers
      style.css, assets/      shared styles and images
      js/
        api/                  shared HTTP transport and PackRat API client
        auth/                 authentication display
        profile/              profile page
        monitoring/           audit monitoring page
    views/                    Mustache templates for every server-rendered page, including the shell

  tests/
    server/                   server tests, mirroring the paths in src/
    browser/                  browser tests, mirroring the feature paths in ui/public/js/
    support/                  test server, database, login and temporary filesystem helpers

  docs/                       deployment, usage and development documentation; the server serves the Maven guides

packrat-cli/                  @quantgebra/packrat-cli package: the packrat command-line client
  src/                        command implementations, HTTP client, and configuration
  tests/                      node:test unit tests and server-backed integration tests

packrat-skills/               @quantgebra/packrat-skills package: shipped agent skills and local installer CLI
  skills/                     packrat-packages and packrat-server skill directories served by /.well-known/agent-skills/* and /api/skills.tar.gz
  src/                        SkillsCatalog and packrat-skills CLI
  tests/                      node:test unit tests
```

## Placement rules

- Put code in the lowest layer that can own it, then with its feature inside that layer. The upload key record belongs to `core/auth/persistence/`; the login routes that use shared authentication belong in `http/auth/`.
- Put reusable technical mechanisms in `core/storage/` or `core/validation/`. Format-specific queries, policies and workflows stay with their module. A query is a method of the record it returns or is about, never of a repository class.
- If independently deployed components need shared contracts, use a dependency-light shared module. The current package pages use server objects directly.
- Keep a domain class in its own kebab-case file. Its exclusive utilities and supporting types remain in that file.
- Use `http/` for request parsing, response formatting and router assembly. Use services and domain objects for the application operations they call.
- `main.ts` is the program: it assembles the server and starts it. `server/` builds the repository from the core and the enabled modules, and `http/` serves it.
- Package features are pluggable modules (`maven`, `nuget`, `npm`, `pypi`, `artifacts`, `oci`) enabled by default via `src/server/module-registry.ts`, which maps each name to the module's factory and validates any programmatic options with the module's own Zod schema. Each module builds its storage in its constructor and exposes its transaction publishers (`src/core/packrat-module.ts`). Its routes and sidebar entry live in an adapter under `src/http/modules/<name>/` (contract: `src/http/http-module.ts`), mapped by `src/http/http-module-registry.ts`, so a module itself never depends on Express.
- Import direction is checked by `.dependency-cruiser.cjs` (`pnpm run depcruise`, also part of `pnpm run check`): `core/` imports only `core/`; a module imports the core and itself, never another module (generic artifacts may use NuGet storage, the one named exception); `server/` never imports `http/`; Express stays in `http/`; and nothing imports `main.ts`.
- All server test code belongs under the server package's `tests/` directory. Never put test files, fixtures or test helpers in `src/`, `ui/` or production migration directories.
- A server test mirrors its subject's path: `src/core/auth/authentication-service.ts` is tested by `tests/server/core/auth/authentication-service.test.ts`. Tests covering several collaborators live with the feature or operation they exercise.
- Keep configuration files required by the toolchain at their package's root. Keep deployable browser assets in `ui/public/`, where Express serves them.

Domain value classes stay with their features: artifact manifests and files under `src/modules/artifacts/`, identity and credentials under `src/core/auth/`, Maven coordinates/traceability under `src/modules/maven/`, `MavenPom` under `src/modules/maven/protocol/`, and `MavenRelease` beside the module. Their JSON record types remain with the class that validates them.

## Build and test boundaries

The server package's `pnpm run build` clears `dist/`, compiles only the server sources, and checks browser JavaScript. The emitted entry point is `dist/main.js`; Maven repositories are named and served under `/maven/<name>`, saved as rows of the core `repositories` table, with `releases` seeded on first start. Clearing the output prevents JavaScript from previously moved or deleted files from remaining in a build.

`pnpm run check` checks server sources, browser JavaScript, and TypeScript tests using separate configurations. `tsconfig.tests.json` uses `noEmit`, so checking tests never packages them with the server.

`pnpm test` discovers `tests/**/*.test.ts` and `tests/**/*.test.js` through `vitest.config.ts`. Database-backed tests run sequentially on an in-memory SQLite database, or on Postgres when `TEST_DATABASE_URL` names one; see [the test guide](../../tests/README.md).

The server creates and updates its tables from the entity schemas when it starts; there is no SQL schema file.

See [the object model](object-model.md) for responsibilities, dependency ownership and lifecycle behavior within these folders.

Controllers live under `src/http/`, module controllers under `src/http/modules/<format>/`; `HttpServer` assembles their routers. Page markup lives in `ui/views/`, never in TypeScript strings. Domain classes, such as `NugetManifest` and `MavenPom`, live with the feature or model they describe. Browser views and dialogs live beside their page controllers, while all their tests remain under `tests/browser/`.

Python packages have a separate feature module and storage root. See the [Python guide](../pypi/README.md) for setup, ownership, testing, and removal instructions.

## Validation ownership

Zod schemas live beside the class that owns the document. Saved records use `z.infer` to derive their TypeScript fields from that schema. Do not create a general `types.ts`, `schemas.ts`, or `validators.ts` collection. The former Maven browser contracts were removed with the browser package model.

`Validation` in `src/core/validation/validation.ts` translates parsing failures to the existing feature error codes and holds the few shared scalar checks. It does not own feature schemas. Constructors and methods keep rules that depend on state, such as coordinate locking, checksum invalidation, ownership, or transaction expiry.

Browser response schemas stay in the API client for their feature. `ResponseValidation` translates schema failures into the existing browser error. Each HTML entry page maps `zod` to `/vendor/zod/index.js`; `HttpServer` serves that installed dependency locally. No CDN, generated vendor copy, or new bundle step is needed.
