// this counts package-file downloads. Counters live outside the audit log so the totals survive audit retention; like
// audit recording, a failed count never fails the download it records. A count is added after the download in a
// transaction of its own, since it is work of its own that the request does not wait for; the reports read in the
// transaction of the page that shows them.
import type {EntityManager} from "@mikro-orm/sql";
import {UniqueConstraintViolationException} from "@mikro-orm/core";
import {DownloadCountEntity} from "@/core/stats/download-count-entity";
import type {DownloadedFile} from "@/core/stats/download-count-entity";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import type {Mount} from "@/core/namespace/mount";

// =====================================================================================================================
// one file's download total inside a package version.
export type FileDownloadCount = {
    // name of the downloaded file.
    fileName: string;
    // number of recorded downloads of this file.
    downloadCount: number;
};

// =====================================================================================================================
// one package version's download total and its per-file breakdown.
export type PackageVersionDownloads = {
    // package version these counts describe.
    version: string;
    // number of recorded downloads across all files of this version.
    downloadCount: number;
    // per-file download totals inside this version.
    files: FileDownloadCount[];
};

// =====================================================================================================================
// one package version's download total within a repository listing.
export type RepositoryVersionDownloads = {
    // the module's package identity this count belongs to.
    packageName: string;
    // package version this count belongs to.
    version: string;
    // number of recorded downloads across all files of this package version.
    downloadCount: number;
};


// =====================================================================================================================
// this counts package-file downloads.
export class DownloadStats {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // add one download of the file to its count, making the count on the file's first download; a file of a
    // repository the server does not know is not counted.
    private static async count(entityManager: EntityManager, file: DownloadedFile): Promise<void> {
        const now: Date = new Date();
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, file.mount);
        if (repository !== null) {
            const counted: DownloadCountEntity | null = await DownloadCountEntity.findForUpdate(entityManager, repository.id, file);
            if (counted !== null) {
                counted.countDownload(now);
            }
            else {
                DownloadCountEntity.create(entityManager, repository.id, file, now);
            }
        }
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the entity manager each count opens its own transaction on.
    private readonly entityManager: EntityManager;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(entityManager: EntityManager) {
        this.entityManager = entityManager;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // count one download without blocking the transfer; a failed count never fails the download it records.
    increment(file: DownloadedFile): void {
        const operation: Promise<void> = this.countWithRetry(file);
        void operation.catch(() => {
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // returns an isolated entity manager when called inside an active transaction context so background counter writes
    // never attach as a savepoint on a caller's connection.
    private targetEntityManager(): EntityManager {
        let result: EntityManager = this.entityManager;
        if (this.entityManager.isInTransaction()) {
            result = this.entityManager.fork({
                clear: true,
                useContext: false,
                disableContextResolution: true,
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // count one download in a transaction of its own. Two first downloads of a file at once both make its count, and the
    // one that loses is refused by the count's unique key; it is tried again, and then finds the count and adds to it.
    private async countWithRetry(file: DownloadedFile): Promise<void> {
        const targetEntityManager: EntityManager = this.targetEntityManager();
        let attemptsLeft: number = 3;
        let isCounted: boolean = false;
        while (!isCounted) {
            attemptsLeft -= 1;
            try {
                await targetEntityManager.transactional(
                    (entityManager: EntityManager) => DownloadStats.count(entityManager, file),
                );
                isCounted = true;
            }
            catch (error: unknown) {
                const mayRetry: boolean = error instanceof UniqueConstraintViolationException && attemptsLeft > 0;
                if (!mayRetry) {
                    throw error;
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one package's download totals grouped per version with their per-file breakdown.
    async countsForPackage(entityManager: EntityManager, mount: Mount, packageName: string): Promise<PackageVersionDownloads[]> {
        const byVersion: Map<string, PackageVersionDownloads> = new Map();
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, mount);
        let counts: DownloadCountEntity[] = [];
        if (repository !== null) {
            counts = await DownloadCountEntity.listByPackage(entityManager, repository.id, packageName);
        }
        for (const count of counts) {
            let entry: PackageVersionDownloads | undefined = byVersion.get(count.version);
            if (entry === undefined) {
                entry = {
                    version: count.version,
                    downloadCount: 0,
                    files: [],
                };
                byVersion.set(count.version, entry);
            }
            entry.downloadCount += count.downloadCount;
            entry.files.push({
                fileName: count.fileName,
                downloadCount: count.downloadCount,
            });
        }
        const result: PackageVersionDownloads[] = [...byVersion.values()];
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read every package version's download total in one repository.
    async countsForRepository(entityManager: EntityManager, mount: Mount): Promise<RepositoryVersionDownloads[]> {
        const byVersion: Map<string, RepositoryVersionDownloads> = new Map();
        const repository: RepositoryEntity | null = await RepositoryEntity.findByMount(entityManager, mount);
        let counts: DownloadCountEntity[] = [];
        if (repository !== null) {
            counts = await DownloadCountEntity.listByRepository(entityManager, repository.id);
        }
        for (const count of counts) {
            const key: string = `${count.packageName}\u0000${count.version}`;
            const entry: RepositoryVersionDownloads = byVersion.get(key) ?? {
                packageName: count.packageName,
                version: count.version,
                downloadCount: 0,
            };
            entry.downloadCount += count.downloadCount;
            byVersion.set(key, entry);
        }
        const result: RepositoryVersionDownloads[] = [...byVersion.values()];
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the grand total of recorded package-file downloads across every repository.
    async totalDownloads(entityManager: EntityManager): Promise<number> {
        const result: number = await DownloadCountEntity.sumAll(entityManager);
        return result;
    }
}
