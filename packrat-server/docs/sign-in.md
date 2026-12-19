<!-- how people sign in: local accounts, service accounts, OIDC, RBAC roles, invitations, the auth command and API keys. -->

# Signing in to PackRat

PackRat shares three packages with YardDog:

- `@quantgebra/barnowl-auth`: users, service accounts, local passwords, invitations, OIDC, login sessions and API keys.
- `@quantgebra/barnowl-rbac`: roles (custom and server-made), directly assigned user roles and mappings from OIDC provider groups.
- `@quantgebra/barnowl-http`: session cookies, request entity managers, browser/API gates and the OIDC login flow.

A user is identified by the issuer that vouches for them and that issuer's subject. Local accounts, service accounts and
OIDC identities are separate users even when they show the same email address.

## Server addresses

Invitation, OIDC and package URLs use the scheme and host of each request. When running behind a reverse proxy, set
`PACKRAT_TRUST_PROXY` (for example `1` for one proxy hop, or the proxy's subnet/CIDR; defaults to `false`) and have the
proxy pass the public `Host` or `X-Forwarded-Host` and `X-Forwarded-Proto` headers so those URLs agree with the address
registered at the OIDC provider. The authentication settings page shows the callback URL for the address used to open
it.

No session secret is needed: the cookie carries a random secret and the database stores only its SHA-256 hash.

## The first administrator

When PackRat starts with no accounts, it creates `admin`, assigns the `administrators` role and logs a one-use link where
that person chooses a password. Role initialization and account creation happen in the same startup transaction. The
printed link uses the listener's local address; when reaching PackRat at another address, use that address with the same
path.

If the link expires before it is used, start the server again or make another link with the `auth` command.

## Local accounts and the auth command

The command uses the same database as the server (`DATABASE_URL`, or `packrat.db` under `PACKRAT_DATA_ROOT`), including
while the server is running:

```sh
node dist/main.js auth create-invite alice --name "Alice"
node dist/main.js auth reset-link admin
node dist/main.js auth help
```

`create-invite` makes a local account and prints its password-choice link. New accounts start with no roles. An
administrator assigns roles on **Admin -> Users** (`/admin/users/<id>/roles`), or invites users directly from
`/admin/users/invite`. `reset-link` prints a one-use password reset link. Signed-in local users change their own
password at `/account` (or `/auth/password`).

## OIDC providers & RBAC roles

An administrator configures providers at `/admin/auth` (also mounted at `/auth/settings`). For each provider, enter its
issuer, client ID and secret, scopes and claim paths. The page shows the callback URL to register with the provider:

```text
https://<packrat-host>/auth/oidc/<provider-name>/callback
```

PackRat uses authorization-code flow with PKCE, state and nonce. Pending logins are stored in the database, consumed
once and expire after ten minutes, so another server process can finish a login. Provider discovery and token exchange
run outside database transactions.

Provider groups are mapped to PackRat roles on **Admin -> Roles** (`/admin/roles`). Administration comes from the
`administrators` role (or a custom role with an `admin` grant rule), which governs browser administration only and does
not grant package publishing. PackRat maintains separate server-made repository
publish roles (`publish:all`, `publish:maven:releases`, `publish:npm:main`, `publish:oci:main`, etc.) and supports
custom roles with sub-path `publish` rules on `/admin/roles/rules/new`. Directly assigned publish roles and latest-login
mapped provider-group publish roles apply to API keys unless the key has a read-only ceiling (the default for personal
keys on `/account/keys/new`). Browser sessions never publish packages directly.

Provider logout can end only PackRat's login, use the standard OIDC end-session endpoint, or use Auth0's logout URL.

## Browser logins and changes

- The browser receives only the opaque `packrat_session` cookie.
- The cookie is HttpOnly and SameSite=Lax, lasts eight hours, and carries Secure by default (set
  `PACKRAT_ALLOW_INSECURE_HTTP=true` only for local plain-HTTP development).
- The shared browser gate checks the session and roles on every protected page.
- Browser changes require the session's CSRF token and reject a foreign Origin. Package-client credentials use the
  package gate rather than a browser session.
- Logging out ends the database login. Disabling a user ends all of that user's logins.

## API keys & service accounts

Signed-in users mint and revoke multiple named `pr_...` API keys on **Integrate -> API keys** (`/account/keys` and
`/account/keys/new`), with an optional expiration in days and an optional **read-only ceiling**. Clicking any key on
`/account/keys` (or `/account/keys/<key-id>`) shows its live effective permissions, role and OIDC group trace, ceiling
behavior, and recent audited actions performed with that key; machine clients can inspect the same effective
permissions via `GET /api/whoami` (`packrat whoami`). Administrators can
create non-interactive service accounts (`service:<username>`) on `/admin/users/service-accounts/new`, assign them
repository publish roles, and issue API keys for them on `/account/keys/new`. Secrets are revealed once and only their
SHA-256 hashes are stored.

## Database

Startup registers `AUTH_SCHEMAS`, `RBAC_SCHEMAS`, and `GrantRuleRecordSchema`, including `app_user`,
`app_login_session`, `app_api_key`, `oidc_provider`, `oidc_pending_login`, `auth_role`, `app_user_role`,
`auth_role_mapping`, and `auth_grant_rule`.
