// an OCI manifest staged inside an open publish transaction under /v2/transactions/:id/<repo>/manifests/... before
// commit promotes it into oci_manifests (stamping the transaction's sealed provenance).

import * as crypto from "node:crypto";
import * as z from "zod";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
const annotationsSchema: z.ZodType<Record<string, string>> = z.record(z.string(), z.string());

// =====================================================================================================================
export class TransactionOciManifestEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // stage or refresh a manifest pointer inside transactionId for repositoryName.
    static async stage(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digest: string,
        mediaType: string,
        size: number,
        artifactType: string | null,
        subjectDigest: string | null,
        annotations: Record<string, string>,
    ): Promise<TransactionOciManifestEntity> {
        let result: TransactionOciManifestEntity | null = await TransactionOciManifestEntity.find(
            entityManager,
            transactionId,
            repositoryName,
            digest,
        );
        if (result === null) {
            result = new TransactionOciManifestEntity(
                transactionId,
                repositoryName,
                digest,
                mediaType,
                size,
                artifactType,
                subjectDigest,
                annotations,
                new Date(),
            );
            entityManager.persist(result);
        }
        else {
            result.mediaType = mediaType;
            result.size = size;
            result.artifactType = artifactType;
            result.subjectDigest = subjectDigest;
            result.annotationsJson = JSON.stringify(annotations);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // find one staged manifest pointer in transactionId for repositoryName and digest.
    static async find(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digest: string,
    ): Promise<TransactionOciManifestEntity | null> {
        const result: TransactionOciManifestEntity | null = await entityManager.findOne(
            TransactionOciManifestEntity,
            {
                transactionId,
                repositoryName,
                digest,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list staged manifest pointers matching any of digests inside transactionId for repositoryName.
    static async listByDigests(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digests: string[],
    ): Promise<TransactionOciManifestEntity[]> {
        const uniqueDigests: string[] = [...new Set(digests)];
        const result: TransactionOciManifestEntity[] = await entityManager.find(
            TransactionOciManifestEntity,
            {
                transactionId,
                repositoryName,
                digest: {$in: uniqueDigests},
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list every OCI manifest pointer staged in transactionId across all repositories.
    static async listByTransaction(
        entityManager: EntityManager,
        transactionId: string,
    ): Promise<TransactionOciManifestEntity[]> {
        const result: TransactionOciManifestEntity[] = await entityManager.find(
            TransactionOciManifestEntity,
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
    mediaType: string;
    size: number;
    artifactType: string | null;
    subjectDigest: string | null;
    annotationsJson: string;
    readonly createdAt: Date;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        transactionId: string,
        repositoryName: string,
        digest: string,
        mediaType: string,
        size: number,
        artifactType: string | null,
        subjectDigest: string | null,
        annotations: Record<string, string>,
        createdAt: Date,
    ) {
        this.id = crypto.randomUUID();
        this.transactionId = transactionId;
        this.repositoryName = repositoryName;
        this.digest = digest;
        this.mediaType = mediaType;
        this.size = size;
        this.artifactType = artifactType;
        this.subjectDigest = subjectDigest;
        this.annotationsJson = JSON.stringify(annotations);
        this.createdAt = createdAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    annotations(): Record<string, string> {
        const result: Record<string, string> = annotationsSchema.parse(JSON.parse(this.annotationsJson));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
export const TransactionOciManifestEntitySchema: EntitySchema<TransactionOciManifestEntity> =
    new EntitySchema<TransactionOciManifestEntity>({
        class: TransactionOciManifestEntity,
        tableName: "transaction_oci_manifests",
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
            mediaType: {
                type: "string",
            },
            size: {
                type: "integer",
            },
            artifactType: {
                type: "string",
                nullable: true,
            },
            subjectDigest: {
                type: "string",
                nullable: true,
            },
            annotationsJson: {
                type: "text",
            },
            createdAt: {
                type: "Date",
            },
        },
        uniques: [
            {
                name: "transaction_oci_manifests_txn_repo_digest_uq",
                properties: ["transactionId", "repositoryName", "digest"],
            },
        ],
    });
