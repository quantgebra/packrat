// safety-checked Maven deletion: no recorded downloads and no known dependents in the same repository.
import type {EntityManager} from "@mikro-orm/sql";
import {CatalogFileEntity} from "@/core/catalog/catalog-file-entity";
import {CatalogPackageEntity} from "@/core/catalog/catalog-package-entity";
import {CatalogSequenceEntity} from "@/core/catalog/catalog-sequence-entity";
import {CatalogVersionEntity} from "@/core/catalog/catalog-version-entity";
import {ArtifactDependencyEntity} from "@/core/dependencies/artifact-dependency-entity";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import {DownloadCountEntity} from "@/core/stats/download-count-entity";
import {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import type {MavenArtifactCoordinate} from "@/modules/maven/maven-coordinates";
import type {MavenRelease} from "@/modules/maven/maven-release";
import {MavenReleaseRepository} from "@/modules/maven/persistence/maven-release-repository";

// =====================================================================================================================
// what an administrator deleted.
export type MavenDeletionReport = {
    deletedVersionCount: number;
};

// =====================================================================================================================
export class MavenDeletionService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // whether a POM declares a same-version, managed, ranged, or property-based dependency that may select this release.
    private static dependsOn(release: MavenRelease, artifact: MavenArtifactCoordinate, version: string): boolean {
        const result: boolean = release.dependencies.some((dependency) => {
            const isSameArtifact: boolean = dependency.groupId === artifact.groupId && dependency.artifactId === artifact.artifactId;
            const isVersionRelevant: boolean = dependency.version === undefined
                || dependency.version === version
                || !MavenCoordinates.isValidPart(dependency.version);
            return isSameArtifact && isVersionRelevant;
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // delete one release when it has no downloads or same-repository dependents.
    async deleteRelease(
        entityManager: EntityManager,
        releases: MavenReleaseRepository,
        coordinates: MavenCoordinates,
    ): Promise<MavenDeletionReport> {
        const result: MavenDeletionReport = await this.delete(entityManager, releases, coordinates, coordinates.version);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // delete a whole package when none of its releases has downloads or an external same-repository dependent.
    async deletePackage(
        entityManager: EntityManager,
        releases: MavenReleaseRepository,
        artifact: MavenArtifactCoordinate,
    ): Promise<MavenDeletionReport> {
        const result: MavenDeletionReport = await this.delete(entityManager, releases, artifact, null);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lock the repository, check the live release graph and counters, then remove the selected catalog records together.
    private async delete(
        entityManager: EntityManager,
        releases: MavenReleaseRepository,
        artifact: MavenArtifactCoordinate,
        version: string | null,
    ): Promise<MavenDeletionReport> {
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, releases.mount);
        if (repository === null) {
            throw new Error("maven_release_not_found");
        }
        await CatalogSequenceEntity.findForUpdate(entityManager, repository.id);
        const packageName: string = MavenReleaseRepository.packageName(artifact);
        const catalogPackage: CatalogPackageEntity | null = await CatalogPackageEntity.findByName(entityManager, repository.id, packageName);
        if (catalogPackage === null) {
            throw new Error("maven_release_not_found");
        }
        const packageVersions: CatalogVersionEntity[] = await CatalogVersionEntity.listByPackage(entityManager, catalogPackage.id);
        let selectedVersions: CatalogVersionEntity[] = packageVersions;
        if (version !== null) {
            selectedVersions = packageVersions.filter((packageVersion) => packageVersion.version === version);
        }
        if (selectedVersions.length === 0) {
            throw new Error("maven_release_not_found");
        }
        const allReleases: MavenRelease[] = await releases.allReleases(entityManager);
        this.requireNoDependents(allReleases, artifact, version);
        const downloadCounts: DownloadCountEntity[] = await DownloadCountEntity.listByPackage(
            entityManager,
            repository.id,
            `${artifact.groupId}:${artifact.artifactId}`,
        );
        let selectedCounts: DownloadCountEntity[] = downloadCounts;
        if (version !== null) {
            selectedCounts = downloadCounts.filter((count) => count.version === version);
        }
        const hasDownloads: boolean = selectedCounts.some((count) => count.downloadCount > 0);
        if (hasDownloads) {
            throw new Error("maven_release_has_downloads");
        }
        const files: CatalogFileEntity[] = await CatalogFileEntity.listByVersions(
            entityManager,
            selectedVersions.map((selectedVersion) => selectedVersion.id),
        );
        for (const file of files) {
            file.delete(entityManager);
        }
        for (const selectedVersion of selectedVersions) {
            await ArtifactDependencyEntity.deleteForArtifactVersion(
                entityManager,
                releases.mount.path,
                "maven",
                `${artifact.groupId}:${artifact.artifactId}`,
                selectedVersion.version,
            );
            selectedVersion.delete(entityManager);
        }
        for (const count of selectedCounts) {
            count.delete(entityManager);
        }
        if (version === null) {
            catalogPackage.delete(entityManager);
        }
        const result: MavenDeletionReport = {deletedVersionCount: selectedVersions.length};
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse a release named by another live POM, or a package named by any POM outside that package.
    private requireNoDependents(allReleases: MavenRelease[], artifact: MavenArtifactCoordinate, version: string | null): void {
        for (const candidate of allReleases) {
            const isSelectedRelease: boolean = version !== null
                && candidate.groupId === artifact.groupId
                && candidate.artifactId === artifact.artifactId
                && candidate.version === version;
            const isSelectedPackage: boolean = candidate.groupId === artifact.groupId && candidate.artifactId === artifact.artifactId;
            if (version !== null) {
                if (!isSelectedRelease && MavenDeletionService.dependsOn(candidate, artifact, version)) {
                    throw new Error("maven_release_has_dependents");
                }
            }
            else if (!isSelectedPackage) {
                const dependsOnPackage: boolean = candidate.dependencies.some(
                    (dependency) => dependency.groupId === artifact.groupId && dependency.artifactId === artifact.artifactId,
                );
                if (dependsOnPackage) {
                    throw new Error("maven_release_has_dependents");
                }
            }
        }
    }
}
