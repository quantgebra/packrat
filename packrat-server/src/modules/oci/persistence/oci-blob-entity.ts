// a blob known to one OCI repository; equal digests share bytes on disk but keep separate repository access records.
import * as crypto from "node:crypto";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class OciBlobEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    static create(entityManager: EntityManager, repositoryName: string, digest: string, size: number): OciBlobEntity {
        const result: OciBlobEntity = new OciBlobEntity(repositoryName, digest, size, new Date(), null);
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds an active (non-deleted) blob pointer for one repository and digest.
    static async findByRepositoryAndDigest(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
    ): Promise<OciBlobEntity | null> {
        const result: OciBlobEntity | null = await entityManager.findOne(
            OciBlobEntity,
            {
                repositoryName,
                digest,
                deletedAt: null,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds a blob pointer for one repository and digest regardless of whether it was previously soft-deleted.
    static async findAnyByRepositoryAndDigest(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
    ): Promise<OciBlobEntity | null> {
        const result: OciBlobEntity | null = await entityManager.findOne(
            OciBlobEntity,
            {
                repositoryName,
                digest,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists active (non-deleted) blob pointers matching any of the given digests in one repository.
    static async listByRepositoryAndDigests(
        entityManager: EntityManager,
        repositoryName: string,
        digests: string[],
    ): Promise<OciBlobEntity[]> {
        const uniqueDigests: string[] = [...new Set(digests)];
        const result: OciBlobEntity[] = await entityManager.find(
            OciBlobEntity,
            {
                repositoryName,
                digest: {$in: uniqueDigests},
                deletedAt: null,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every active (non-deleted) blob pointer belonging to one OCI repository.
    static async listActiveByRepository(
        entityManager: EntityManager,
        repositoryName: string,
    ): Promise<OciBlobEntity[]> {
        const result: OciBlobEntity[] = await entityManager.find(
            OciBlobEntity,
            {
                repositoryName,
                deletedAt: null,
            },
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // generated record id.
    readonly id: string;
    // slash-separated OCI repository name.
    readonly repositoryName: string;
    // algorithm-prefixed content digest.
    readonly digest: string;
    // exact content length in bytes.
    size: number;
    // when this repository received (or most recently re-received) the blob.
    createdAt: Date;
    // when this repository's pointer to the blob was soft-deleted, or null while active.
    deletedAt: Date | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        repositoryName: string,
        digest: string,
        size: number,
        createdAt: Date,
        deletedAt: Date | null = null,
    ) {
        this.id = crypto.randomUUID();
        this.repositoryName = repositoryName;
        this.digest = digest;
        this.size = size;
        this.createdAt = createdAt;
        this.deletedAt = deletedAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // soft-deletes this repository's pointer to the shared CAS blob without touching the underlying blob bytes.
    markDeleted(at: Date): void {
        this.deletedAt = at;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // revives a previously soft-deleted blob pointer when the blob is uploaded to this repository again.
    restore(size: number, at: Date): void {
        this.size = size;
        this.createdAt = at;
        this.deletedAt = null;
    }
}

// =====================================================================================================================
export const OciBlobEntitySchema: EntitySchema<OciBlobEntity> = new EntitySchema<OciBlobEntity>({
    class: OciBlobEntity,
    tableName: "oci_blobs",
    properties: {
        id: {
            type: "string",
            primary: true,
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
        deletedAt: {
            type: "Date",
            nullable: true,
        },
    },
    uniques: [
        {
            name: "oci_blobs_repository_digest_uq",
            properties: ["repositoryName", "digest"],
        },
    ],
});
