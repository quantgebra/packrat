// a mutable OCI tag staged inside an open publish transaction under /v2/transactions/:id/<repo>/manifests/<tag>
// before commit atomically creates or moves the live tag in oci_tags.

import * as crypto from "node:crypto";
import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class TransactionOciTagEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // stage or move a tag pointer inside transactionId for repositoryName.
    static async stage(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        name: string,
        manifestDigest: string,
    ): Promise<TransactionOciTagEntity> {
        let result: TransactionOciTagEntity | null = await TransactionOciTagEntity.find(
            entityManager,
            transactionId,
            repositoryName,
            name,
        );
        if (result === null) {
            result = new TransactionOciTagEntity(transactionId, repositoryName, name, manifestDigest, new Date());
            entityManager.persist(result);
        }
        else {
            result.manifestDigest = manifestDigest;
            result.updatedAt = new Date();
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // find one staged tag in transactionId for repositoryName and tag name.
    static async find(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        name: string,
    ): Promise<TransactionOciTagEntity | null> {
        const result: TransactionOciTagEntity | null = await entityManager.findOne(
            TransactionOciTagEntity,
            {
                transactionId,
                repositoryName,
                name,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list every tag staged in transactionId in lexical order.
    static async listByTransaction(
        entityManager: EntityManager,
        transactionId: string,
    ): Promise<TransactionOciTagEntity[]> {
        const result: TransactionOciTagEntity[] = await entityManager.find(
            TransactionOciTagEntity,
            {transactionId},
            {
                orderBy: {
                    repositoryName: "asc",
                    name: "asc",
                },
            },
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly id: string;
    readonly transactionId: string;
    readonly repositoryName: string;
    readonly name: string;
    manifestDigest: string;
    updatedAt: Date;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        transactionId: string,
        repositoryName: string,
        name: string,
        manifestDigest: string,
        updatedAt: Date,
    ) {
        this.id = crypto.randomUUID();
        this.transactionId = transactionId;
        this.repositoryName = repositoryName;
        this.name = name;
        this.manifestDigest = manifestDigest;
        this.updatedAt = updatedAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    delete(entityManager: EntityManager): void {
        entityManager.remove(this);
    }
}

// =====================================================================================================================
export const TransactionOciTagEntitySchema: EntitySchema<TransactionOciTagEntity> =
    new EntitySchema<TransactionOciTagEntity>({
        class: TransactionOciTagEntity,
        tableName: "transaction_oci_tags",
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
            name: {
                type: "string",
            },
            manifestDigest: {
                type: "string",
            },
            updatedAt: {
                type: "Date",
            },
        },
        uniques: [
            {
                name: "transaction_oci_tags_txn_repo_name_uq",
                properties: ["transactionId", "repositoryName", "name"],
            },
        ],
    });
