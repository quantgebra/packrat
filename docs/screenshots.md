# PackRat Screenshots

[&larr; Back to README](../README.md)

<a id="overview"></a>
## Multi-Format Registry Overview

Unified overview of all six active package registries (Maven, NuGet v3, npm, PyPI, Generic Artifacts, and OCI Distribution v2), showing client protocol endpoints, cross-ecosystem search, and paginated recently published releases with CI build provenance.

<p>
  <img src="./images/overview-dashboard.png" alt="PackRat — Multi-format artifact repository overview" width="100%">
</p>

<a id="oci-provenance"></a>
## OCI Container Registry & Consolidated Tag Provenance

OCI image repository overview grouping active tags (`latest`, SemVer build tags, branch aliases, and `sha-*` tags) by immutable manifest digest, with copyable pull commands, full-width metadata tabs, and clickable GitHub source repository, commit, and CI workflow run links.

<p>
  <img src="./images/oci-repository-provenance.png" alt="PackRat — OCI container repository with consolidated tags and build provenance" width="100%">
</p>

<a id="maven-workbench"></a>
## Transactional Maven Release Workbench

Maven single-release detail workbench displaying server-verified checksum sidecars (`SHA1`, `MD5`), copyable `pom.xml` and Gradle Kotlin dependency coordinates, per-file download counts, and clickable GitHub & CI build provenance.

<p>
  <img src="./images/maven-release-provenance.png" alt="PackRat — Maven release detail view with checksum sidecars and build provenance" width="100%">
</p>

<a id="access-control"></a>
## Unified RBAC Roles, Path Grants & OIDC Group Mappings

Role-based access control workbench combining custom roles and path-prefix `publish` rules, auto-maintained `publish:<module>:<repository>` roles, and OpenID Connect identity provider group mappings.

<p>
  <img src="./images/rbac-roles-permissions.png" alt="PackRat — Unified RBAC roles, permission rules, and OIDC group mappings" width="100%">
</p>

<a id="llm-tools"></a>
## Agent Skills Discovery & Streamable HTTP MCP Server

Built-in LLM integration workbench serving public Agent Skills Discovery v0.2.0 (`npx skills add`) and ready-to-paste client configurations for PackRat's read-only Streamable HTTP `/mcp` server.

<p>
  <img src="./images/llm-tools-mcp.png" alt="PackRat — Built-in Agent Skills Discovery and Streamable HTTP MCP workbench" width="100%">
</p>

---

[&larr; Back to README](../README.md)
