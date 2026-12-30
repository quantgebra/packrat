// one resumable OCI blob upload; bytes are in a temporary file named by this record's id.
import * as crypto from "node:crypto";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class OciUploadEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly LIFETIME_MS: number = 24 * 60 * 60 * 1000;

    // -----------------------------------------------------------------------------------------------------------------
    static create(
        entityManager: EntityManager,
        repositoryName: string,
        transactionId: string | null = null,
        now: Date = new Date(),
    ): OciUploadEntity {
        const result: OciUploadEntity = new OciUploadEntity(
            repositoryName,
            transactionId,
            now,
            new Date(now.getTime() + OciUploadEntity.LIFETIME_MS),
        );
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    static async findByIdTransactionAndRepository(
        entityManager: EntityManager,
        id: string,
        transactionId: string,
        repositoryName: string,
    ): Promise<OciUploadEntity | null> {
        const result: OciUploadEntity | null = await entityManager.findOne(
            OciUploadEntity,
            {
                id,
                transactionId,
                repositoryName,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every open resumable upload session belonging to one OCI repository.
    static async listByRepository(
        entityManager: EntityManager,
        repositoryName: string,
    ): Promise<OciUploadEntity[]> {
        const result: OciUploadEntity[] = await entityManager.find(OciUploadEntity, {repositoryName});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every open resumable upload session belonging to one open publish transaction.
    static async listByTransaction(
        entityManager: EntityManager,
        transactionId: string,
    ): Promise<OciUploadEntity[]> {
        const result: OciUploadEntity[] = await entityManager.find(OciUploadEntity, {transactionId});
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // generated upload id sent as Docker-Upload-UUID.
    readonly id: string;
    // slash-separated OCI repository receiving the blob.
    readonly repositoryName: string;
    // owning publish transaction UUID for transactional OCI uploads.
    readonly transactionId: string | null;
    // bytes currently in the upload's temporary file.
    size: number;
    // when the upload began.
    readonly createdAt: Date;
    // when the upload last received bytes.
    updatedAt: Date;
    // after this time the upload may no longer be used.
    readonly expiresAt: Date;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(repositoryName: string, transactionId: string | null, createdAt: Date, expiresAt: Date) {
        this.id = crypto.randomUUID();
        this.repositoryName = repositoryName;
        this.transactionId = transactionId;
        this.size = 0;
        this.createdAt = createdAt;
        this.updatedAt = createdAt;
        this.expiresAt = expiresAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    isExpired(at: Date): boolean {
        const result: boolean = at.getTime() >= this.expiresAt.getTime();
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    recordAppend(byteCount: number, at: Date = new Date()): void {
        this.size += byteCount;
        this.updatedAt = at;
    }

    // -----------------------------------------------------------------------------------------------------------------
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
export const OciUploadEntitySchema: EntitySchema<OciUploadEntity> = new EntitySchema<OciUploadEntity>({
    class: OciUploadEntity,
    tableName: "oci_uploads",
    properties: {
        id: {
            type: "string",
            primary: true,
        },
        repositoryName: {
            type: "string",
        },
        transactionId: {
            type: "string",
            nullable: true,
            index: "oci_uploads_transaction_id_idx",
        },
        size: {
            type: "integer",
        },
        createdAt: {
            type: "Date",
        },
        updatedAt: {
            type: "Date",
        },
        expiresAt: {
            type: "Date",
        },
    },
});
