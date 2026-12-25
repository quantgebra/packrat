// this reads the published Python packages: which projects, releases and files the catalog records in the module's
// repository, the metadata read from each file's archive when it was committed, and which releases are withdrawn.
// Distribution files are written flat under the mount, by file name, so a file's path is its name; the bytes are in
// the blob store. The module copies nothing at commit.
import type {EntityManager} from "@mikro-orm/sql";
import * as path from "node:path";
import type {CatalogReader, PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import type {Mount} from "@/core/namespace/mount";
import {PypiDistribution} from "@/modules/pypi/model/pypi-distribution";
import {PypiProject} from "@/modules/pypi/model/pypi-project";
import {PypiRelease} from "@/modules/pypi/model/pypi-release";
import type {PypiVersion} from "@/modules/pypi/model/pypi-version";
import {PypiFileMetadataEntity} from "@/modules/pypi/persistence/pypi-file-metadata-entity";
import {PypiWithdrawalEntity} from "@/modules/pypi/persistence/pypi-withdrawal-entity";
import type {PypiWithdrawalEntityInput} from "@/modules/pypi/persistence/pypi-withdrawal-entity";

// =====================================================================================================================
export class PypiRepository {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // what is published.
    private readonly catalogReader: CatalogReader;
    // the repository the packages are published in.
    private readonly mount: Mount;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(catalogReader: CatalogReader, mount: Mount) {
        this.catalogReader = catalogReader;
        this.mount = mount;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep the metadata read from each distribution's archive under its hash; a second copy of the same bytes adds
    // nothing. It reads what is kept already in one query, however many distributions there are.
    async rememberMetadata(entityManager: EntityManager, distributions: PypiDistribution[]): Promise<void> {
        const sha256s: string[] = distributions.map((distribution) => distribution.sha256);
        const kept: PypiFileMetadataEntity[] = await PypiFileMetadataEntity.listBySha256s(entityManager, sha256s);
        const rememberedSha256s: Set<string> = new Set(kept.map((row) => row.sha256));
        for (const distribution of distributions) {
            if (!rememberedSha256s.has(distribution.sha256)) {
                PypiFileMetadataEntity.create(entityManager, distribution.sha256, distribution.metadata.text);
                rememberedSha256s.add(distribution.sha256);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the file published under a distribution file name, or null when there is none.
    async published(entityManager: EntityManager, fileName: string): Promise<PublishedFile | null> {
        const result: PublishedFile | null = await this.catalogReader.file(entityManager, this.mount.resolve(fileName));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the files published under several distribution file names, by file name; a name with nothing published has none.
    async publishedByFileName(entityManager: EntityManager, fileNames: string[]): Promise<Map<string, PublishedFile>> {
        const result: Map<string, PublishedFile> = new Map();
        const namespacePaths: string[] = fileNames.map((fileName) => this.mount.resolve(fileName));
        const filesByPath: Map<string, PublishedFile> = await this.catalogReader.filesAt(entityManager, namespacePaths);
        for (const file of filesByPath.values()) {
            result.set(path.posix.basename(file.path), file);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // published projects, sorted by normalized name.
    async projects(entityManager: EntityManager): Promise<PypiProject[]> {
        const names: string[] = await this.catalogReader.packageNames(entityManager, this.mount);
        const result: PypiProject[] = names.map((name) => new PypiProject(name));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the published files as distributions, with the metadata kept for each.
    private async distributions(entityManager: EntityManager, files: PublishedFile[]): Promise<PypiDistribution[]> {
        const result: PypiDistribution[] = [];
        const rows: PypiFileMetadataEntity[] = await PypiFileMetadataEntity.listBySha256s(entityManager, files.map((file) => file.sha256));
        const metadata: Map<string, string> = new Map(rows.map((row) => [row.sha256, row.metadataText]));
        for (const file of files) {
            const text: string | undefined = metadata.get(file.sha256);
            if (text === undefined) {
                throw new Error("missing_pypi_metadata");
            }
            result.push(PypiDistribution.fromPublished(
                path.posix.basename(file.path),
                file.size,
                file.sha256,
                text,
                file.publishedAt.toISOString(),
                file.publishedBy,
            ));
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // published catalog version records of a project keyed by normalized version key, including provenance metadata.
    async publishedVersionsByKey(
        entityManager: EntityManager,
        project: PypiProject,
    ): Promise<Map<string, PublishedVersion>> {
        const versions: PublishedVersion[] = await this.catalogReader.versions(
            entityManager,
            this.mount,
            project.normalizedName,
        );
        const result: Map<string, PublishedVersion> = new Map(versions.map((entry) => [entry.version, entry]));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // every published file of a project, release by release in the order they were published.
    async files(entityManager: EntityManager, project: PypiProject): Promise<PypiDistribution[]> {
        const versions: PublishedVersion[] = await this.catalogReader.versions(entityManager, this.mount, project.normalizedName);
        const filesByVersion: Map<string, PublishedFile[]> = await this.catalogReader.filesByVersion(entityManager, versions);
        const published: PublishedFile[] = versions.flatMap((version) => filesByVersion.get(version.id)!);
        const result: PypiDistribution[] = await this.distributions(entityManager, published);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the releases of several projects, by normalized project name, each in the order they were published, with their
    // files and withdrawals; a release with no live files is left out. It reads them in eight queries, however many
    // projects and releases there are.
    async releasesByProject(entityManager: EntityManager, projects: PypiProject[]): Promise<Map<string, PypiRelease[]>> {
        const projectNames: string[] = projects.map((project) => project.normalizedName);
        const result: Map<string, PypiRelease[]> = new Map(projectNames.map((projectName) => [projectName, []]));
        const versionsByProject: Map<string, PublishedVersion[]> = await this.catalogReader.versionsByPackage(entityManager, this.mount, projectNames);
        const versions: PublishedVersion[] = [...versionsByProject.values()].flat();
        const filesByVersion: Map<string, PublishedFile[]> = await this.catalogReader.filesByVersion(entityManager, versions);
        const published: PublishedFile[] = [...filesByVersion.values()].flat();
        const distributions: PypiDistribution[] = await this.distributions(entityManager, published);
        const distributionsByFileName: Map<string, PypiDistribution> = new Map(distributions.map((distribution) => [distribution.fileName, distribution]));
        const versionIds: string[] = versions.map((version) => version.id);
        const withdrawals: PypiWithdrawalEntity[] = await PypiWithdrawalEntity.listByVersions(entityManager, versionIds);
        const withdrawalsByVersion: Map<string, PypiWithdrawalEntity> = new Map(withdrawals.map((withdrawal) => [withdrawal.versionId, withdrawal]));
        for (const [projectName, projectVersions] of versionsByProject.entries()) {
            for (const version of projectVersions) {
                const files: PublishedFile[] = filesByVersion.get(version.id)!;
                if (files.length > 0) {
                    const group: PypiDistribution[] = files.map((file) => distributionsByFileName.get(path.posix.basename(file.path))!);
                    result.get(projectName)!.push(new PypiRelease(group, withdrawalsByVersion.get(version.id) ?? null));
                }
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one published file of a release, or null when that release has no such file.
    async find(entityManager: EntityManager, project: PypiProject, version: PypiVersion, fileName: string): Promise<PypiDistribution | null> {
        PypiDistribution.requireFileName(fileName);
        const files: PublishedFile[] = await this.catalogReader.files(entityManager, this.mount, project.normalizedName, version.key);
        const match: PublishedFile[] = files.filter((file) => path.posix.basename(file.path) === fileName);
        const found: PypiDistribution[] = await this.distributions(entityManager, match);
        const result: PypiDistribution | null = found.length > 0 ? found[0] : null;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a published file's bytes, checked against its hash.
    async download(entityManager: EntityManager, distribution: PypiDistribution): Promise<Buffer> {
        const published: PublishedFile | null = await this.published(entityManager, distribution.fileName);
        if (published === null) {
            throw new Error("package_not_found");
        }
        const result: Buffer = await this.catalogReader.read(published);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the release's withdrawal, or null when it is not withdrawn or not published.
    async withdrawal(entityManager: EntityManager, project: PypiProject, version: PypiVersion): Promise<PypiWithdrawalEntity | null> {
        let result: PypiWithdrawalEntity | null = null;
        const published: PublishedVersion | null = await this.catalogReader.version(entityManager, this.mount, project.normalizedName, version.key);
        if (published !== null) {
            result = await PypiWithdrawalEntity.findByVersion(entityManager, published.id);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // withdraw a published release without changing its files; withdrawing it again replaces the reason. An import
    // passes the time it was first withdrawn.
    async withdraw(entityManager: EntityManager, project: PypiProject, version: PypiVersion, reason: string, publisherLabel: string, withdrawnAt: Date = new Date()): Promise<void> {
        const isReasonGiven: boolean = reason.trim().length > 0;
        if (!isReasonGiven || reason.length > 500) {
            throw new Error("withdrawal_reason_required");
        }
        const published: PublishedVersion | null = await this.catalogReader.version(entityManager, this.mount, project.normalizedName, version.key);
        if (published === null) {
            throw new Error("package_not_found");
        }
        const withdrawal: PypiWithdrawalEntityInput = {
            versionId: published.id,
            reason: reason.trim(),
            withdrawnAt,
            withdrawnBy: publisherLabel,
        };
        const earlier: PypiWithdrawalEntity | null = await PypiWithdrawalEntity.findByVersion(entityManager, published.id);
        if (earlier !== null) {
            earlier.withdrawAgain(withdrawal);
        }
        else {
            PypiWithdrawalEntity.create(entityManager, withdrawal);
        }
    }
}
