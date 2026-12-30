// an OCI blob staged inside an open publish transaction under /v2/transactions/:id/<repo>/blobs/... before commit.
// Equal digests share bytes in oci/blobs/, while this pointer stays invisible to /v2/<repo> until commit promotes it.

import * as crypto from "node:crypto";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class TransactionOciBlobEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // stage or refresh a blob pointer inside transactionId for repositoryName.
    static async stage(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digest: string,
        size: number,
    ): Promise<TransactionOciBlobEntity> {
        let result: TransactionOciBlobEntity | null = await TransactionOciBlobEntity.find(
            entityManager,
            transactionId,
            repositoryName,
            digest,
        );
        if (result === null) {
            result = new TransactionOciBlobEntity(transactionId, repositoryName, digest, size, new Date());
            entityManager.persist(result);
        }
        else {
            result.size = size;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // find one staged blob pointer in transactionId for repositoryName and digest.
    static async find(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digest: string,
    ): Promise<TransactionOciBlobEntity | null> {
        const result: TransactionOciBlobEntity | null = await entityManager.findOne(
            TransactionOciBlobEntity,
            {
                transactionId,
                repositoryName,
                digest,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list staged blob pointers matching any of digests inside transactionId for repositoryName.
    static async listByDigests(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digests: string[],
    ): Promise<TransactionOciBlobEntity[]> {
        const uniqueDigests: string[] = [...new Set(digests)];
        const result: TransactionOciBlobEntity[] = await entityManager.find(
            TransactionOciBlobEntity,
            {
                transactionId,
                repositoryName,
                digest: {$in: uniqueDigests},
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list every OCI blob pointer staged in transactionId across all repositories.
    static async listByTransaction(
        entityManager: EntityManager,
        transactionId: string,
    ): Promise<TransactionOciBlobEntity[]> {
        const result: TransactionOciBlobEntity[] = await entityManager.find(
            TransactionOciBlobEntity,
            {transactionId},
            {orderBy: {createdAt: "asc"}},
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly id: string;
    readonly transactionId: string;
    readonly repositoryName: string;
    readonly digest: string;
    size: number;
    readonly createdAt: Date;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(transactionId: string, repositoryName: string, digest: string, size: number, createdAt: Date) {
        this.id = crypto.randomUUID();
        this.transactionId = transactionId;
        this.repositoryName = repositoryName;
        this.digest = digest;
        this.size = size;
        this.createdAt = createdAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
export const TransactionOciBlobEntitySchema: EntitySchema<TransactionOciBlobEntity> =
    new EntitySchema<TransactionOciBlobEntity>({
        class: TransactionOciBlobEntity,
        tableName: "transaction_oci_blobs",
        properties: {
            id: {
                type: "string",
                primary: true,
            },
            transactionId: {
                kind: "m:1",
                type: "TransactionEntity",
                mapToPk: true,
                fieldName: "transaction_id",
                deleteRule: "cascade",
            },
            repositoryName: {
                type: "string",
            },
            digest: {
                type: "string",
            },
            size: {
                type: "integer",
            },
            createdAt: {
                type: "Date",
            },
        },
        uniques: [
            {
                name: "transaction_oci_blobs_txn_repo_digest_uq",
                properties: ["transactionId", "repositoryName", "digest"],
            },
        ],
    });
