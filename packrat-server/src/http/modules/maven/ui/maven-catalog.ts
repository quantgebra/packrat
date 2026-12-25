// this reads the releases that Maven has actually published, from the catalog. The same small listing supplies the
// HTML pages and JSON API.

import type {MavenArtifactCoordinate, MavenCoordinates} from "@/modules/maven/maven-coordinates";
import {MavenVersion} from "@/modules/maven/maven-version";
import type {MavenModule} from "@/modules/maven/maven-module";
import type {MavenRelease} from "@/modules/maven/maven-release";
import type {MavenReleaseRepository} from "@/modules/maven/persistence/maven-release-repository";
import type {MavenPomDependency} from "@/modules/maven/protocol/maven-pom";
import type {PublishedFile} from "@/core/catalog/catalog-reader";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// keep each download with its available checksum links, without mixing sidecars into the main file list.
export type MavenRepoFileMetadata = {
    fileName: string;
    size: number;
    url: string;
    checksums: Array<{ algorithm: "sha1" | "md5"; url: string }>;
};

// =====================================================================================================================
// this is display data, not another saved package record.
export type MavenPackageListing = {
    // name of the configured repository that published this package.
    repositoryName: string;
    coordinates: MavenCoordinates;
    createdAt: string;
    createdBy: string;
    githubCommit: string | null;
    githubRepo: string | null;
    buildUrl: string | null;
    buildLabel: string | null;
    // human-readable package name from the POM, when present.
    name: string | null;
    // human-readable package description from the POM, when present.
    description: string | null;
    // browser URL of the package's project page from the POM, when present.
    projectUrl: string | null;
    // source-control URL from the POM, when present.
    scmUrl: string | null;
    // license names from the POM.
    licenses: string[];
    // dependencies declared in the POM.
    dependencies: MavenPomDependency[];
    // the Maven package kind, such as jar, pom, or zip.
    packaging: string;
    files: MavenRepoFileMetadata[];
};

// =====================================================================================================================
// the published packages of one configured repository.
export type MavenRepositoryPackages = {
    repositoryName: string;
    packages: MavenPackageListing[];
};

// =====================================================================================================================
export class MavenCatalog {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the Maven module, whose served repositories' releases are listed.
    private readonly mavenModule: MavenModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(mavenModule: MavenModule) {
        this.mavenModule = mavenModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep origin information and files together without copying a whole history into the browser.
    private listing(
        repositoryName: string,
        release: MavenRelease
    ): MavenPackageListing {
        const coordinates: MavenCoordinates = release.coordinates;
        const baseUrl: string = `/maven/${repositoryName}/${coordinates.groupId.split(".").join("/")}/${coordinates.artifactId}/${coordinates.version}`;
        const result: MavenPackageListing = {
            repositoryName,
            coordinates,
            createdAt: release.createdAt,
            createdBy: release.createdBy,
            githubCommit: release.githubCommit ?? null,
            githubRepo: release.githubRepo ?? null,
            buildUrl: release.buildUrl ?? null,
            buildLabel: release.buildLabel ?? null,
            name: release.name ?? null,
            description: release.description ?? null,
            projectUrl: release.url ?? null,
            scmUrl: release.scmUrl ?? null,
            licenses: release.licenses,
            dependencies: release.dependencies,
            packaging: release.packaging,
            files: release.files.filter((file) => !/\.(sha1|md5)$/.test(file.fileName)).map((file) => ({
                fileName: file.fileName, size: file.size, url: `${baseUrl}/${encodeURIComponent(file.fileName)}`,
                // checksum sidecars are stored files, so only the ones published are linked.
                checksums: (["sha1", "md5"] as const)
                    .filter((algorithm) => release.files.some((sidecar) => sidecar.fileName === `${file.fileName}.${algorithm}`))
                    .map((algorithm) => ({
                        algorithm,
                        url: `${baseUrl}/${encodeURIComponent(file.fileName)}.${algorithm}`
                    })),
            })),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the names of the configured repositories, for browsing tabs and route selection.
    repositoryNames(): string[] {
        const result: string[] = this.mavenModule.mavenRepositoryRegistry.names();
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // discover the published releases in one configured repository.
    async packages(entityManager: EntityManager, repositoryName: string): Promise<MavenRepositoryPackages | null> {
        let result: MavenRepositoryPackages | null = null;
        const releases: MavenReleaseRepository | null = this.mavenModule.releases(repositoryName);
        if (releases !== null) {
            const records: MavenRelease[] = await releases.allReleases(entityManager);
            const listings: MavenPackageListing[] = records.map((record) => this.listing(repositoryName, record));
            listings.sort((left, right) => left.coordinates.groupId.localeCompare(right.coordinates.groupId)
                || left.coordinates.artifactId.localeCompare(right.coordinates.artifactId)
                || new MavenVersion(right.coordinates.version).compare(new MavenVersion(left.coordinates.version)));
            result = {
                repositoryName,
                packages: listings,
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one published release file as text for the detail page, or null when it is not published.
    async readPackageFile(entityManager: EntityManager, repositoryName: string, coordinates: MavenCoordinates, fileName: string): Promise<string | null> {
        let result: string | null = null;
        const releases: MavenReleaseRepository | null = this.mavenModule.releases(repositoryName);
        if (releases !== null) {
            const file: PublishedFile | null = await releases.file(entityManager, coordinates, fileName);
            if (file !== null) {
                const buffer: Buffer = await releases.read(file);
                result = buffer.toString("utf8");
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether one configured repository publishes a version of an artifact, without reading its files; false when the
    // repository is not configured.
    async isPublished(entityManager: EntityManager, repositoryName: string, artifact: MavenArtifactCoordinate, version: string): Promise<boolean> {
        let result: boolean = false;
        const releases: MavenReleaseRepository | null = this.mavenModule.releases(repositoryName);
        if (releases !== null) {
            result = await releases.isPublished(entityManager, artifact, version);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list one artifact's published versions newest first for the detail page.
    async packageVersions(entityManager: EntityManager, repositoryName: string, artifact: MavenArtifactCoordinate): Promise<MavenPackageListing[] | null> {
        let result: MavenPackageListing[] | null = null;
        const releases: MavenReleaseRepository | null = this.mavenModule.releases(repositoryName);
        if (releases !== null) {
            const records: MavenRelease[] = await releases.releases(entityManager, artifact);
            const listings: MavenPackageListing[] = records.map((record) => this.listing(repositoryName, record));
            listings.sort((left, right) => new MavenVersion(right.coordinates.version).compare(new MavenVersion(left.coordinates.version)));
            result = listings;
        }
        return result;
    }
}
