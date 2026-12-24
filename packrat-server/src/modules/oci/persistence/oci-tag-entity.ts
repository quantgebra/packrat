// a mutable tag in one OCI repository, pointing at an immutable manifest digest.
import * as crypto from "node:crypto";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class OciTagEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    static create(entityManager: EntityManager, repositoryName: string, name: string, manifestDigest: string): OciTagEntity {
        const result: OciTagEntity = new OciTagEntity(repositoryName, name, manifestDigest, new Date(), null);
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds an active (non-deleted) tag in one repository by name.
    static async findByRepositoryAndName(
        entityManager: EntityManager,
        repositoryName: string,
        name: string,
    ): Promise<OciTagEntity | null> {
        const result: OciTagEntity | null = await entityManager.findOne(
            OciTagEntity,
            {
                repositoryName,
                name,
                deletedAt: null,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds a tag in one repository regardless of whether it was previously soft-deleted.
    static async findAnyByRepositoryAndName(
        entityManager: EntityManager,
        repositoryName: string,
        name: string,
    ): Promise<OciTagEntity | null> {
        const result: OciTagEntity | null = await entityManager.findOne(
            OciTagEntity,
            {
                repositoryName,
                name,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one active page in lexical tag order, asking for one extra row so the caller knows whether another page exists.
    static async listPage(
        entityManager: EntityManager,
        repositoryName: string,
        last: string | null,
        limit: number,
    ): Promise<OciTagEntity[]> {
        const conditions: {repositoryName: string; deletedAt: null; name?: {$gt: string}} = {
            repositoryName,
            deletedAt: null,
        };
        if (last !== null) {
            conditions.name = {$gt: last};
        }
        const result: OciTagEntity[] = await entityManager.find(
            OciTagEntity,
            conditions,
            {
                orderBy: {name: "asc"},
                limit,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read active tags shown by the browser catalog, optionally restricted to one repository.
    static async listForCatalog(
        entityManager: EntityManager,
        repositoryName: string | null = null,
    ): Promise<OciTagEntity[]> {
        let result: OciTagEntity[];
        if (repositoryName === null) {
            result = await entityManager.find(
                OciTagEntity,
                {deletedAt: null},
                {
                    orderBy: {
                        repositoryName: "asc",
                        name: "asc",
                    },
                },
            );
        }
        else {
            result = await entityManager.find(
                OciTagEntity,
                {
                    repositoryName,
                    deletedAt: null,
                },
                {orderBy: {name: "asc"}},
            );
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every active (non-deleted) tag pointer belonging to one OCI repository.
    static async listActiveByRepository(
        entityManager: EntityManager,
        repositoryName: string,
    ): Promise<OciTagEntity[]> {
        const result: OciTagEntity[] = await entityManager.find(
            OciTagEntity,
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
    // tag name chosen by the publisher.
    readonly name: string;
    // manifest digest this tag currently selects.
    manifestDigest: string;
    // when the tag was created (or recreated after soft-deletion).
    createdAt: Date;
    // when the tag last moved.
    updatedAt: Date;
    // when this tag pointer was soft-deleted, or null while active.
    deletedAt: Date | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        repositoryName: string,
        name: string,
        manifestDigest: string,
        createdAt: Date,
        deletedAt: Date | null = null,
    ) {
        this.id = crypto.randomUUID();
        this.repositoryName = repositoryName;
        this.name = name;
        this.manifestDigest = manifestDigest;
        this.createdAt = createdAt;
        this.updatedAt = createdAt;
        this.deletedAt = deletedAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // points the tag at manifestDigest, reviving it if it was previously soft-deleted.
    pointTo(manifestDigest: string, at: Date): void {
        if (this.deletedAt !== null) {
            this.createdAt = at;
        }
        this.manifestDigest = manifestDigest;
        this.updatedAt = at;
        this.deletedAt = null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // soft-deletes this tag pointer without removing the underlying manifest or CAS blobs.
    markDeleted(at: Date): void {
        this.deletedAt = at;
    }
}

// =====================================================================================================================
export const OciTagEntitySchema: EntitySchema<OciTagEntity> = new EntitySchema<OciTagEntity>({
    class: OciTagEntity,
    tableName: "oci_tags",
    properties: {
        id: {
            type: "string",
            primary: true,
        },
        repositoryName: {
            type: "string",
        },
        name: {
            type: "string",
        },
        manifestDigest: {
            type: "string",
        },
        createdAt: {
            type: "Date",
        },
        updatedAt: {
            type: "Date",
        },
        deletedAt: {
            type: "Date",
            nullable: true,
        },
    },
    uniques: [
        {
            name: "oci_tags_repository_name_uq",
            properties: ["repositoryName", "name"],
        },
    ],
});
