// this is one published Maven release, as the catalog records it: its files, when and by whom it was published, the
// source it was built from, and what its POM declares. Nothing about it is saved apart from the catalog and the POM,
// which is one of its files.
import * as path from "node:path";
import type {PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import type {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import type {MavenPom, MavenPomDependency} from "@/modules/maven/protocol/maven-pom";

// =====================================================================================================================
// one published file of a release, named as Maven names it in the release's folder.
export type MavenReleaseFile = {
    fileName: string;
    size: number;
    // the namespace path the file is published at.
    path: string;
    sha256: string;
};

// =====================================================================================================================
export class MavenRelease {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // the file name of the POM that describes a release.
    static pomFileName(coordinates: MavenCoordinates): string {
        const result: string = `${coordinates.artifactId}-${coordinates.version}.pom`;
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the group, artifact and version of the release.
    readonly coordinates: MavenCoordinates;
    // the Maven group name, such as com.example.
    readonly groupId: string;
    // the Maven artifact name within its group.
    readonly artifactId: string;
    // the released version.
    readonly version: string;
    // the Maven package kind its POM declares, such as jar, pom, or zip; jar when it has no POM.
    readonly packaging: string;
    // the published files, sorted by name.
    readonly files: MavenReleaseFile[];
    // when the release was published.
    readonly createdAt: string;
    // who published it.
    readonly createdBy: string;
    // the transaction that published it.
    readonly transactionId: string;
    // the project name the POM declares, when it declares one.
    readonly name?: string;
    // the project description the POM declares, when it declares one.
    readonly description?: string;
    // browser URL of the project's page the POM declares, when it declares one.
    readonly url?: string;
    // source-control URL the POM declares, when it declares one.
    readonly scmUrl?: string;
    // license names the POM declares.
    readonly licenses: string[];
    // dependencies the POM declares.
    readonly dependencies: MavenPomDependency[];
    // the Git commit the release was built from, when recorded.
    readonly githubCommit?: string;
    // the GitHub repository holding that commit, when recorded.
    readonly githubRepo?: string;
    // the HTTPS URL of the CI build run that produced the release, when recorded.
    readonly buildUrl?: string;
    // optional short display label for the CI build run, when recorded.
    readonly buildLabel?: string;

    // -----------------------------------------------------------------------------------------------------------------
    // a release from its catalog version, its live files and its parsed POM, when it has one.
    constructor(coordinates: MavenCoordinates, version: PublishedVersion, files: PublishedFile[], pom: MavenPom | null) {
        this.coordinates = coordinates;
        this.groupId = coordinates.groupId;
        this.artifactId = coordinates.artifactId;
        this.version = coordinates.version;
        this.packaging = pom?.packaging ?? "jar";
        this.files = files
            .map((file) => ({
                fileName: path.posix.basename(file.path),
                size: file.size,
                path: file.path,
                sha256: file.sha256,
            }))
            .sort((left, right) => left.fileName.localeCompare(right.fileName));
        this.createdAt = version.publishedAt.toISOString();
        this.createdBy = version.publishedBy;
        this.transactionId = version.transactionId;
        this.name = pom?.name;
        this.description = pom?.description;
        this.url = pom?.url;
        this.scmUrl = pom?.scmUrl;
        this.licenses = pom?.licenses ?? [];
        this.dependencies = pom?.dependencies ?? [];
        this.githubCommit = version.source.githubCommit;
        this.githubRepo = version.source.githubRepo;
        this.buildUrl = version.source.buildUrl;
        this.buildLabel = version.source.buildLabel;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the published file of this name, or null when the release has none.
    file(fileName: string): MavenReleaseFile | null {
        const result: MavenReleaseFile | null = this.files.find((file) => file.fileName === fileName) ?? null;
        return result;
    }
}
