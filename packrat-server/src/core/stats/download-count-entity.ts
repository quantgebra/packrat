// this is the download count of one package file, how it is stored, and how counts are found and added to, kept outside
// the audit log so counts survive audit retention. The file belongs to a repository, referred to by its id; the
// package name is the module's own identity: a Maven groupId:artifactId, a NuGet id, a PyPI project.
import * as crypto from "node:crypto";
import {EntitySchema, LockMode} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";
import type {Mount} from "@/core/namespace/mount";

// =====================================================================================================================
// the file a download is counted for.
export type DownloadedFile = {
    // the repository that served the file, such as /maven/releases.
    mount: Mount;
    // the package, in the module's own terms.
    packageName: string;
    version: string;
    fileName: string;
};

// =====================================================================================================================
export class DownloadCountEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // the count of one file of a repository, locked for the rest of the caller's transaction so that two downloads at
    // once cannot both add one to the same old count; null before the file's first download.
    static async findForUpdate(entityManager: EntityManager, repositoryId: string, file: DownloadedFile): Promise<DownloadCountEntity | null> {
        const result: DownloadCountEntity | null = await entityManager.findOne(
            DownloadCountEntity,
            {
                repositoryId,
                packageName: file.packageName,
                version: file.version,
                fileName: file.fileName,
            },
            {lockMode: LockMode.PESSIMISTIC_WRITE},
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // make the count of a file's first download in the caller's transaction.
    static create(entityManager: EntityManager, repositoryId: string, file: DownloadedFile, at: Date): DownloadCountEntity {
        const result: DownloadCountEntity = new DownloadCountEntity(repositoryId, file.packageName, file.version, file.fileName);
        result.countDownload(at);
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the counts of every file of one package, by version and then file name.
    static async listByPackage(entityManager: EntityManager, repositoryId: string, packageName: string): Promise<DownloadCountEntity[]> {
        const result: DownloadCountEntity[] = await entityManager.find(
            DownloadCountEntity,
            {
                repositoryId,
                packageName,
            },
            {
                orderBy: {
                    version: "asc",
                    fileName: "asc",
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the counts of every file in one repository, by package and then version.
    static async listByRepository(entityManager: EntityManager, repositoryId: string): Promise<DownloadCountEntity[]> {
        const result: DownloadCountEntity[] = await entityManager.find(
            DownloadCountEntity,
            {repositoryId},
            {
                orderBy: {
                    packageName: "asc",
                    version: "asc",
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // sum every recorded file download across all repositories in the caller's transaction.
    static async sumAll(entityManager: EntityManager): Promise<number> {
        const rows: DownloadCountEntity[] = await entityManager.find(DownloadCountEntity, {});
        const result: number = rows.reduce((sum, row) => sum + row.downloadCount, 0);
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the record's id.
    readonly id: string;
    // the repository serving the file.
    readonly repositoryId: string;
    // the package, in the module's own terms.
    readonly packageName: string;
    // the package version.
    readonly version: string;
    // the file within the version.
    readonly fileName: string;
    // how many times the file was downloaded.
    downloadCount: number;
    // when it was last downloaded.
    lastDownloadedAt: Date;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(repositoryId: string, packageName: string, version: string, fileName: string) {
        this.id = crypto.randomUUID();
        this.repositoryId = repositoryId;
        this.packageName = packageName;
        this.version = version;
        this.fileName = fileName;
        this.downloadCount = 0;
        this.lastDownloadedAt = new Date();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // count one more download, made at the given time.
    countDownload(at: Date): void {
        this.downloadCount += 1;
        this.lastDownloadedAt = at;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove a zero-count row with its deleted package version.
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
// how a file's download count is stored.
export const DownloadCountEntitySchema: EntitySchema<DownloadCountEntity> = new EntitySchema<DownloadCountEntity>({
    class: DownloadCountEntity,
    tableName: "package_downloads",
    properties: {
        id: {
            type: "string",
            primary: true,
        },
        repositoryId: {
            kind: "m:1",
            type: "RepositoryEntity",
            mapToPk: true,
            fieldName: "repository_id",
        },
        packageName: {
            type: "text",
        },
        version: {
            type: "string",
        },
        fileName: {
            type: "text",
        },
        downloadCount: {
            type: "integer",
        },
        lastDownloadedAt: {
            type: "Date",
        },
    },
    uniques: [
        {
            name: "package_downloads_file_uq",
            properties: ["repositoryId", "packageName", "version", "fileName"],
        },
    ],
});
