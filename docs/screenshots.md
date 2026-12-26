# PackRat Screenshots

[&larr; Back to README](../README.md)

## Multi-Format Repository Overview

Unified overview of all six active package registries (Maven, NuGet v3, npm, PyPI, Generic Artifacts, and OCI Distribution v2), showing client protocol endpoints, cross-ecosystem search, and recently published releases.

<p>
  <img src="./images/overview-dashboard.png" alt="PackRat — Multi-format artifact repository overview" width="100%">
</p>

## OCI Container Registry & Consolidated Tag Provenance

OCI image repository view grouping active tags (`latest`, SemVer build tags, branch aliases, and `sha-*` tags) by immutable manifest digest, with copyable tag and digest pull commands and clickable GitHub source repository, commit, and CI workflow run links.

<p>
  <img src="./images/oci-repository-provenance.png" alt="PackRat — OCI container repository with consolidated tags and build provenance" width="100%">
</p>

## Transactional Maven Release Workbench

Maven release detail page displaying server-verified checksum sidecars (`SHA1`, `MD5`), copyable `pom.xml` dependency coordinates, per-file download counts, and clickable GitHub & CI build provenance.

<p>
  <img src="./images/maven-release-provenance.png" alt="PackRat — Maven release detail view with checksum sidecars and build provenance" width="100%">
</p>

## Unified RBAC Roles, Path Rules & OIDC Group Mappings

Role-based access control workbench combining custom roles and path-prefix `publish` rules, server-maintained `publish:<module>:<repository>` roles, and OpenID Connect identity provider group mappings.

<p>
  <img src="./images/rbac-roles-permissions.png" alt="PackRat — Unified RBAC roles, permission rules, and OIDC group mappings" width="100%">
</p>

## Agent Skills Discovery & Streamable HTTP MCP Server

Built-in LLM integration guide serving public Agent Skills Discovery v0.2.0 (`npx skills add`) and ready-to-paste client configurations for PackRat's read-only Streamable HTTP `/mcp` server.

<p>
  <img src="./images/llm-tools-mcp.png" alt="PackRat — Built-in Agent Skills Discovery and Streamable HTTP MCP workbench" width="100%">
</p>

---

[&larr; Back to README](../README.md)
