// this is how modules read what is published: the packages, versions and live files the catalog records in one
// repository, read in the caller's transaction, and the bytes of a file from the blob store. A module that has moved onto the core serves every download
// and listing from here, and owns no storage of its own.
import type {EntityManager} from "@mikro-orm/sql";
import {CatalogPackageEntity} from "@/core/catalog/catalog-package-entity";
import {CatalogVersionEntity} from "@/core/catalog/catalog-version-entity";
import {CatalogFileEntity} from "@/core/catalog/catalog-file-entity";
import {TransactionEntity} from "@/core/transactions/transaction-entity";
import type {BlobStore} from "@/core/storage/blobs/blob-store";
import type {Mount} from "@/core/namespace/mount";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import type {TransactionSource} from "@/core/transactions/transaction";

// =====================================================================================================================
// one published version of a package.
export type PublishedVersion = {
    // the version's catalog id, which a module's own records of the version refer to.
    id: string;
    // the version, as the module wrote it.
    version: string;
    // when the transaction that first published it committed.
    publishedAt: Date;
    // the transaction that first published it.
    transactionId: string;
    // who committed that transaction.
    publishedBy: string;
    // the source the transaction's files were built from, as far as it was told.
    source: TransactionSource;
};

// =====================================================================================================================
// one live published file.
export type PublishedFile = {
    // the file's absolute path in the namespace.
    path: string;
    size: number;
    sha256: string;
    // who committed the transaction that published the file.
    publishedBy: string;
    // when that transaction committed.
    publishedAt: Date;
};

// =====================================================================================================================
export class CatalogReader {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // a version row as a published version, with who published it and from which source, read from the transaction
    // that created it.
    private static version(catalogVersion: CatalogVersionEntity, creating: TransactionEntity | undefined): PublishedVersion {
        let source: TransactionSource;
        if (catalogVersion.hasOwnSource()) {
            source = {
                ...(catalogVersion.githubCommit !== null ? {githubCommit: catalogVersion.githubCommit} : {}),
                ...(catalogVersion.githubRepo !== null ? {githubRepo: catalogVersion.githubRepo} : {}),
                ...(catalogVersion.buildUrl !== null ? {buildUrl: catalogVersion.buildUrl} : {}),
                ...(catalogVersion.buildLabel !== null ? {buildLabel: catalogVersion.buildLabel} : {}),
            };
        }
        else {
            source = {
                ...(creating?.githubCommit ? {githubCommit: creating.githubCommit} : {}),
                ...(creating?.githubRepo ? {githubRepo: creating.githubRepo} : {}),
                ...(creating?.buildUrl ? {buildUrl: creating.buildUrl} : {}),
                ...(creating?.buildLabel ? {buildLabel: creating.buildLabel} : {}),
            };
        }
        const result: PublishedVersion = {
            id: catalogVersion.id,
            version: catalogVersion.version,
            publishedAt: catalogVersion.createdAt,
            transactionId: catalogVersion.createdTxn,
            publishedBy: creating?.actorLabel ?? "",
            source,
        };
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // where published bytes are kept.
    private readonly blobStore: BlobStore;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(blobStore: BlobStore) {
        this.blobStore = blobStore;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the names of the packages published in a repository, sorted.
    async packageNames(entityManager: EntityManager, mount: Mount): Promise<string[]> {
        let result: string[] = [];
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, mount);
        if (repository !== null) {
            const found: CatalogPackageEntity[] = await CatalogPackageEntity.listByRepository(entityManager, repository.id);
            result = found.map((row) => row.name);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the package's id, or null when nothing of it is published.
    private async packageId(entityManager: EntityManager, mount: Mount, packageName: string): Promise<string | null> {
        let result: string | null = null;
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, mount);
        if (repository !== null) {
            const found: CatalogPackageEntity | null = await CatalogPackageEntity.findByName(entityManager, repository.id, packageName);
            result = found !== null ? found.id : null;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // version rows as published versions, reading the transactions that created them in one query.
    private async withTransactions(entityManager: EntityManager, rows: CatalogVersionEntity[]): Promise<PublishedVersion[]> {
        const transactions: TransactionEntity[] = await TransactionEntity.listByIds(entityManager, rows.map((row) => row.createdTxn));
        const byId: Map<string, TransactionEntity> = new Map(transactions.map((transaction) => [transaction.id, transaction]));
        const result: PublishedVersion[] = rows.map((row) => CatalogReader.version(row, byId.get(row.createdTxn)));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a package's published versions, in the order they were published.
    async versions(entityManager: EntityManager, mount: Mount, packageName: string): Promise<PublishedVersion[]> {
        let result: PublishedVersion[] = [];
        const packageId: string | null = await this.packageId(entityManager, mount, packageName);
        if (packageId !== null) {
            const found: CatalogVersionEntity[] = await CatalogVersionEntity.listByPackage(entityManager, packageId);
            result = await this.withTransactions(entityManager, found);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the published versions of several packages, by package name, each in the order they were published; a package
    // with nothing published has none. It reads them in four queries, however many packages there are.
    async versionsByPackage(entityManager: EntityManager, mount: Mount, packageNames: string[]): Promise<Map<string, PublishedVersion[]>> {
        const result: Map<string, PublishedVersion[]> = new Map(packageNames.map((packageName) => [packageName, []]));
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, mount);
        let packages: CatalogPackageEntity[] = [];
        if (repository !== null) {
            packages = await CatalogPackageEntity.listByNames(entityManager, repository.id, packageNames);
        }
        const packageNameById: Map<string, string> = new Map(packages.map((found) => [found.id, found.name]));
        const rows: CatalogVersionEntity[] = await CatalogVersionEntity.listByPackages(entityManager, [...packageNameById.keys()]);
        const published: PublishedVersion[] = await this.withTransactions(entityManager, rows);
        for (const [index, row] of rows.entries()) {
            result.get(packageNameById.get(row.packageId)!)!.push(published[index]);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one published version, or null when it is not published.
    private async versionRow(entityManager: EntityManager, mount: Mount, packageName: string, version: string): Promise<CatalogVersionEntity | null> {
        let result: CatalogVersionEntity | null = null;
        const packageId: string | null = await this.packageId(entityManager, mount, packageName);
        if (packageId !== null) {
            result = await CatalogVersionEntity.findByPackage(entityManager, packageId, version);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one published version, or null when it is not published.
    async version(entityManager: EntityManager, mount: Mount, packageName: string, version: string): Promise<PublishedVersion | null> {
        let result: PublishedVersion | null = null;
        const found: CatalogVersionEntity | null = await this.versionRow(entityManager, mount, packageName, version);
        if (found !== null) {
            const published: PublishedVersion[] = await this.withTransactions(entityManager, [found]);
            result = published[0];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the files, each with who published it and when, read from the transactions that added them.
    private async published(entityManager: EntityManager, rows: CatalogFileEntity[]): Promise<PublishedFile[]> {
        const transactions: TransactionEntity[] = await TransactionEntity.listByIds(entityManager, rows.map((row) => row.addedTxn));
        const byId: Map<string, TransactionEntity> = new Map(transactions.map((transaction) => [transaction.id, transaction]));
        const result: PublishedFile[] = rows.map((row) => {
            const adding: TransactionEntity | undefined = byId.get(row.addedTxn);
            const result: PublishedFile = {
                path: row.path,
                size: row.size,
                sha256: row.sha256,
                publishedBy: adding?.actorLabel ?? "",
                publishedAt: adding?.committedAt ?? adding?.createdAt ?? new Date(0),
            };
            return result;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the live files of a published version, sorted by path; none when the version is not published.
    async files(entityManager: EntityManager, mount: Mount, packageName: string, version: string): Promise<PublishedFile[]> {
        let result: PublishedFile[] = [];
        const found: CatalogVersionEntity | null = await this.versionRow(entityManager, mount, packageName, version);
        if (found !== null) {
            const rows: CatalogFileEntity[] = await CatalogFileEntity.listLiveByVersion(entityManager, found.id);
            result = await this.published(entityManager, rows);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the live files of several published versions, by version id, each sorted by path. It reads them in two queries,
    // however many versions there are.
    async filesByVersion(entityManager: EntityManager, versions: PublishedVersion[]): Promise<Map<string, PublishedFile[]>> {
        const result: Map<string, PublishedFile[]> = new Map(versions.map((version) => [version.id, []]));
        const rows: CatalogFileEntity[] = await CatalogFileEntity.listLiveByVersions(entityManager, [...result.keys()]);
        const published: PublishedFile[] = await this.published(entityManager, rows);
        for (const [index, row] of rows.entries()) {
            result.get(row.versionId)!.push(published[index]);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the live files at several namespace paths, by path; a path with nothing published there has none.
    async filesAt(entityManager: EntityManager, namespacePaths: string[]): Promise<Map<string, PublishedFile>> {
        const rows: CatalogFileEntity[] = await CatalogFileEntity.listLiveByPaths(entityManager, namespacePaths);
        const published: PublishedFile[] = await this.published(entityManager, rows);
        const result: Map<string, PublishedFile> = new Map(published.map((file) => [file.path, file]));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the live file at a namespace path, or null when nothing is published there.
    async file(entityManager: EntityManager, namespacePath: string): Promise<PublishedFile | null> {
        let result: PublishedFile | null = null;
        const found: CatalogFileEntity | null = await CatalogFileEntity.findLive(entityManager, namespacePath);
        if (found !== null) {
            const published: PublishedFile[] = await this.published(entityManager, [found]);
            result = published[0];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a published file's bytes, checked against its hash.
    async read(file: PublishedFile): Promise<Buffer> {
        const result: Buffer = await this.blobStore.get(file.sha256);
        return result;
    }
}
