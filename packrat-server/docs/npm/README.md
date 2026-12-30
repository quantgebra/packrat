<!-- this explains how npm packages fit into PackRat: how to publish and install them, and what the registry does. -->

# npm packages in PackRat

PackRat serves a private npm registry at `/npm/main`. Ordinary `npm publish` and `npm install` work against it, with
an upload key as the registry token. Packages may be scoped (`@example/demo`) or unscoped (`demo`).

## Browse

Open **npm** in the sidebar, or visit `/npm-ui`, to see the published packages with their latest versions and
download counts, and search them by name, description or keyword. A package page (`/npm-ui/package/<name>`, such as
`/npm-ui/package/@example/demo`) shows the latest version, or the one `?version=` names, with its description,
versions and who published each, dependencies, tarball and integrity, the commit it was built from when the
publisher said, and the `.npmrc` lines and `npm install` command to copy. Links a `package.json` declares are shown
only when they are web addresses.

## Configure npm

Put the registry and a key in the project's or the user's `.npmrc`:

```ini
registry=https://packrat.example.com/npm/main/
//packrat.example.com/npm/main/:_authToken=${PACKRAT_NPM_TOKEN}
```

To use PackRat only for one scope and the public registry for everything else, name the scope instead:

```ini
@example:registry=https://packrat.example.com/npm/main/
//packrat.example.com/npm/main/:_authToken=${PACKRAT_NPM_TOKEN}
```

`npm whoami` prints the name of the key and `npm ping` checks that the registry answers. Every path of the registry
needs a key: reading accepts a personal API key from the profile page or an upload key, and publishing needs an upload
key whose repositories include `/npm/main`, which an administrator creates on the **Upload keys** page.

## Publish

Open a [transaction](../development/transactions.md#npm) and point `npm publish` at its npm URL,
`<uploadUrl>/npm/main/` (bare `PUT /npm/main/<name>` pushes without a transaction are refused with `405
transaction_required`). Each `npm publish` into `<uploadUrl>/npm/main/` stages the tarball, and committing the
transaction publishes every staged package at once:

- What the registry says about a version comes from the `package.json` inside its tarball, never from the document npm
  sends beside it. The name and version must be ones npm accepts for new packages: lower-case, URL-safe names and
  canonical Semantic Versioning versions.
- The tarball must match the `integrity` and `shasum` npm computed for it.
- A published version is sealed. Publishing it again is refused (409 `version_exists`), as on the public registry.
- The latest version is computed: the highest release, or the highest prerelease when there is no release. Other
  dist-tags, such as `npm publish --tag next`, are accepted but not kept yet.
- `npm deprecate`, `npm unpublish` and `npm dist-tag` are not supported; they are refused with
  `unsupported_publish` or not found.

npm sends a token only to the registry URL it is configured for, so the transaction registry URL needs its own
`_authToken` line.

Refused publishes answer with the message npm prints in the body's `error` field and PackRat's error code in `code`.

## Install

`npm install` reads the package document at `/npm/main/<name>` (`/npm/main/@scope%2fname` for a scoped package), which
lists every published version with its tarball URL and hashes. The document is generated from the catalog on every
request. Tarballs are served at `/npm/main/<name>/-/<name>-<version>.tgz`, and each download is counted and recorded in
the audit log.

PackRat does not proxy the public registry: a project whose `registry` is PackRat installs only packages published to
PackRat. Use a scoped registry to combine the two.
