// exact resolved runtime dependency edges recorded atomically when an artifact version or OCI manifest is committed.
// Lives in core/ so transaction commits, module deletion services, browser detail pages, and /mcp share one schema.

import {EntitySchema} from "@mikro-orm/core";
import type {EntityManager} from "@mikro-orm/sql";
import * as pep440 from "@renovatebot/pep440";
import * as z from "zod";
import {Mount} from "@/core/namespace/mount";

export const ARTIFACT_FORMATS: readonly ["maven", "npm", "nuget", "pypi", "artifacts", "oci"] = [
    "maven",
    "npm",
    "nuget",
    "pypi",
    "artifacts",
    "oci",
] as const;

export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number];

export const DEPENDENCY_ECOSYSTEMS: readonly ["npm", "pypi", "nuget", "maven", "oci", "system", "generic"] = [
    "npm",
    "pypi",
    "nuget",
    "maven",
    "oci",
    "system",
    "generic",
] as const;

export type DependencyEcosystem = (typeof DEPENDENCY_ECOSYSTEMS)[number];

// =====================================================================================================================
// one exact resolved dependency version recorded from a build lockfile or flattened POM.
export const ResolvedDependencyItemSchema = z.object({
    ecosystem: z.enum(DEPENDENCY_ECOSYSTEMS),
    name: z.string().trim().min(1).max(512),
    version: z.string().trim().min(1).max(256),
    integrity: z.string().trim().min(1).max(512).optional(),
    scope: z.string().trim().min(1).max(64).optional(),
    isDirect: z.boolean(),
});

export type ResolvedDependencyItem = z.infer<typeof ResolvedDependencyItemSchema>;

// =====================================================================================================================
// one per-artifact dependency list attached to an open publish transaction via POST /transactions or PATCH /metadata.
export const StagedDependencyBundleSchema = z.object({
    format: z.enum(ARTIFACT_FORMATS),
    repository: z.string().trim().min(1).max(128).optional(),
    packageName: z.string().trim().min(1).max(512),
    version: z.string().trim().min(1).max(256),
    dependencies: z.array(ResolvedDependencyItemSchema).max(5000),
});

export type StagedDependencyBundle = z.infer<typeof StagedDependencyBundleSchema>;

// =====================================================================================================================
// normalized owner identity of one published package version or immutable OCI manifest digest.
export type ArtifactDependencyOwner = {
    mountPath: string;
    format: ArtifactFormat;
    packageName: string;
    version: string;
    transactionId: string;
};

// =====================================================================================================================
// constructor payload for one persisted row in artifact_dependencies.
export type ArtifactDependencyRowInput = {
    mountPath: string;
    packageName: string;
    packageKey: string;
    version: string;
    versionKey: string;
    transactionId: string;
    dependencyEcosystem: DependencyEcosystem;
    dependencyName: string;
    dependencyKey: string;
    dependencyVersion: string;
    integrity: string | null;
    scope: string | null;
    isDirect: boolean;
};

// =====================================================================================================================
// one persisted resolved dependency edge from a published artifact version to a concrete dependency coordinate.
export class ArtifactDependencyEntity {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // -----------------------------------------------------------------------------------------------------------------
    // default repository name within a package format when repository is omitted on a staged dependency bundle.
    static defaultRepository(format: ArtifactFormat): string {
        const result: string = format === "maven" ? "releases" : "main";
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolve the repository Mount targeted by a StagedDependencyBundle.
    static mountOfBundle(bundle: Pick<StagedDependencyBundle, "format" | "repository">): Mount {
        const repositoryName: string = bundle.repository ?? ArtifactDependencyEntity.defaultRepository(bundle.format);
        const result: Mount = new Mount(bundle.format, repositoryName);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize a package or dependency coordinate for case- and separator-insensitive matching across ecosystems.
    static normalizeCoordinateKey(ecosystemOrFormat: string, rawName: string): string {
        const trimmed: string = rawName.trim();
        let result: string;
        if (ecosystemOrFormat === "pypi") {
            result = trimmed.toLowerCase().replace(/[-_.]+/g, "-");
        }
        else if (ecosystemOrFormat === "maven") {
            result = trimmed.replace("/", ":").toLowerCase();
        }
        else {
            result = trimmed.toLowerCase();
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize a package or dependency display name (converting Maven groupId/artifactId to groupId:artifactId).
    static normalizeDisplayName(ecosystemOrFormat: string, rawName: string): string {
        const trimmed: string = rawName.trim();
        let result: string;
        if (ecosystemOrFormat === "maven") {
            result = trimmed.replace("/", ":");
        }
        else {
            result = trimmed;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize a version or digest key for case- and ecosystem-equivalent lookups (PEP 440, NuGet, SemVer, digests).
    static normalizeVersionKey(rawVersion: string, ecosystemOrFormat: string = ""): string {
        const trimmed: string = rawVersion.trim();
        let result: string = trimmed.toLowerCase();
        if (ecosystemOrFormat === "pypi" && trimmed.length <= 200) {
            const parsed: pep440.Pep440Version | null = pep440.explain(trimmed);
            if (parsed !== null) {
                const normalized: string = parsed.public + (parsed.local ? `+${parsed.local}` : "");
                const releaseNumbers: number[] = [...parsed.release];
                while (releaseNumbers.length > 1 && releaseNumbers[releaseNumbers.length - 1] === 0) {
                    releaseNumbers.pop();
                }
                const prefix: string = `${parsed.epoch ? `${parsed.epoch}!` : ""}${releaseNumbers.join(".")}`;
                result = normalized.replace(/^(?:\d+!)?\d+(?:\.\d+)*/, prefix).toLowerCase();
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stable composite key identifying a StagedDependencyBundle's target artifact within a transaction.
    static bundleTargetKey(bundle: Pick<StagedDependencyBundle, "format" | "repository" | "packageName" | "version">): string {
        const mount: Mount = ArtifactDependencyEntity.mountOfBundle(bundle);
        const packageKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(bundle.format, bundle.packageName);
        const versionKey: string = ArtifactDependencyEntity.normalizeVersionKey(bundle.version, bundle.format);
        const result: string = `${mount.path}\0${packageKey}\0${versionKey}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // atomically replace all resolved dependency rows for one committed artifact version or OCI manifest digest.
    static async replaceForArtifact(
        entityManager: EntityManager,
        owner: ArtifactDependencyOwner,
        items: ResolvedDependencyItem[],
    ): Promise<void> {
        const packageName: string = ArtifactDependencyEntity.normalizeDisplayName(owner.format, owner.packageName);
        const packageKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(owner.format, owner.packageName);
        const versionText: string = owner.version.trim();
        const versionKey: string = ArtifactDependencyEntity.normalizeVersionKey(versionText, owner.format);
        const existing: ArtifactDependencyEntity[] = await entityManager.find(
            ArtifactDependencyEntity,
            {
                mountPath: owner.mountPath,
                packageKey,
                versionKey,
            },
        );
        for (const row of existing) {
            entityManager.remove(row);
        }

        const deduplicated: Map<string, ArtifactDependencyRowInput> = new Map();
        for (const item of items) {
            const dependencyName: string = ArtifactDependencyEntity.normalizeDisplayName(item.ecosystem, item.name);
            const dependencyKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(item.ecosystem, item.name);
            const dependencyVersion: string = item.version.trim();
            const mapKey: string = `${item.ecosystem}\0${dependencyKey}\0${dependencyVersion}`;
            const previous: ArtifactDependencyRowInput | undefined = deduplicated.get(mapKey);
            if (previous === undefined) {
                deduplicated.set(mapKey, {
                    mountPath: owner.mountPath,
                    packageName,
                    packageKey,
                    version: versionText,
                    versionKey,
                    transactionId: owner.transactionId,
                    dependencyEcosystem: item.ecosystem,
                    dependencyName,
                    dependencyKey,
                    dependencyVersion,
                    integrity: item.integrity ?? null,
                    scope: item.scope ?? null,
                    isDirect: item.isDirect,
                });
            }
            else {
                if (item.isDirect) {
                    previous.isDirect = true;
                }
                if (previous.integrity === null && item.integrity !== undefined) {
                    previous.integrity = item.integrity;
                }
                if (previous.scope === null && item.scope !== undefined) {
                    previous.scope = item.scope;
                }
            }
        }

        for (const rowInput of deduplicated.values()) {
            const entity: ArtifactDependencyEntity = new ArtifactDependencyEntity(rowInput);
            entityManager.persist(entity);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list resolved dependencies recorded for one published artifact version or OCI manifest digest.
    static async listForArtifact(
        entityManager: EntityManager,
        mountPath: string,
        format: string,
        packageName: string,
        version: string,
    ): Promise<ArtifactDependencyEntity[]> {
        const packageKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(format, packageName);
        const versionKey: string = ArtifactDependencyEntity.normalizeVersionKey(version, format);
        const result: ArtifactDependencyEntity[] = await entityManager.find(
            ArtifactDependencyEntity,
            {
                mountPath,
                packageKey,
                versionKey,
            },
            {
                orderBy: {
                    isDirect: "desc",
                    dependencyEcosystem: "asc",
                    dependencyName: "asc",
                    dependencyVersion: "asc",
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list published artifacts in PackRat that resolved a dependency on (ecosystem, dependencyName[, version]).
    static async listDependents(
        entityManager: EntityManager,
        ecosystem: DependencyEcosystem,
        dependencyName: string,
        dependencyVersion?: string,
        limit: number = 200,
    ): Promise<ArtifactDependencyEntity[]> {
        const dependencyKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(ecosystem, dependencyName);
        const conditions: {
            dependencyEcosystem: DependencyEcosystem;
            dependencyKey: string;
            dependencyVersion?: string;
        } = {
            dependencyEcosystem: ecosystem,
            dependencyKey,
        };
        if (dependencyVersion !== undefined && dependencyVersion.trim() !== "") {
            conditions.dependencyVersion = dependencyVersion.trim();
        }
        const result: ArtifactDependencyEntity[] = await entityManager.find(
            ArtifactDependencyEntity,
            conditions,
            {
                orderBy: {
                    isDirect: "desc",
                    mountPath: "asc",
                    packageName: "asc",
                    version: "desc",
                },
                limit,
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove recorded dependency edges owned by one deleted artifact version (such as an unused Maven release).
    static async deleteForArtifactVersion(
        entityManager: EntityManager,
        mountPath: string,
        format: string,
        packageName: string,
        version: string,
    ): Promise<void> {
        const packageKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(format, packageName);
        const versionKey: string = ArtifactDependencyEntity.normalizeVersionKey(version, format);
        const rows: ArtifactDependencyEntity[] = await entityManager.find(
            ArtifactDependencyEntity,
            {
                mountPath,
                packageKey,
                versionKey,
            },
        );
        for (const row of rows) {
            entityManager.remove(row);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove recorded dependency edges owned by every version of a deleted package or OCI repository.
    static async deleteForPackage(
        entityManager: EntityManager,
        mountPath: string,
        format: string,
        packageName: string,
    ): Promise<void> {
        const packageKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(format, packageName);
        const rows: ArtifactDependencyEntity[] = await entityManager.find(
            ArtifactDependencyEntity,
            {
                mountPath,
                packageKey,
            },
        );
        for (const row of rows) {
            entityManager.remove(row);
        }
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly id!: number;
    readonly mountPath: string;
    readonly packageName: string;
    readonly packageKey: string;
    readonly version: string;
    readonly versionKey: string;
    readonly transactionId: string;
    readonly dependencyEcosystem: DependencyEcosystem;
    readonly dependencyName: string;
    readonly dependencyKey: string;
    readonly dependencyVersion: string;
    readonly integrity: string | null;
    readonly scope: string | null;
    isDirect: boolean;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(input: ArtifactDependencyRowInput) {
        this.mountPath = input.mountPath;
        this.packageName = input.packageName;
        this.packageKey = input.packageKey;
        this.version = input.version;
        this.versionKey = input.versionKey;
        this.transactionId = input.transactionId;
        this.dependencyEcosystem = input.dependencyEcosystem;
        this.dependencyName = input.dependencyName;
        this.dependencyKey = input.dependencyKey;
        this.dependencyVersion = input.dependencyVersion;
        this.integrity = input.integrity;
        this.scope = input.scope;
        this.isDirect = input.isDirect;
    }
}

// =====================================================================================================================
// relational mapping for exact resolved build dependency edges.
export const ArtifactDependencyEntitySchema: EntitySchema<ArtifactDependencyEntity> =
    new EntitySchema<ArtifactDependencyEntity>({
        class: ArtifactDependencyEntity,
        tableName: "artifact_dependencies",
        properties: {
            id: {
                type: "integer",
                primary: true,
                autoincrement: true,
            },
            mountPath: {
                type: "string",
            },
            packageName: {
                type: "text",
            },
            packageKey: {
                type: "string",
            },
            version: {
                type: "string",
            },
            versionKey: {
                type: "string",
            },
            transactionId: {
                kind: "m:1",
                type: "TransactionEntity",
                mapToPk: true,
                fieldName: "transaction_id",
                deleteRule: "cascade",
            },
            dependencyEcosystem: {
                type: "string",
            },
            dependencyName: {
                type: "text",
            },
            dependencyKey: {
                type: "string",
            },
            dependencyVersion: {
                type: "string",
            },
            integrity: {
                type: "text",
                nullable: true,
            },
            scope: {
                type: "string",
                nullable: true,
            },
            isDirect: {
                type: "boolean",
            },
        },
        indexes: [
            {
                name: "artifact_dependencies_owner_idx",
                properties: ["mountPath", "packageKey", "versionKey"],
            },
            {
                name: "artifact_dependencies_target_idx",
                properties: ["dependencyEcosystem", "dependencyKey", "dependencyVersion"],
            },
            {
                name: "artifact_dependencies_target_pkg_idx",
                properties: ["dependencyEcosystem", "dependencyKey"],
            },
        ],
        uniques: [
            {
                name: "artifact_dependencies_unique_uq",
                properties: [
                    "mountPath",
                    "packageKey",
                    "versionKey",
                    "dependencyEcosystem",
                    "dependencyKey",
                    "dependencyVersion",
                ],
            },
        ],
    });
