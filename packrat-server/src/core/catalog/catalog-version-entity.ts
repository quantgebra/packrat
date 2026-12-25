// this is a published version of a package and how it is stored, with the transaction that first published it.
import * as crypto from "node:crypto";
import {EntitySchema, LockMode} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";
import type {TransactionSource} from "@/core/transactions/transaction";

// =====================================================================================================================
export class CatalogVersionEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // make a version published by a transaction, in the caller's transaction.
    static create(entityManager: EntityManager, packageId: string, version: string, createdTxn: string): CatalogVersionEntity {
        const result: CatalogVersionEntity = new CatalogVersionEntity(packageId, version, createdTxn);
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the version of a package, null when it is not published.
    static async findByPackage(entityManager: EntityManager, packageId: string, version: string): Promise<CatalogVersionEntity | null> {
        const result: CatalogVersionEntity | null = await entityManager.findOne(
            CatalogVersionEntity,
            {
                packageId,
                version,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the versions of a package, in the order they were published.
    static async listByPackage(entityManager: EntityManager, packageId: string): Promise<CatalogVersionEntity[]> {
        const result: CatalogVersionEntity[] = await entityManager.find(
            CatalogVersionEntity,
            {packageId},
            {
                orderBy: {
                    createdAt: "asc",
                    id: "asc",
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the versions of several packages, each package's in the order they were published.
    static async listByPackages(entityManager: EntityManager, packageIds: string[]): Promise<CatalogVersionEntity[]> {
        const result: CatalogVersionEntity[] = await entityManager.find(
            CatalogVersionEntity,
            {packageId: {$in: packageIds}},
            {
                orderBy: {
                    createdAt: "asc",
                    id: "asc",
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the versions with the given texts among those of the packages; a pair that is not published has none. A version
    // of one package may come back with the text of another's, so callers match by package and text.
    static async listByPackagesAndVersions(entityManager: EntityManager, packageIds: string[], versions: string[]): Promise<CatalogVersionEntity[]> {
        const result: CatalogVersionEntity[] = await entityManager.find(
            CatalogVersionEntity,
            {
                packageId: {$in: packageIds},
                version: {$in: versions},
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the version with the id, locked for the rest of the caller's transaction, or null when absent.
    static async findByIdForUpdate(
        entityManager: EntityManager,
        id: string,
    ): Promise<CatalogVersionEntity | null> {
        const result: CatalogVersionEntity | null = await entityManager.findOne(
            CatalogVersionEntity,
            {id},
            {lockMode: LockMode.PESSIMISTIC_WRITE},
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the version's id.
    readonly id: string;
    // the package this is a version of.
    readonly packageId: string;
    // the version string, as the module wrote it.
    readonly version: string;
    // the transaction that first published the version.
    readonly createdTxn: string;
    // when the version was first published.
    readonly createdAt: Date;
    // optional post-publish provenance overrides attached directly to this version.
    githubCommit: string | null;
    githubRepo: string | null;
    buildUrl: string | null;
    buildLabel: string | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(packageId: string, version: string, createdTxn: string) {
        this.id = crypto.randomUUID();
        this.packageId = packageId;
        this.version = version;
        this.createdTxn = createdTxn;
        this.createdAt = new Date();
        this.githubCommit = null;
        this.githubRepo = null;
        this.buildUrl = null;
        this.buildLabel = null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether provenance fields have been attached directly to this version record.
    hasOwnSource(): boolean {
        const hasRepoOrCommit: boolean = this.githubCommit !== null || this.githubRepo !== null;
        const hasBuild: boolean = this.buildUrl !== null || this.buildLabel !== null;
        const result: boolean = hasRepoOrCommit || hasBuild;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // records or replaces provenance fields directly on this version record.
    setSource(source: TransactionSource): void {
        this.githubCommit = source.githubCommit ?? null;
        this.githubRepo = source.githubRepo ?? null;
        this.buildUrl = source.buildUrl ?? null;
        this.buildLabel = source.buildLabel ?? null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove this version after its files have been removed, in the administrator's transaction.
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
// how a catalog version is stored.
export const CatalogVersionEntitySchema: EntitySchema<CatalogVersionEntity> = new EntitySchema<CatalogVersionEntity>({
    class: CatalogVersionEntity,
    tableName: "catalog_versions",
    properties: {
        id: {
            type: "string",
            primary: true,
        },
        packageId: {
            kind: "m:1",
            type: "CatalogPackageEntity",
            mapToPk: true,
            fieldName: "package_id",
        },
        version: {
            type: "string",
        },
        createdTxn: {
            kind: "m:1",
            type: "TransactionEntity",
            mapToPk: true,
            fieldName: "created_txn",
        },
        createdAt: {
            type: "Date",
        },
        githubCommit: {
            type: "string",
            nullable: true,
        },
        githubRepo: {
            type: "text",
            nullable: true,
        },
        buildUrl: {
            type: "text",
            nullable: true,
        },
        buildLabel: {
            type: "string",
            nullable: true,
        },
    },
    uniques: [
        {
            name: "catalog_versions_package_version_uq",
            properties: ["packageId", "version"],
        },
    ],
});
