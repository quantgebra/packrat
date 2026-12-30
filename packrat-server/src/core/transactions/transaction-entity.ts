// this is a transaction's record and how it is stored: who opened it, its state, and where its files were built from.
// Its files are kept beside it, one row each, as TransactionFileEntity.
import {EntitySchema, LockMode} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// the state and source information of a transaction, as the Transaction saves them.
export type TransactionEntityInput = {
    id: string;
    ownerId: string;
    actorLabel: string;
    status: string;
    githubCommit: string | null;
    githubRepo: string | null;
    buildUrl: string | null;
    buildLabel: string | null;
    dependenciesJson: string | null;
    createdAt: Date;
    expiresAt: Date;
    committedAt: Date | null;
};

// =====================================================================================================================
// what of a transaction changes after it is opened.
export type TransactionEntityState = Pick<
    TransactionEntityInput,
    "status" | "githubCommit" | "githubRepo" | "buildUrl" | "buildLabel" | "dependenciesJson" | "committedAt"
>;

// =====================================================================================================================
export class TransactionEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // make a newly opened transaction in the caller's transaction, which stores it when it commits.
    static create(entityManager: EntityManager, input: TransactionEntityInput): TransactionEntity {
        const result: TransactionEntity = new TransactionEntity(input);
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the transaction with the id, null when there is none.
    static async findById(entityManager: EntityManager, id: string): Promise<TransactionEntity | null> {
        const result: TransactionEntity | null = await entityManager.findOne(TransactionEntity, {id});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the transaction with the id, locked for the rest of the caller's transaction, so that two requests that change it
    // take turns; null when there is none.
    static async findByIdForUpdate(entityManager: EntityManager, id: string): Promise<TransactionEntity | null> {
        const result: TransactionEntity | null = await entityManager.findOne(TransactionEntity, {id}, {lockMode: LockMode.PESSIMISTIC_WRITE});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the transactions with any of the ids.
    static async listByIds(entityManager: EntityManager, ids: string[]): Promise<TransactionEntity[]> {
        const result: TransactionEntity[] = await entityManager.find(TransactionEntity, {id: {$in: [...new Set(ids)]}});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the open transactions, the oldest first.
    static async listOpen(entityManager: EntityManager): Promise<TransactionEntity[]> {
        const result: TransactionEntity[] = await entityManager.find(
            TransactionEntity,
            {status: "open"},
            {orderBy: {createdAt: "asc"}},
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the open transactions among those with the ids.
    static async listOpenByIds(entityManager: EntityManager, ids: string[]): Promise<TransactionEntity[]> {
        const result: TransactionEntity[] = await entityManager.find(
            TransactionEntity,
            {
                id: {$in: [...new Set(ids)]},
                status: "open",
            },
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the transaction's id, used in its URLs.
    readonly id: string;
    // key:<upload key id> or user:<user id>, the only one who may use it.
    readonly ownerId: string;
    // the readable name of whoever opened it, recorded with what it publishes.
    readonly actorLabel: string;
    // open, committed, cancelled or expired.
    status: string;
    // the Git commit the files were built from.
    githubCommit: string | null;
    // the GitHub repository holding that commit.
    githubRepo: string | null;
    // the HTTPS URL of the CI build run that produced the files.
    buildUrl: string | null;
    // optional short display label for the CI build run.
    buildLabel: string | null;
    // serialized JSON array of StagedDependencyBundle entries attached before commit.
    dependenciesJson: string | null;
    // when it was opened.
    readonly createdAt: Date;
    // when it expires unless committed.
    readonly expiresAt: Date;
    // when it was committed.
    committedAt: Date | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(input: TransactionEntityInput) {
        this.id = input.id;
        this.ownerId = input.ownerId;
        this.actorLabel = input.actorLabel;
        this.status = input.status;
        this.githubCommit = input.githubCommit;
        this.githubRepo = input.githubRepo;
        this.buildUrl = input.buildUrl;
        this.buildLabel = input.buildLabel;
        this.dependenciesJson = input.dependenciesJson;
        this.createdAt = input.createdAt;
        this.expiresAt = input.expiresAt;
        this.committedAt = input.committedAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // take the state and source information the transaction has now; the caller's transaction stores them.
    update(state: TransactionEntityState): void {
        this.status = state.status;
        this.githubCommit = state.githubCommit;
        this.githubRepo = state.githubRepo;
        this.buildUrl = state.buildUrl;
        this.buildLabel = state.buildLabel;
        this.dependenciesJson = state.dependenciesJson;
        this.committedAt = state.committedAt;
    }
}

// =====================================================================================================================
// how a transaction is stored.
export const TransactionEntitySchema: EntitySchema<TransactionEntity> = new EntitySchema<TransactionEntity>({
    class: TransactionEntity,
    tableName: "transactions",
    properties: {
        id: {
            type: "string",
            primary: true,
        },
        ownerId: {
            type: "text",
        },
        actorLabel: {
            type: "text",
        },
        status: {
            type: "string",
            index: "transactions_status_idx",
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
        dependenciesJson: {
            type: "text",
            nullable: true,
        },
        createdAt: {
            type: "Date",
        },
        expiresAt: {
            type: "Date",
        },
        committedAt: {
            type: "Date",
            nullable: true,
        },
    },
});
