// resolves forward lockfile/flattened-POM dependencies and reverse dependents ("Used By") for published artifact
// versions and OCI manifests, enriching any dependency hosted on this PackRat server with its direct browser URL.

import type {EntityManager} from "@mikro-orm/sql";
import {CatalogPackageEntity} from "@/core/catalog/catalog-package-entity";
import {CatalogVersionEntity} from "@/core/catalog/catalog-version-entity";
import {ArtifactDependencyEntity} from "@/core/dependencies/artifact-dependency-entity";
import type {ArtifactFormat, DependencyEcosystem} from "@/core/dependencies/artifact-dependency-entity";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciTagEntity} from "@/modules/oci/persistence/oci-tag-entity";

// =====================================================================================================================
// one resolved build dependency row ready for Mustache templates and MCP JSON dossiers.
export type ResolvedDependencyView = {
    ecosystem: DependencyEcosystem;
    name: string;
    version: string;
    isDirect: boolean;
    relationLabel: string;
    scope: string | null;
    integrity: string | null;
    shortIntegrity: string | null;
    isInternal: boolean;
    internalUrl: string | null;
};

// =====================================================================================================================
// one reverse-dependent artifact in PackRat that resolved a dependency on the inspected package.
export type DependentArtifactView = {
    mountPath: string;
    format: string;
    packageName: string;
    version: string;
    displayVersion: string;
    dependencyVersion: string;
    isDirect: boolean;
    relationLabel: string;
    browseUrl: string;
};

// =====================================================================================================================
// combined forward resolved dependencies and reverse dependents for one version detail page.
export type DependencyDossierView = {
    resolvedDependencies: ResolvedDependencyView[];
    resolvedDependencyCount: number;
    directResolvedCount: number;
    transitiveResolvedCount: number;
    hasResolvedDependencies: boolean;
    usedBy: DependentArtifactView[];
    usedByCount: number;
    hasUsedBy: boolean;
};

// =====================================================================================================================
// target artifact coordinates passed to loadDependencyDossier.
export type DependencyDossierTarget = {
    mountPath: string;
    format: ArtifactFormat;
    packageName: string;
    version: string;
};

// =====================================================================================================================
// load forward resolved dependencies and reverse dependents ("Used By") for one published artifact version or OCI
// manifest digest inside the caller's database transaction.
export async function loadDependencyDossier(
    entityManager: EntityManager,
    target: DependencyDossierTarget,
): Promise<DependencyDossierView> {
    const forwardRows: ArtifactDependencyEntity[] = await ArtifactDependencyEntity.listForArtifact(
        entityManager,
        target.mountPath,
        target.format,
        target.packageName,
        target.version,
    );
    const internalLinks: Map<string, string> = await resolveInternalDependencyUrls(entityManager, forwardRows);
    let directResolvedCount: number = 0;
    let transitiveResolvedCount: number = 0;

    const resolvedDependencies: ResolvedDependencyView[] = forwardRows.map((row) => {
        if (row.isDirect) {
            directResolvedCount += 1;
        }
        else {
            transitiveResolvedCount += 1;
        }
        const lookupKey: string = `${row.dependencyEcosystem}\0${row.dependencyKey}\0${row.dependencyVersion}`;
        const internalUrl: string | null = internalLinks.get(lookupKey) ?? null;
        let shortIntegrity: string | null = null;
        if (row.integrity !== null) {
            shortIntegrity = row.integrity.length > 24 ? `${row.integrity.slice(0, 20)}…` : row.integrity;
        }
        const item: ResolvedDependencyView = {
            ecosystem: row.dependencyEcosystem,
            name: row.dependencyName,
            version: row.dependencyVersion,
            isDirect: row.isDirect,
            relationLabel: row.isDirect ? "direct" : "transitive",
            scope: row.scope,
            integrity: row.integrity,
            shortIntegrity,
            isInternal: internalUrl !== null,
            internalUrl,
        };
        return item;
    });

    const reverseEcosystem: DependencyEcosystem = target.format === "artifacts" ? "generic" : target.format;
    const usedBy: DependentArtifactView[] = await loadDependentsReport(
        entityManager,
        reverseEcosystem,
        target.packageName,
        target.version,
    );

    const result: DependencyDossierView = {
        resolvedDependencies,
        resolvedDependencyCount: resolvedDependencies.length,
        directResolvedCount,
        transitiveResolvedCount,
        hasResolvedDependencies: resolvedDependencies.length > 0,
        usedBy,
        usedByCount: usedBy.length,
        hasUsedBy: usedBy.length > 0,
    };
    return result;
}

// =====================================================================================================================
// return an empty DependencyDossierView when no resolved dependency information exists.
export function emptyDependencyDossier(): DependencyDossierView {
    const result: DependencyDossierView = {
        resolvedDependencies: [],
        resolvedDependencyCount: 0,
        directResolvedCount: 0,
        transitiveResolvedCount: 0,
        hasResolvedDependencies: false,
        usedBy: [],
        usedByCount: 0,
        hasUsedBy: false,
    };
    return result;
}

// =====================================================================================================================
// load reverse dependents in PackRat that resolved a dependency on (ecosystem, packageName[, version]).
export async function loadDependentsReport(
    entityManager: EntityManager,
    ecosystem: DependencyEcosystem,
    packageName: string,
    version?: string,
    limit: number = 200,
): Promise<DependentArtifactView[]> {
    const rows: ArtifactDependencyEntity[] = await ArtifactDependencyEntity.listDependents(
        entityManager,
        ecosystem,
        packageName,
        version,
        limit,
    );
    const ociRepoNames: string[] = [
        ...new Set(rows.filter((row) => row.mountPath === "/oci/main").map((row) => row.packageName)),
    ];
    const ociTagsByRepoAndDigest: Map<string, string[]> = new Map();
    for (const repoName of ociRepoNames) {
        const activeTags: OciTagEntity[] = await OciTagEntity.listActiveByRepository(entityManager, repoName);
        for (const tag of activeTags) {
            const key: string = `${repoName}\0${tag.manifestDigest}`;
            const existing: string[] | undefined = ociTagsByRepoAndDigest.get(key);
            if (existing === undefined) {
                ociTagsByRepoAndDigest.set(key, [tag.name]);
            }
            else {
                existing.push(tag.name);
            }
        }
    }

    const result: DependentArtifactView[] = rows.map((row) => {
        const segments: string[] = row.mountPath.split("/");
        const format: string = segments[1] ?? "unknown";
        const repositoryName: string = segments[2] ?? "main";
        let displayVersion: string = row.version;
        let browseUrl: string = "/";

        if (format === "oci") {
            const tags: string[] = ociTagsByRepoAndDigest.get(`${row.packageName}\0${row.version}`) ?? [];
            const preferredTag: string | undefined = choosePreferredOciTag(tags);
            if (preferredTag !== undefined) {
                displayVersion = preferredTag;
                browseUrl = `/oci-ui/repository/${encodeURIComponent(row.packageName)}/version/${encodeURIComponent(preferredTag)}`;
            }
            else {
                displayVersion = row.version.startsWith("sha256:") ? `${row.version.slice(0, 19)}…` : row.version;
                browseUrl = `/oci-ui/repository/${encodeURIComponent(row.packageName)}/version/${encodeURIComponent(row.version)}`;
            }
        }
        else {
            browseUrl = buildCatalogVersionUrl(format, repositoryName, row.packageName, row.version);
        }

        const item: DependentArtifactView = {
            mountPath: row.mountPath,
            format,
            packageName: row.packageName,
            version: row.version,
            displayVersion,
            dependencyVersion: row.dependencyVersion,
            isDirect: row.isDirect,
            relationLabel: row.isDirect ? "direct" : "transitive",
            browseUrl,
        };
        return item;
    });
    return result;
}

// =====================================================================================================================
// batch-resolve browser URLs for forward dependencies that are published inside this PackRat instance.
async function resolveInternalDependencyUrls(
    entityManager: EntityManager,
    rows: ArtifactDependencyEntity[],
): Promise<Map<string, string>> {
    const result: Map<string, string> = new Map();
    if (rows.length > 0) {
        const byEcosystem: Map<DependencyEcosystem, ArtifactDependencyEntity[]> = new Map();
        for (const row of rows) {
            const list: ArtifactDependencyEntity[] | undefined = byEcosystem.get(row.dependencyEcosystem);
            if (list === undefined) {
                byEcosystem.set(row.dependencyEcosystem, [row]);
            }
            else {
                list.push(row);
            }
        }

        for (const [ecosystem, items] of byEcosystem.entries()) {
            if (ecosystem === "oci") {
                await populateInternalOciLinks(entityManager, items, result);
            }
            else if (ecosystem !== "system") {
                await populateInternalCatalogLinks(entityManager, ecosystem, items, result);
            }
        }
    }
    return result;
}

// =====================================================================================================================
// match OCI dependency items against active manifests or tags stored in PackRat's /oci/main registry.
async function populateInternalOciLinks(
    entityManager: EntityManager,
    items: ArtifactDependencyEntity[],
    target: Map<string, string>,
): Promise<void> {
    for (const item of items) {
        const lookupKey: string = `${item.dependencyEcosystem}\0${item.dependencyKey}\0${item.dependencyVersion}`;
        if (!target.has(lookupKey)) {
            const byDigest: OciManifestEntity | null = item.dependencyVersion.startsWith("sha256:")
                ? await OciManifestEntity.findByRepositoryAndDigest(
                    entityManager,
                    item.dependencyName,
                    item.dependencyVersion,
                )
                : null;
            const byTag: OciTagEntity | null = byDigest === null
                ? await OciTagEntity.findByRepositoryAndName(
                    entityManager,
                    item.dependencyName,
                    item.dependencyVersion,
                )
                : null;
            if (byDigest !== null || byTag !== null) {
                target.set(
                    lookupKey,
                    `/oci-ui/repository/${encodeURIComponent(item.dependencyName)}/version/${encodeURIComponent(item.dependencyVersion)}`,
                );
            }
        }
    }
}

// =====================================================================================================================
// batch-match catalog dependency items (npm, pypi, nuget, maven, generic) against CatalogPackageEntity & versions.
async function populateInternalCatalogLinks(
    entityManager: EntityManager,
    ecosystem: Exclude<DependencyEcosystem, "oci" | "system">,
    items: ArtifactDependencyEntity[],
    target: Map<string, string>,
): Promise<void> {
    const moduleName: string = ecosystem === "generic" ? "artifacts" : ecosystem;
    const repositories: RepositoryEntity[] = await RepositoryEntity.listByModule(entityManager, moduleName);
    if (repositories.length > 0) {
        const catalogNames: string[] = [
            ...new Set(items.map((item) => toCatalogLookupName(ecosystem, item.dependencyName, item.dependencyKey))),
        ];
        for (const repository of repositories) {
            const foundPackages: CatalogPackageEntity[] = await CatalogPackageEntity.listByNames(
                entityManager,
                repository.id,
                catalogNames,
            );
            if (foundPackages.length > 0) {
                const packageByName: Map<string, CatalogPackageEntity> = new Map(
                    foundPackages.map((pkg) => [pkg.name, pkg]),
                );
                const versions: CatalogVersionEntity[] = await CatalogVersionEntity.listByPackages(
                    entityManager,
                    foundPackages.map((pkg) => pkg.id),
                );
                const versionKeysByPackageId: Map<string, Set<string>> = new Map();
                for (const versionRow of versions) {
                    const set: Set<string> | undefined = versionKeysByPackageId.get(versionRow.packageId);
                    const normalizedVer: string = ArtifactDependencyEntity.normalizeVersionKey(versionRow.version);
                    if (set === undefined) {
                        versionKeysByPackageId.set(versionRow.packageId, new Set([normalizedVer]));
                    }
                    else {
                        set.add(normalizedVer);
                    }
                }

                for (const item of items) {
                    const lookupKey: string =
                        `${item.dependencyEcosystem}\0${item.dependencyKey}\0${item.dependencyVersion}`;
                    if (!target.has(lookupKey)) {
                        const catalogName: string = toCatalogLookupName(
                            ecosystem,
                            item.dependencyName,
                            item.dependencyKey,
                        );
                        const matchedPackage: CatalogPackageEntity | undefined = packageByName.get(catalogName);
                        if (matchedPackage !== undefined) {
                            const knownVersions: Set<string> | undefined = versionKeysByPackageId.get(
                                matchedPackage.id,
                            );
                            const wantedVerKey: string = ArtifactDependencyEntity.normalizeVersionKey(
                                item.dependencyVersion,
                            );
                            const hasExactVersion: boolean = knownVersions?.has(wantedVerKey) === true;
                            if (hasExactVersion) {
                                target.set(
                                    lookupKey,
                                    buildCatalogVersionUrl(
                                        moduleName,
                                        repository.name,
                                        item.dependencyName,
                                        item.dependencyVersion,
                                    ),
                                );
                            }
                            else {
                                target.set(
                                    lookupKey,
                                    buildCatalogOverviewUrl(moduleName, repository.name, item.dependencyName, item.dependencyKey),
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

// =====================================================================================================================
// translate a dependency coordinate into the exact package name string stored in catalog_packages.name.
function toCatalogLookupName(
    ecosystem: Exclude<DependencyEcosystem, "oci" | "system">,
    dependencyName: string,
    dependencyKey: string,
): string {
    let result: string;
    if (ecosystem === "maven") {
        result = dependencyName.replace(":", "/");
    }
    else if (ecosystem === "pypi" || ecosystem === "nuget") {
        result = dependencyKey;
    }
    else {
        result = dependencyName;
    }
    return result;
}

// =====================================================================================================================
// build the Level 3 version detail browser URL for a catalog package version.
function buildCatalogVersionUrl(
    moduleName: string,
    repositoryName: string,
    packageName: string,
    version: string,
): string {
    let result: string;
    if (moduleName === "npm") {
        result = `/npm-ui/package/${packageName}/version/${encodeURIComponent(version)}`;
    }
    else if (moduleName === "pypi") {
        const normalized: string = ArtifactDependencyEntity.normalizeCoordinateKey("pypi", packageName);
        result = `/pypi-ui/project/${normalized}/version/${encodeURIComponent(version)}`;
    }
    else if (moduleName === "nuget") {
        result = `/nuget-ui/package/${encodeURIComponent(packageName)}/version/${encodeURIComponent(version)}`;
    }
    else if (moduleName === "maven") {
        const normalized: string = packageName.replace("/", ":");
        const parts: string[] = normalized.split(":");
        const groupId: string = parts[0] ?? normalized;
        const artifactId: string = parts[1] ?? "";
        result = `/maven-ui/package/${encodeURIComponent(repositoryName)}/${encodeURIComponent(groupId)}`
            + `/${encodeURIComponent(artifactId)}/${encodeURIComponent(version)}`;
    }
    else {
        result = `/artifacts-ui/package/${encodeURIComponent(packageName)}/version/${encodeURIComponent(version)}`;
    }
    return result;
}

// =====================================================================================================================
// build the Level 2 package overview browser URL when a package exists in PackRat at a different version.
function buildCatalogOverviewUrl(
    moduleName: string,
    repositoryName: string,
    packageName: string,
    packageKey: string,
): string {
    let result: string;
    if (moduleName === "npm") {
        result = `/npm-ui/package/${packageName}`;
    }
    else if (moduleName === "pypi") {
        result = `/pypi-ui/project/${packageKey}`;
    }
    else if (moduleName === "nuget") {
        result = `/nuget-ui/package/${encodeURIComponent(packageName)}`;
    }
    else if (moduleName === "maven") {
        const normalized: string = packageName.replace("/", ":");
        const parts: string[] = normalized.split(":");
        const groupId: string = parts[0] ?? normalized;
        const artifactId: string = parts[1] ?? "";
        result = `/maven-ui/package/${encodeURIComponent(repositoryName)}/${encodeURIComponent(groupId)}`
            + `/${encodeURIComponent(artifactId)}`;
    }
    else {
        result = `/artifacts-ui/package/${encodeURIComponent(packageName)}`;
    }
    return result;
}

// =====================================================================================================================
// prefer a concrete release version tag over floating branch tags ("main", "latest") and raw commit tags ("sha-*").
function choosePreferredOciTag(tags: string[]): string | undefined {
    const concrete: string | undefined = tags.find(
        (tag) => tag !== "latest" && tag !== "main" && tag !== "master" && !/^sha-[0-9a-f]{7,64}$/i.test(tag),
    );
    const nonSha: string | undefined = tags.find((tag) => !/^sha-[0-9a-f]{7,64}$/i.test(tag));
    const result: string | undefined = concrete ?? nonSha ?? tags[0];
    return result;
}
