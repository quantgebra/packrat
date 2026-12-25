// a manifest known to one OCI repository, including the subject and annotations exposed through the referrers API.
import * as crypto from "node:crypto";
import * as z from "zod";
import {EntitySchema, LockMode} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";

// =====================================================================================================================
const annotationsSchema: z.ZodType<Record<string, string>> = z.record(z.string(), z.string());

// =====================================================================================================================
export class OciManifestEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    static create(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
        mediaType: string,
        size: number,
        artifactType: string | null,
        subjectDigest: string | null,
        annotations: Record<string, string>,
    ): OciManifestEntity {
        const result: OciManifestEntity = new OciManifestEntity(
            repositoryName,
            digest,
            mediaType,
            size,
            artifactType,
            subjectDigest,
            annotations,
            new Date(),
            null,
        );
        entityManager.persist(result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds an active (non-deleted) manifest pointer in one repository by digest.
    static async findByRepositoryAndDigest(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
    ): Promise<OciManifestEntity | null> {
        const result: OciManifestEntity | null = await entityManager.findOne(
            OciManifestEntity,
            {
                repositoryName,
                digest,
                deletedAt: null,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds an active (non-deleted) manifest pointer in one repository by digest and locks its row for update.
    static async findByRepositoryAndDigestForUpdate(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
    ): Promise<OciManifestEntity | null> {
        const result: OciManifestEntity | null = await entityManager.findOne(
            OciManifestEntity,
            {
                repositoryName,
                digest,
                deletedAt: null,
            },
            {lockMode: LockMode.PESSIMISTIC_WRITE},
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds a manifest pointer in one repository regardless of whether it was previously soft-deleted.
    static async findAnyByRepositoryAndDigest(
        entityManager: EntityManager,
        repositoryName: string,
        digest: string,
    ): Promise<OciManifestEntity | null> {
        const result: OciManifestEntity | null = await entityManager.findOne(
            OciManifestEntity,
            {
                repositoryName,
                digest,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists active (non-deleted) manifest pointers matching any of the given digests in one repository.
    static async listByRepositoryAndDigests(
        entityManager: EntityManager,
        repositoryName: string,
        digests: string[],
    ): Promise<OciManifestEntity[]> {
        const uniqueDigests: string[] = [...new Set(digests)];
        const result: OciManifestEntity[] = await entityManager.find(
            OciManifestEntity,
            {
                repositoryName,
                digest: {$in: uniqueDigests},
                deletedAt: null,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists active (non-deleted) manifests in one repository referring to subjectDigest.
    static async listByRepositoryAndSubject(
        entityManager: EntityManager,
        repositoryName: string,
        subjectDigest: string,
    ): Promise<OciManifestEntity[]> {
        const result: OciManifestEntity[] = await entityManager.find(
            OciManifestEntity,
            {
                repositoryName,
                subjectDigest,
                deletedAt: null,
            },
            {orderBy: {createdAt: "asc"}},
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read active manifests shown by the browser catalog, optionally restricted to one repository.
    static async listForCatalog(
        entityManager: EntityManager,
        repositoryName: string | null = null,
    ): Promise<OciManifestEntity[]> {
        let result: OciManifestEntity[];
        if (repositoryName === null) {
            result = await entityManager.find(
                OciManifestEntity,
                {deletedAt: null},
                {
                    orderBy: {
                        repositoryName: "asc",
                        createdAt: "asc",
                    },
                },
            );
        }
        else {
            result = await entityManager.find(
                OciManifestEntity,
                {
                    repositoryName,
                    deletedAt: null,
                },
                {orderBy: {createdAt: "asc"}},
            );
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every active (non-deleted) manifest pointer belonging to one OCI repository.
    static async listActiveByRepository(
        entityManager: EntityManager,
        repositoryName: string,
    ): Promise<OciManifestEntity[]> {
        const result: OciManifestEntity[] = await entityManager.find(
            OciManifestEntity,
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
    // digest of the exact manifest bytes.
    readonly digest: string;
    // manifest or index media type.
    mediaType: string;
    // exact manifest length in bytes.
    size: number;
    // explicit artifact type or config-media-type fallback.
    artifactType: string | null;
    // digest of the subject, or null when this is not a referrer.
    subjectDigest: string | null;
    // JSON map copied to this manifest's referrer descriptor.
    annotationsJson: string;
    // when this repository received (or most recently re-received) the manifest.
    createdAt: Date;
    // when this repository's pointer to the manifest was soft-deleted, or null while active.
    deletedAt: Date | null;
    // explicit build provenance fields attached to this manifest in this repository.
    githubCommit: string | null;
    githubRepo: string | null;
    buildUrl: string | null;
    buildLabel: string | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        repositoryName: string,
        digest: string,
        mediaType: string,
        size: number,
        artifactType: string | null,
        subjectDigest: string | null,
        annotations: Record<string, string>,
        createdAt: Date,
        deletedAt: Date | null = null,
    ) {
        this.id = crypto.randomUUID();
        this.repositoryName = repositoryName;
        this.digest = digest;
        this.mediaType = mediaType;
        this.size = size;
        this.artifactType = artifactType;
        this.subjectDigest = subjectDigest;
        this.annotationsJson = JSON.stringify(annotations);
        this.createdAt = createdAt;
        this.deletedAt = deletedAt;
        this.githubCommit = null;
        this.githubRepo = null;
        this.buildUrl = null;
        this.buildLabel = null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    annotations(): Record<string, string> {
        const result: Record<string, string> = annotationsSchema.parse(JSON.parse(this.annotationsJson));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether explicit build provenance has been attached to this manifest record.
    hasProvenance(): boolean {
        const hasRepoOrCommit: boolean = this.githubCommit !== null || this.githubRepo !== null;
        const hasBuild: boolean = this.buildUrl !== null || this.buildLabel !== null;
        const result: boolean = hasRepoOrCommit || hasBuild;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // records or replaces explicit build provenance on this manifest record.
    setProvenance(source: TransactionSource): void {
        this.githubCommit = source.githubCommit ?? null;
        this.githubRepo = source.githubRepo ?? null;
        this.buildUrl = source.buildUrl ?? null;
        this.buildLabel = source.buildLabel ?? null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // returns explicit provenance when recorded, or falls back to valid OCI source/revision manifest annotations.
    effectiveSource(): TransactionSource {
        let result: TransactionSource;
        if (this.hasProvenance()) {
            result = {
                ...(this.githubCommit !== null ? {githubCommit: this.githubCommit} : {}),
                ...(this.githubRepo !== null ? {githubRepo: this.githubRepo} : {}),
                ...(this.buildUrl !== null ? {buildUrl: this.buildUrl} : {}),
                ...(this.buildLabel !== null ? {buildLabel: this.buildLabel} : {}),
            };
        }
        else {
            const parsedAnnotations: Record<string, string> = this.annotations();
            const fallback: GitHubTraceability = GitHubTraceability.fromOptionalValues(
                parsedAnnotations["org.opencontainers.image.revision"],
                parsedAnnotations["org.opencontainers.image.source"],
            );
            result = fallback.toTransactionSource();
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // soft-deletes this repository's pointer to the shared CAS manifest bytes without deleting the CAS file.
    markDeleted(at: Date): void {
        this.deletedAt = at;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // revives a previously soft-deleted manifest pointer when the manifest is published to this repository again.
    restore(
        mediaType: string,
        size: number,
        artifactType: string | null,
        subjectDigest: string | null,
        annotations: Record<string, string>,
        at: Date,
    ): void {
        this.mediaType = mediaType;
        this.size = size;
        this.artifactType = artifactType;
        this.subjectDigest = subjectDigest;
        this.annotationsJson = JSON.stringify(annotations);
        this.createdAt = at;
        this.deletedAt = null;
    }
}

// =====================================================================================================================
export const OciManifestEntitySchema: EntitySchema<OciManifestEntity> = new EntitySchema<OciManifestEntity>({
    class: OciManifestEntity,
    tableName: "oci_manifests",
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
        deletedAt: {
            type: "Date",
            nullable: true,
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
            name: "oci_manifests_repository_digest_uq",
            properties: ["repositoryName", "digest"],
        },
    ],
});
