// the read-only tools exposed over PackRat's Streamable HTTP MCP endpoint (/mcp): server build info, active
// repositories, cross-ecosystem package search, per-repository package listings, version histories, per-version
// file/checksum/dependency/provenance dossiers, and publish transaction inspection.

import * as path from "node:path";
import type {EntityManager} from "@mikro-orm/sql";
import * as z from "zod";
import type {PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import * as artifactDependencyModule from "@/core/dependencies/artifact-dependency-entity";
import type {
    DependencyEcosystem,
    StagedDependencyBundle,
} from "@/core/dependencies/artifact-dependency-entity";
import {Mount} from "@/core/namespace/mount";
import type {
    FileDownloadCount,
    PackageVersionDownloads,
    RepositoryVersionDownloads,
} from "@/core/stats/download-stats";
import {TransactionError} from "@/core/transactions/transaction";
import type {Transaction, TransactionFile, TransactionSource} from "@/core/transactions/transaction";
import type {HttpModule, ModuleOverview, ModuleOverviewPackage, ModuleOverviewRepository} from "@/http/http-module";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {
    DependencyDossierView,
    DependentArtifactView,
    ResolvedDependencyView,
} from "@/http/pages/dependency-view";
import {ArtifactCatalog} from "@/modules/artifacts/artifact-catalog";
import type {PackageListing} from "@/modules/artifacts/artifact-catalog";
import {ArtifactRepository} from "@/modules/artifacts/artifact-repository";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import type {MavenArtifactCoordinate} from "@/modules/maven/maven-coordinates";
import type {MavenRelease} from "@/modules/maven/maven-release";
import type {MavenReleaseRepository} from "@/modules/maven/persistence/maven-release-repository";
import type {MavenPomDependency} from "@/modules/maven/protocol/maven-pom";
import {NpmModule} from "@/modules/npm/npm-module";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import type {NpmRelease} from "@/modules/npm/npm-release";
import type {NpmManifest} from "@/modules/npm/npm-tarball";
import type {NugetDependencyGroup} from "@/modules/nuget/nuget-manifest";
import {NugetModule} from "@/modules/nuget/nuget-module";
import type {NugetPackage} from "@/modules/nuget/nuget-package";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";
import {OciManifest} from "@/modules/oci/oci-manifest";
import {OciModule} from "@/modules/oci/oci-module";
import type {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import type {OciCatalogTag, OciRepositoryDetails} from "@/modules/oci/persistence/oci-repository";
import type {PypiDistribution} from "@/modules/pypi/model/pypi-distribution";
import {PypiProject} from "@/modules/pypi/model/pypi-project";
import type {PypiRelease} from "@/modules/pypi/model/pypi-release";
import {PypiVersion} from "@/modules/pypi/model/pypi-version";
import {PypiCatalog} from "@/modules/pypi/pypi-catalog";
import {PypiModule} from "@/modules/pypi/pypi-module";
import type {PackRatServer} from "@/server/packrat-server";
import type {ServerVersion} from "@/server/server-version";

// =====================================================================================================================
// one property inside a tool's JSON Schema input specification.
export type McpSchemaProperty = {
    type: "string" | "integer" | "boolean" | "object";
    description: string;
    enum?: readonly string[];
    minimum?: number;
    maximum?: number;
};

// =====================================================================================================================
// the JSON Schema object describing the arguments accepted by an MCP tool.
export type McpToolInputSchema = {
    type: "object";
    properties: Record<string, McpSchemaProperty>;
    required?: readonly string[];
    additionalProperties: false;
};

// =====================================================================================================================
// behavioral hints advertised to MCP clients for each tool.
export type McpToolAnnotations = {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
};

// =====================================================================================================================
// an MCP tool definition returned by tools/list.
export type McpToolDefinition = {
    name: string;
    description: string;
    inputSchema: McpToolInputSchema;
    annotations: McpToolAnnotations;
};

// =====================================================================================================================
// a text block inside an MCP tool call result.
export type McpTextContent = {
    type: "text";
    text: string;
};

// =====================================================================================================================
// the result returned by tools/call for a known tool.
export type McpToolCallResult = {
    content: McpTextContent[];
    isError?: boolean;
};

// =====================================================================================================================
// response shape of get_server_info.
type ServerInfoReport = {
    version: string;
    commit: string | null;
    builtAt: string | null;
    enabledModules: string[];
    repositoryCount: number;
};

// =====================================================================================================================
// one repository entry returned by list_repositories.
type RepositoryItemReport = {
    moduleName: string;
    repositoryName: string;
    mountPath: string;
    label: string;
    endpointPath: string;
    browseUrl: string;
    packageCount: number;
};

// =====================================================================================================================
// response shape of list_repositories.
type RepositoryListReport = {
    repositories: RepositoryItemReport[];
};

// =====================================================================================================================
// one matching package summary returned by search_packages.
type SearchPackageItemReport = {
    moduleName: string;
    mountPath: string;
    packageName: string;
    latestVersion: string;
    summary: string | null;
    browseUrl: string;
    publishedAt: string | null;
    publishedBy: string | null;
    commitOrDigest: string | null;
};

// =====================================================================================================================
// response shape of search_packages.
type SearchPackagesReport = {
    totalMatches: number;
    packages: SearchPackageItemReport[];
};

// =====================================================================================================================
// one package summary inside a single repository returned by list_packages.
type RepositoryPackageItemReport = {
    packageName: string;
    versionCount: number;
    latestVersion: string | null;
    totalDownloads: number;
    publishedAt: string | null;
    summary: string | null;
};

// =====================================================================================================================
// response shape of list_packages.
type RepositoryPackageListReport = {
    mountPath: string;
    moduleName: string;
    totalMatches: number;
    packages: RepositoryPackageItemReport[];
};

// =====================================================================================================================
// one published version row returned by list_package_versions.
type PackageVersionItemReport = {
    version: string;
    publishedAt: string | null;
    publishedBy: string | null;
    transactionId: string | null;
    source: TransactionSource;
    downloadCount: number;
    fileCount: number;
    isWithdrawn?: boolean;
    withdrawalReason?: string | null;
    packaging?: string;
    digest?: string;
    mediaType?: string;
    artifactType?: string | null;
};

// =====================================================================================================================
// response shape of list_package_versions.
type PackageVersionListReport = {
    mountPath: string;
    moduleName: string;
    packageName: string;
    versions: PackageVersionItemReport[];
};

// =====================================================================================================================
// one published file entry inside get_package_version.
type VersionFileReport = {
    fileName: string;
    path: string;
    size: number;
    sha256: string;
    downloadCount: number;
};

// =====================================================================================================================
// one OCI content descriptor inside an OCI manifest dossier.
type OciDescriptorReport = {
    mediaType: string;
    digest: string;
    size: number;
};

// =====================================================================================================================
// format-specific metadata attached to get_package_version.
type VersionMetadataReport =
    | {
        format: "maven";
        groupId: string;
        artifactId: string;
        packaging: string;
        name: string | null;
        description: string | null;
        url: string | null;
        scmUrl: string | null;
        licenses: string[];
        dependencies: MavenPomDependency[];
    }
    | {
        format: "npm";
        description: string | null;
        sha1: string;
        integrity: string;
        manifest: NpmManifest;
    }
    | {
        format: "nuget";
        id: string;
        version: string;
        authors: string | null;
        description: string | null;
        summary: string | null;
        releaseNotes: string | null;
        tags: string | null;
        projectUrl: string | null;
        license: string | null;
        dependencyGroups: NugetDependencyGroup[];
    }
    | {
        format: "pypi";
        summary: string | null;
        requiresPython: string | null;
        license: string | null;
        projectUrl: string | null;
        requiresDist: readonly string[];
        isWithdrawn: boolean;
        withdrawalReason: string | null;
        withdrawnAt: string | null;
        withdrawnBy: string | null;
    }
    | {
        format: "oci";
        digest: string;
        mediaType: string;
        size: number;
        artifactType: string | null;
        subjectDigest: string | null;
        tags: string[];
        annotations: Record<string, string>;
        blobDescriptors: OciDescriptorReport[];
        manifestDescriptors: OciDescriptorReport[];
    }
    | {
        format: "artifacts";
        buildInfo: unknown;
    };

// =====================================================================================================================
// response shape of get_package_version.
type PackageVersionDetailReport = {
    mountPath: string;
    moduleName: string;
    packageName: string;
    version: string;
    publishedAt: string | null;
    publishedBy: string | null;
    transactionId: string | null;
    source: TransactionSource;
    totalDownloads: number;
    files: VersionFileReport[];
    resolvedDependencies: ResolvedDependencyView[];
    usedBy: DependentArtifactView[];
    metadata: VersionMetadataReport;
};

// =====================================================================================================================
// database records loaded for an OCI manifest before reading its blob bytes outside the transaction.
type LoadedOciVersionRecords = {
    manifestEntity: OciManifestEntity;
    pointingTags: string[];
    totalDownloads: number;
    dependencyDossier: DependencyDossierView;
};

// =====================================================================================================================
// response shape of get_transaction.
type TransactionDetailReport = {
    id: string;
    status: string;
    actorLabel: string;
    createdAt: string;
    expiresAt: string;
    committedAt: string | null;
    source: TransactionSource;
    dependencies: StagedDependencyBundle[];
    files: TransactionFile[];
};

// =====================================================================================================================
// response shape of find_dependents.
type FindDependentsReport = {
    ecosystem: DependencyEcosystem;
    packageName: string;
    version: string | null;
    totalMatches: number;
    dependents: DependentArtifactView[];
};

// supported module names across PackRat.
const SUPPORTED_MODULE_NAMES: readonly [string, ...string[]] = [
    "maven",
    "npm",
    "nuget",
    "pypi",
    "oci",
    "artifacts",
];

// default maximum number of items returned by list/search tools when limit is omitted.
const DEFAULT_LIST_LIMIT_COUNT: number = 50;
const MAXIMUM_LIST_LIMIT_COUNT: number = 200;

// shared annotations for every read-only inspection tool on PackRat.
const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
};

// named Zod schema stages for validating incoming MCP tool arguments.
const ModuleNameEnumSchema = z.enum(SUPPORTED_MODULE_NAMES);
const OptionalModuleNameSchema = ModuleNameEnumSchema.optional();
const TrimmedStringSchema: z.ZodString = z.string().trim();
const NonEmptyTextSchema: z.ZodString = TrimmedStringSchema.min(1);
const OptionalQueryTextSchema = TrimmedStringSchema.optional();
const ListLimitNumberSchema: z.ZodNumber = z.number().int().min(1).max(MAXIMUM_LIST_LIMIT_COUNT);
const OptionalListLimitSchema = ListLimitNumberSchema.optional();
const TransactionIdUuidSchema = z.uuid();

// =====================================================================================================================
// empty argument object schema for parameterless tools.
const EmptyArgumentsSchema = z.strictObject({});

// =====================================================================================================================
// arguments accepted by list_repositories.
const ListRepositoriesArgumentsSchema = z.strictObject({
    moduleName: OptionalModuleNameSchema,
});
type ListRepositoriesArguments = z.infer<typeof ListRepositoriesArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by search_packages.
const SearchPackagesArgumentsSchema = z.strictObject({
    query: OptionalQueryTextSchema,
    moduleName: OptionalModuleNameSchema,
    limit: OptionalListLimitSchema,
});
type SearchPackagesArguments = z.infer<typeof SearchPackagesArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by list_packages.
const ListPackagesArgumentsSchema = z.strictObject({
    mountPath: NonEmptyTextSchema,
    query: OptionalQueryTextSchema,
    limit: OptionalListLimitSchema,
});
type ListPackagesArguments = z.infer<typeof ListPackagesArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by list_package_versions.
const ListPackageVersionsArgumentsSchema = z.strictObject({
    mountPath: NonEmptyTextSchema,
    packageName: NonEmptyTextSchema,
});
type ListPackageVersionsArguments = z.infer<typeof ListPackageVersionsArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by get_package_version.
const GetPackageVersionArgumentsSchema = z.strictObject({
    mountPath: NonEmptyTextSchema,
    packageName: NonEmptyTextSchema,
    version: NonEmptyTextSchema,
});
type GetPackageVersionArguments = z.infer<typeof GetPackageVersionArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by get_transaction.
const GetTransactionArgumentsSchema = z.strictObject({
    transactionId: TransactionIdUuidSchema,
});
type GetTransactionArguments = z.infer<typeof GetTransactionArgumentsSchema>;

// =====================================================================================================================
// arguments accepted by find_dependents.
const FindDependentsArgumentsSchema = z.strictObject({
    ecosystem: z.enum(artifactDependencyModule.DEPENDENCY_ECOSYSTEMS),
    packageName: NonEmptyTextSchema,
    version: OptionalQueryTextSchema,
    limit: OptionalListLimitSchema,
});
type FindDependentsArguments = z.infer<typeof FindDependentsArgumentsSchema>;

// =====================================================================================================================
// the catalog of read-only MCP tools advertised by PackRat's /mcp endpoint.
export class McpTools {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly DEFINITIONS: readonly McpToolDefinition[] = [
        {
            name: "get_server_info",
            description:
                "Report this PackRat server's stamped build version, commit, build timestamp, enabled package "
                + "modules, and active repository count.",
            inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "list_repositories",
            description:
                "List every active repository mount on this PackRat server with its client protocol endpoint path, "
                + "browser URL, and published package count.",
            inputSchema: {
                type: "object",
                properties: {
                    moduleName: {
                        type: "string",
                        description: "Optional package format filter.",
                        enum: SUPPORTED_MODULE_NAMES,
                    },
                },
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "search_packages",
            description:
                "Search published packages across all enabled formats (or one format), matching query words against "
                + "package coordinates, latest versions, repository mounts, and summaries.",
            inputSchema: {
                type: "object",
                properties: {
                    query: {
                        type: "string",
                        description: "Optional search words; omit or pass empty text to list the most recent packages.",
                    },
                    moduleName: {
                        type: "string",
                        description: "Optional package format filter.",
                        enum: SUPPORTED_MODULE_NAMES,
                    },
                    limit: {
                        type: "integer",
                        description: "Maximum number of packages to return (1 to 200, default 50).",
                        minimum: 1,
                        maximum: MAXIMUM_LIST_LIMIT_COUNT,
                    },
                },
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "list_packages",
            description:
                "List published packages inside one repository mount (such as /maven/releases, /npm/main, "
                + "/nuget/main, /pypi/main, /oci/main, or /artifacts/main) with version counts and download totals.",
            inputSchema: {
                type: "object",
                properties: {
                    mountPath: {
                        type: "string",
                        description:
                            "Repository mount path (for example /maven/releases, /npm/main, /nuget/main, /pypi/main, "
                            + "/oci/main, or /artifacts/main).",
                    },
                    query: {
                        type: "string",
                        description: "Optional case-insensitive substring filter on package name or summary.",
                    },
                    limit: {
                        type: "integer",
                        description: "Maximum number of packages to return (1 to 200, default 50).",
                        minimum: 1,
                        maximum: MAXIMUM_LIST_LIMIT_COUNT,
                    },
                },
                required: ["mountPath"],
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "list_package_versions",
            description:
                "List every published version (or OCI tags and manifests) of one package in a repository, including "
                + "publication time, publisher, transaction ID, GitHub provenance, and download counts.",
            inputSchema: {
                type: "object",
                properties: {
                    mountPath: {
                        type: "string",
                        description: "Repository mount path (for example /maven/releases or /oci/main).",
                    },
                    packageName: {
                        type: "string",
                        description:
                            "Package identifier (for Maven use groupId:artifactId or groupId/artifactId; for npm "
                            + "include @scope/name when scoped; for OCI pass the repository name).",
                    },
                },
                required: ["mountPath", "packageName"],
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "get_package_version",
            description:
                "Inspect one published package version in detail: files, byte sizes, SHA-256 checksums, download "
                + "counts, GitHub build provenance, exact resolved build dependencies, reverse dependents (usedBy), "
                + "and format-specific manifest metadata.",
            inputSchema: {
                type: "object",
                properties: {
                    mountPath: {
                        type: "string",
                        description: "Repository mount path (for example /maven/releases or /npm/main).",
                    },
                    packageName: {
                        type: "string",
                        description:
                            "Package identifier (for Maven use groupId:artifactId or groupId/artifactId; for OCI pass "
                            + "the repository name).",
                    },
                    version: {
                        type: "string",
                        description: "Exact version string (or an OCI tag name or sha256:... manifest digest).",
                    },
                },
                required: ["mountPath", "packageName", "version"],
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "find_dependents",
            description:
                "Find every published package version and OCI container image in PackRat whose resolved build "
                + "dependencies include a given package coordinate (optionally pinned to one exact version).",
            inputSchema: {
                type: "object",
                properties: {
                    ecosystem: {
                        type: "string",
                        description: "Dependency ecosystem.",
                        enum: artifactDependencyModule.DEPENDENCY_ECOSYSTEMS,
                    },
                    packageName: {
                        type: "string",
                        description:
                            "Dependency coordinate (for example @quantgebra/workdog-http, pydantic, Newtonsoft.Json, "
                            + "or org.slf4j:slf4j-api).",
                    },
                    version: {
                        type: "string",
                        description: "Optional exact dependency version filter; omit to match all versions.",
                    },
                    limit: {
                        type: "integer",
                        description: "Maximum number of dependents to return (1 to 200, default 50).",
                        minimum: 1,
                        maximum: MAXIMUM_LIST_LIMIT_COUNT,
                    },
                },
                required: ["ecosystem", "packageName"],
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
        {
            name: "get_transaction",
            description:
                "Inspect a publish transaction by UUID, returning its status, actor label, timestamps, GitHub source "
                + "provenance, staged resolved dependency bundles, and staged or committed file entries.",
            inputSchema: {
                type: "object",
                properties: {
                    transactionId: {
                        type: "string",
                        description: "UUID of the publish transaction.",
                    },
                },
                required: ["transactionId"],
                additionalProperties: false,
            },
            annotations: READ_ONLY_ANNOTATIONS,
        },
    ];

    // -----------------------------------------------------------------------------------------------------------------
    // formats a structured value as a successful JSON text tool result.
    private static jsonResult(value: unknown): McpToolCallResult {
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(value, null, 2),
                },
            ],
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // formats a domain or argument failure as an actionable MCP tool error result.
    private static errorResult(message: string): McpToolCallResult {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: message,
                },
            ],
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parses a repository mount path (accepting /v2 and /v2/ as convenient aliases for /oci/main).
    private static parseMountPath(rawMountPath: string): Mount | null {
        let result: Mount | null = null;
        const trimmed: string = rawMountPath.trim().replace(/\/+$/, "");

        if (trimmed === "/v2") {
            result = OciModule.mount;
        }
        else {
            const segments: string[] = trimmed.split("/");
            const hasTwoSegments: boolean = segments.length === 3 && segments[0] === "";

            if (hasTwoSegments) {
                const moduleSegment: string = segments[1];
                const repositorySegment: string = segments[2];
                const areSegmentsValid: boolean = Mount.isValidSegment(moduleSegment)
                    && Mount.isValidSegment(repositorySegment);

                if (areSegmentsValid) {
                    result = new Mount(moduleSegment, repositorySegment);
                }
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parses a Maven package name written either as groupId:artifactId or groupId/artifactId.
    private static parseMavenArtifact(rawPackageName: string): MavenArtifactCoordinate | null {
        let result: MavenArtifactCoordinate | null = null;
        const normalized: string = rawPackageName.trim().replace(":", "/");
        const parts: string[] = normalized.split("/");

        if (parts.length === 2) {
            const groupId: string = parts[0];
            const artifactId: string = parts[1];
            const isValidCoordinate: boolean = MavenCoordinates.isValidGroupId(groupId)
                && MavenCoordinates.isValidPart(artifactId);

            if (isValidCoordinate) {
                result = {
                    groupId,
                    artifactId,
                };
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // formats a Date as an ISO string, returning null for the epoch placeholder Date(0).
    private static isoOrNull(date: Date): string | null {
        const isKnownDate: boolean = !Number.isNaN(date.getTime()) && date.getTime() > 0;
        const result: string | null = isKnownDate ? date.toISOString() : null;

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a package overview item matches every whitespace-separated word in a query.
    private static doesOverviewMatch(item: ModuleOverviewPackage, query: string): boolean {
        const words: string[] = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
        const haystack: string = [
            item.name,
            item.version,
            item.mountLabel,
            item.summary ?? "",
        ].join(" ").toLowerCase();
        const result: boolean = words.every((word) => haystack.includes(word));

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a repository package row matches an optional case-insensitive substring query.
    private static doesPackageRowMatch(item: RepositoryPackageItemReport, query: string): boolean {
        let result: boolean = true;
        const needle: string = query.trim().toLowerCase();

        if (needle !== "") {
            const haystack: string = `${item.packageName} ${item.summary ?? ""}`.toLowerCase();
            result = haystack.includes(needle);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds a Map of packageName -> total download count across all versions from repository download rows.
    private static packageTotalsFromRepositoryCounts(counts: RepositoryVersionDownloads[]): Map<string, number> {
        const result: Map<string, number> = new Map();

        for (const entry of counts) {
            const key: string = entry.packageName.toLowerCase();
            result.set(key, (result.get(key) ?? 0) + entry.downloadCount);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds a Map of version -> PackageVersionDownloads from per-package download rows.
    private static downloadsByVersion(counts: PackageVersionDownloads[]): Map<string, PackageVersionDownloads> {
        const result: Map<string, PackageVersionDownloads> = new Map();

        for (const entry of counts) {
            result.set(entry.version, entry);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // looks up a single file's download total inside a PackageVersionDownloads summary.
    private static fileDownloadCountOf(
        versionDownloads: PackageVersionDownloads | undefined,
        fileName: string,
    ): number {
        let result: number = 0;

        if (versionDownloads !== undefined) {
            const matchingFile: FileDownloadCount | undefined = versionDownloads.files.find(
                (item) => item.fileName === fileName,
            );

            if (matchingFile !== undefined) {
                result = matchingFile.downloadCount;
            }
        }

        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the PackRat server whose modules, catalog, download stats, and transactions the tools inspect.
    private readonly packRatServer: PackRatServer;
    // the enabled HTTP module adapters providing repository and cross-ecosystem overview summaries.
    private readonly httpModules: readonly HttpModule[];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(packRatServer: PackRatServer, httpModules: readonly HttpModule[]) {
        this.packRatServer = packRatServer;
        this.httpModules = httpModules;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // every tool definition advertised by tools/list.
    definitions(): McpToolDefinition[] {
        const result: McpToolDefinition[] = [...McpTools.DEFINITIONS];
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // executes a named tool on the request's entity manager; returns null when toolName is not a registered tool.
    async callTool(
        requestEntityManager: EntityManager,
        toolName: string,
        rawArguments: unknown,
    ): Promise<McpToolCallResult | null> {
        let result: McpToolCallResult | null = null;
        const normalizedArguments: unknown = rawArguments ?? {};

        try {
            if (toolName === "get_server_info") {
                EmptyArgumentsSchema.parse(normalizedArguments);
                result = McpTools.jsonResult(this.serverInfo());
            }
            else if (toolName === "list_repositories") {
                result = await this.listRepositories(
                    requestEntityManager,
                    ListRepositoriesArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "search_packages") {
                result = await this.searchPackages(
                    requestEntityManager,
                    SearchPackagesArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "list_packages") {
                result = await this.listPackages(
                    requestEntityManager,
                    ListPackagesArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "list_package_versions") {
                result = await this.listPackageVersions(
                    requestEntityManager,
                    ListPackageVersionsArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "get_package_version") {
                result = await this.getPackageVersion(
                    requestEntityManager,
                    GetPackageVersionArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "find_dependents") {
                result = await this.findDependents(
                    requestEntityManager,
                    FindDependentsArgumentsSchema.parse(normalizedArguments),
                );
            }
            else if (toolName === "get_transaction") {
                result = await this.getTransaction(
                    requestEntityManager,
                    GetTransactionArgumentsSchema.parse(normalizedArguments),
                );
            }
        }
        catch (error: unknown) {
            result = this.translateError(error);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the server build and enabled-module summary for get_server_info.
    private serverInfo(): ServerInfoReport {
        const serverVersion: ServerVersion = this.packRatServer.serverConfig.core.serverVersion;
        const enabledModules: string[] = [...this.packRatServer.enabledModuleNames()];
        const mounts: Mount[] = this.packRatServer.mounts();
        const result: ServerInfoReport = {
            version: serverVersion.version,
            commit: serverVersion.shortCommit(),
            builtAt: serverVersion.builtAt,
            enabledModules,
            repositoryCount: mounts.length,
        };

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists active repository mounts with their protocol endpoints and package counts in one transaction.
    private async listRepositories(
        requestEntityManager: EntityManager,
        args: ListRepositoriesArguments,
    ): Promise<McpToolCallResult> {
        const overviews: ModuleOverview[] = await requestEntityManager.transactional(
            (entityManager: EntityManager) => this.collectOverviews(entityManager),
        );
        const allRepositories: ModuleOverviewRepository[] = overviews.flatMap((overview) => overview.repositories);
        const activeMounts: Mount[] = this.packRatServer.mounts();
        const repositories: RepositoryItemReport[] = [];

        for (const overviewRepository of allRepositories) {
            const doesMatchFilter: boolean = args.moduleName === undefined
                || overviewRepository.moduleName === args.moduleName;

            if (doesMatchFilter) {
                const matchingMount: Mount | undefined = activeMounts.find((mount) =>
                    this.doesRepositoryMatchMount(overviewRepository, mount),
                );
                const repositoryName: string = matchingMount?.repositoryName ?? "main";
                const mountPath: string = matchingMount?.path ?? `/${overviewRepository.moduleName}/${repositoryName}`;

                repositories.push({
                    moduleName: overviewRepository.moduleName,
                    repositoryName,
                    mountPath,
                    label: overviewRepository.label,
                    endpointPath: overviewRepository.endpointPath,
                    browseUrl: overviewRepository.browseUrl,
                    packageCount: overviewRepository.packageCount,
                });
            }
        }

        const report: RepositoryListReport = {
            repositories,
        };
        const result: McpToolCallResult = McpTools.jsonResult(report);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // matches a ModuleOverviewRepository back to its canonical namespace Mount.
    private doesRepositoryMatchMount(repository: ModuleOverviewRepository, mount: Mount): boolean {
        let result: boolean = false;

        if (repository.moduleName === mount.moduleName) {
            if (mount.moduleName === "maven") {
                result = repository.endpointPath === mount.path;
            }
            else {
                result = true;
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // collects browser overview summaries sequentially inside the caller's database transaction.
    private async collectOverviews(entityManager: EntityManager): Promise<ModuleOverview[]> {
        const result: ModuleOverview[] = [];

        for (const httpModule of this.httpModules) {
            if (httpModule.browserOverview !== undefined) {
                result.push(await httpModule.browserOverview(entityManager));
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // searches published packages across enabled modules in one database transaction.
    private async searchPackages(
        requestEntityManager: EntityManager,
        args: SearchPackagesArguments,
    ): Promise<McpToolCallResult> {
        const overviews: ModuleOverview[] = await requestEntityManager.transactional(
            (entityManager: EntityManager) => this.collectOverviews(entityManager),
        );
        const allPackages: ModuleOverviewPackage[] = overviews.flatMap((overview) => overview.packages);
        const moduleFiltered: ModuleOverviewPackage[] = allPackages.filter(
            (item) => args.moduleName === undefined || item.moduleName === args.moduleName,
        );
        const queryText: string = args.query ?? "";
        const queryFiltered: ModuleOverviewPackage[] = queryText.length > 0
            ? moduleFiltered.filter((item) => McpTools.doesOverviewMatch(item, queryText))
            : moduleFiltered;
        const sortedPackages: ModuleOverviewPackage[] = queryFiltered
            .slice()
            .sort((left, right) =>
                right.publishedAt.getTime() - left.publishedAt.getTime() || left.name.localeCompare(right.name),
            );
        const limit: number = args.limit ?? DEFAULT_LIST_LIMIT_COUNT;
        const pageSlice: ModuleOverviewPackage[] = sortedPackages.slice(0, limit);
        const items: SearchPackageItemReport[] = pageSlice.map((item) => ({
            moduleName: item.moduleName,
            mountPath: `/${item.mountLabel}`,
            packageName: item.name,
            latestVersion: item.version,
            summary: item.summary,
            browseUrl: item.url,
            publishedAt: McpTools.isoOrNull(item.publishedAt),
            publishedBy: item.publishedBy,
            commitOrDigest: item.commitSha,
        }));
        const report: SearchPackagesReport = {
            totalMatches: sortedPackages.length,
            packages: items,
        };
        const result: McpToolCallResult = McpTools.jsonResult(report);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verifies that a mount path is syntactically valid and currently served by an enabled module.
    private resolveServedMount(rawMountPath: string): Mount | null {
        let result: Mount | null = null;
        const parsed: Mount | null = McpTools.parseMountPath(rawMountPath);

        if (parsed !== null) {
            const isServed: boolean = this.packRatServer.mounts().some((mount) => mount.path === parsed.path);

            if (isServed) {
                result = parsed;
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists published packages in a single repository mount with version counts and total downloads.
    private async listPackages(
        requestEntityManager: EntityManager,
        args: ListPackagesArguments,
    ): Promise<McpToolCallResult> {
        let result: McpToolCallResult;
        const mount: Mount | null = this.resolveServedMount(args.mountPath);

        if (mount !== null) {
            const allRows: RepositoryPackageItemReport[] = await requestEntityManager.transactional(
                (entityManager: EntityManager) => this.loadRepositoryPackages(entityManager, mount),
            );
            const queryText: string = args.query ?? "";
            const matchingRows: RepositoryPackageItemReport[] = allRows.filter(
                (row) => McpTools.doesPackageRowMatch(row, queryText),
            );
            const limit: number = args.limit ?? DEFAULT_LIST_LIMIT_COUNT;
            const limitedRows: RepositoryPackageItemReport[] = matchingRows.slice(0, limit);
            const report: RepositoryPackageListReport = {
                mountPath: mount.path,
                moduleName: mount.moduleName,
                totalMatches: matchingRows.length,
                packages: limitedRows,
            };
            result = McpTools.jsonResult(report);
        }
        else {
            result = McpTools.errorResult(`Unknown or disabled repository mount "${args.mountPath}".`);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // reads every package summary in one served mount inside the caller's transaction.
    private async loadRepositoryPackages(
        entityManager: EntityManager,
        mount: Mount,
    ): Promise<RepositoryPackageItemReport[]> {
        let result: RepositoryPackageItemReport[] = [];
        const repositoryCounts: RepositoryVersionDownloads[] = await this.packRatServer.downloadStats.countsForRepository(
            entityManager,
            mount,
        );
        const downloadsByLowerName: Map<string, number> = McpTools.packageTotalsFromRepositoryCounts(repositoryCounts);

        if (mount.moduleName === "maven" && this.packRatServer.maven !== null) {
            const releaseRepository: MavenReleaseRepository | null = this.packRatServer.maven.releases(
                mount.repositoryName,
            );

            if (releaseRepository !== null) {
                const releases: MavenRelease[] = await releaseRepository.allReleases(entityManager);
                const grouped: Map<string, MavenRelease[]> = new Map();

                for (const release of releases) {
                    const coordinate: string = `${release.groupId}:${release.artifactId}`;
                    const existing: MavenRelease[] | undefined = grouped.get(coordinate);

                    if (existing !== undefined) {
                        existing.push(release);
                    }
                    else {
                        grouped.set(coordinate, [release]);
                    }
                }

                for (const [coordinate, packageReleases] of grouped.entries()) {
                    const latest: MavenRelease = packageReleases[packageReleases.length - 1];
                    result.push({
                        packageName: coordinate,
                        versionCount: packageReleases.length,
                        latestVersion: latest.version,
                        totalDownloads: downloadsByLowerName.get(coordinate.toLowerCase()) ?? 0,
                        publishedAt: latest.createdAt,
                        summary: latest.description ?? null,
                    });
                }
            }
        }
        else if (mount.moduleName === "npm" && this.packRatServer.npm !== null) {
            const names: string[] = await this.packRatServer.npm.npmRepository.packageNames(entityManager);
            const parsedNames: NpmPackageName[] = names
                .map((name) => NpmPackageName.parse(name))
                .filter((parsed): parsed is NpmPackageName => parsed !== null);
            const releasesByPackage: Map<string, NpmRelease[]> = await this.packRatServer.npm.npmRepository.releasesByPackage(
                entityManager,
                parsedNames,
            );

            for (const parsedName of parsedNames) {
                const releases: NpmRelease[] = releasesByPackage.get(parsedName.fullName) ?? [];

                if (releases.length > 0) {
                    const latest: NpmRelease = releases[releases.length - 1];
                    result.push({
                        packageName: parsedName.fullName,
                        versionCount: releases.length,
                        latestVersion: latest.version.text,
                        totalDownloads: downloadsByLowerName.get(parsedName.fullName.toLowerCase()) ?? 0,
                        publishedAt: latest.published.publishedAt.toISOString(),
                        summary: latest.manifest.description ?? null,
                    });
                }
            }
        }
        else if (mount.moduleName === "nuget" && this.packRatServer.nuget !== null) {
            const allPackages: NugetPackage[] = await this.packRatServer.nuget.nugetRepository.list(entityManager);
            const grouped: Map<string, NugetPackage[]> = new Map();

            for (const pkg of allPackages) {
                const existing: NugetPackage[] | undefined = grouped.get(pkg.key);

                if (existing !== undefined) {
                    existing.push(pkg);
                }
                else {
                    grouped.set(pkg.key, [pkg]);
                }
            }

            for (const versions of grouped.values()) {
                const latest: NugetPackage = versions[versions.length - 1];
                result.push({
                    packageName: latest.manifest.id,
                    versionCount: versions.length,
                    latestVersion: latest.manifest.version,
                    totalDownloads: downloadsByLowerName.get(latest.manifest.id.toLowerCase()) ?? 0,
                    publishedAt: latest.publishedAt || null,
                    summary: latest.manifest.description ?? latest.manifest.summary ?? null,
                });
            }
        }
        else if (mount.moduleName === "pypi" && this.packRatServer.pypi !== null) {
            const pypiCatalog: PypiCatalog = new PypiCatalog(this.packRatServer.pypi.pypiRepository);
            const projects: PypiProject[] = await this.packRatServer.pypi.pypiRepository.projects(entityManager);
            const releasesByProject: Map<string, PypiRelease[]> = await pypiCatalog.releasesByProject(
                entityManager,
                projects,
            );

            for (const project of projects) {
                const releases: PypiRelease[] = releasesByProject.get(project.normalizedName) ?? [];

                if (releases.length > 0) {
                    const newest: PypiRelease = releases[0];
                    const firstFile: PypiDistribution = newest.files[0];
                    result.push({
                        packageName: firstFile.metadata.project.name,
                        versionCount: releases.length,
                        latestVersion: newest.version.value,
                        totalDownloads: downloadsByLowerName.get(project.normalizedName.toLowerCase()) ?? 0,
                        publishedAt: firstFile.uploadedAt || null,
                        summary: firstFile.metadata.summary || null,
                    });
                }
            }
        }
        else if (mount.moduleName === "oci" && this.packRatServer.oci !== null) {
            const catalog: OciRepositoryDetails[] = await this.packRatServer.oci.ociRepository.catalog(entityManager);

            for (const repository of catalog) {
                const tagsByRecency: OciCatalogTag[] = repository.tags
                    .slice()
                    .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
                const latestTag: OciCatalogTag | undefined = tagsByRecency[0];
                const latestManifest: OciManifestEntity | undefined = repository.manifests[repository.manifests.length - 1];
                const chosenManifest: OciManifestEntity | undefined = latestTag?.manifest ?? latestManifest;
                const annotations: Record<string, string> = chosenManifest?.annotations() ?? {};
                const publishedAtDate: Date | null = latestTag?.updatedAt ?? latestManifest?.createdAt ?? null;

                result.push({
                    packageName: repository.repositoryName,
                    versionCount: repository.tags.length > 0 ? repository.tags.length : repository.manifests.length,
                    latestVersion: latestTag?.name ?? latestManifest?.digest ?? null,
                    totalDownloads: downloadsByLowerName.get(repository.repositoryName.toLowerCase()) ?? 0,
                    publishedAt: publishedAtDate !== null ? McpTools.isoOrNull(publishedAtDate) : null,
                    summary: annotations["org.opencontainers.image.description"] ?? null,
                });
            }
        }
        else if (mount.moduleName === "artifacts" && this.packRatServer.artifacts !== null) {
            const artifactRepository: ArtifactRepository = this.packRatServer.artifacts.artifactRepository;
            const artifactCatalog: ArtifactCatalog = this.packRatServer.artifacts.artifactCatalog;
            const listing: PackageListing = await artifactCatalog.listPackages(entityManager);
            const versionsByPackage: Map<string, PublishedVersion[]> = await artifactRepository.versionsByPackage(
                entityManager,
                listing.packageNames,
            );

            for (const packageName of listing.packageNames) {
                const versions: PublishedVersion[] = versionsByPackage.get(packageName) ?? [];
                const latest: PublishedVersion | undefined = versions[versions.length - 1];
                result.push({
                    packageName,
                    versionCount: versions.length,
                    latestVersion: latest?.version ?? null,
                    totalDownloads: downloadsByLowerName.get(packageName.toLowerCase()) ?? 0,
                    publishedAt: latest !== undefined ? latest.publishedAt.toISOString() : null,
                    summary: listing.packageRepos[packageName] ?? null,
                });
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // lists every published version of one package inside a repository mount.
    private async listPackageVersions(
        requestEntityManager: EntityManager,
        args: ListPackageVersionsArguments,
    ): Promise<McpToolCallResult> {
        let result: McpToolCallResult;
        const mount: Mount | null = this.resolveServedMount(args.mountPath);

        if (mount !== null) {
            const report: PackageVersionListReport | null = await requestEntityManager.transactional(
                (entityManager: EntityManager) => this.loadPackageVersions(entityManager, mount, args.packageName),
            );

            if (report !== null) {
                result = McpTools.jsonResult(report);
            }
            else {
                result = McpTools.errorResult(
                    `Package "${args.packageName}" was not found in repository "${mount.path}".`,
                );
            }
        }
        else {
            result = McpTools.errorResult(`Unknown or disabled repository mount "${args.mountPath}".`);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // loads version rows and download counts for one package inside the caller's database transaction.
    private async loadPackageVersions(
        entityManager: EntityManager,
        mount: Mount,
        rawPackageName: string,
    ): Promise<PackageVersionListReport | null> {
        let result: PackageVersionListReport | null = null;

        if (mount.moduleName === "maven" && this.packRatServer.maven !== null) {
            const artifact: MavenArtifactCoordinate | null = McpTools.parseMavenArtifact(rawPackageName);
            const releaseRepository: MavenReleaseRepository | null = this.packRatServer.maven.releases(
                mount.repositoryName,
            );

            if (artifact !== null && releaseRepository !== null) {
                const releases: MavenRelease[] = await releaseRepository.releases(entityManager, artifact);

                if (releases.length > 0) {
                    const coordinate: string = `${artifact.groupId}:${artifact.artifactId}`;
                    const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                        entityManager,
                        mount,
                        coordinate,
                    );
                    const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                    const newestFirst: MavenRelease[] = releases.slice().reverse();
                    const versions: PackageVersionItemReport[] = newestFirst.map((release) => ({
                        version: release.version,
                        publishedAt: release.createdAt,
                        publishedBy: release.createdBy || null,
                        transactionId: release.transactionId,
                        source: {
                            ...(release.githubRepo ? {githubRepo: release.githubRepo} : {}),
                            ...(release.githubCommit ? {githubCommit: release.githubCommit} : {}),
                            ...(release.buildUrl ? {buildUrl: release.buildUrl} : {}),
                            ...(release.buildLabel ? {buildLabel: release.buildLabel} : {}),
                        },
                        downloadCount: countsByVersion.get(release.version)?.downloadCount ?? 0,
                        fileCount: release.files.length,
                        packaging: release.packaging,
                    }));

                    result = {
                        mountPath: mount.path,
                        moduleName: mount.moduleName,
                        packageName: coordinate,
                        versions,
                    };
                }
            }
        }
        else if (mount.moduleName === "npm" && this.packRatServer.npm !== null) {
            const parsedName: NpmPackageName | null = NpmPackageName.parse(rawPackageName.trim());

            if (parsedName !== null) {
                const releases: NpmRelease[] = await this.packRatServer.npm.npmRepository.releases(
                    entityManager,
                    parsedName,
                );

                if (releases.length > 0) {
                    const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                        entityManager,
                        NpmModule.mount,
                        parsedName.fullName,
                    );
                    const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                    const newestFirst: NpmRelease[] = releases.slice().reverse();
                    const versions: PackageVersionItemReport[] = newestFirst.map((release) => ({
                        version: release.version.text,
                        publishedAt: release.published.publishedAt.toISOString(),
                        publishedBy: release.published.publishedBy || null,
                        transactionId: release.published.transactionId,
                        source: release.effectiveSource(),
                        downloadCount: countsByVersion.get(release.version.text)?.downloadCount ?? 0,
                        fileCount: 1,
                    }));

                    result = {
                        mountPath: mount.path,
                        moduleName: mount.moduleName,
                        packageName: parsedName.fullName,
                        versions,
                    };
                }
            }
        }
        else if (mount.moduleName === "nuget" && this.packRatServer.nuget !== null) {
            const packages: NugetPackage[] = await this.packRatServer.nuget.nugetRepository.versions(
                entityManager,
                rawPackageName.trim(),
            );

            if (packages.length > 0) {
                const canonicalId: string = packages[packages.length - 1].manifest.id;
                const catalogVersions: PublishedVersion[] = await this.packRatServer.catalogReader.versions(
                    entityManager,
                    NugetModule.mount,
                    canonicalId.toLowerCase(),
                );
                const catalogByKey: Map<string, PublishedVersion> = new Map(
                    catalogVersions.map((entry) => [entry.version, entry]),
                );
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    NugetModule.mount,
                    canonicalId,
                );
                const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                const newestFirst: NugetPackage[] = packages.slice().reverse();
                const versions: PackageVersionItemReport[] = newestFirst.map((pkg) => {
                    const catalogEntry: PublishedVersion | undefined = catalogByKey.get(pkg.versionKey);
                    const result: PackageVersionItemReport = {
                        version: pkg.manifest.version,
                        publishedAt: pkg.publishedAt || null,
                        publishedBy: catalogEntry?.publishedBy || null,
                        transactionId: catalogEntry?.transactionId ?? null,
                        source: catalogEntry?.source ?? {},
                        downloadCount: countsByVersion.get(pkg.manifest.version)?.downloadCount ?? 0,
                        fileCount: 1,
                    };
                    return result;
                });

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: canonicalId,
                    versions,
                };
            }
        }
        else if (mount.moduleName === "pypi" && this.packRatServer.pypi !== null) {
            const project: PypiProject = new PypiProject(rawPackageName.trim());
            const pypiCatalog: PypiCatalog = new PypiCatalog(this.packRatServer.pypi.pypiRepository);
            const releases: PypiRelease[] = await pypiCatalog.releases(entityManager, project);

            if (releases.length > 0) {
                const displayProjectName: string = releases[0].files[0].metadata.project.name;
                const catalogVersions: PublishedVersion[] = await this.packRatServer.catalogReader.versions(
                    entityManager,
                    PypiModule.mount,
                    project.normalizedName,
                );
                const catalogByKey: Map<string, PublishedVersion> = new Map(
                    catalogVersions.map((entry) => [entry.version, entry]),
                );
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    PypiModule.mount,
                    project.normalizedName,
                );
                const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                const versions: PackageVersionItemReport[] = releases.map((release) => {
                    const catalogEntry: PublishedVersion | undefined = catalogByKey.get(release.version.key);
                    const firstFile: PypiDistribution = release.files[0];
                    const result: PackageVersionItemReport = {
                        version: release.version.value,
                        publishedAt: firstFile.uploadedAt || null,
                        publishedBy: catalogEntry?.publishedBy || firstFile.uploadedBy || null,
                        transactionId: catalogEntry?.transactionId ?? null,
                        source: catalogEntry?.source ?? {},
                        downloadCount:
                            countsByVersion.get(release.version.value)?.downloadCount
                            ?? countsByVersion.get(release.version.key)?.downloadCount
                            ?? 0,
                        fileCount: release.files.length,
                        isWithdrawn: release.withdrawal !== null,
                        withdrawalReason: release.withdrawal?.reason ?? null,
                    };
                    return result;
                });

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: displayProjectName,
                    versions,
                };
            }
        }
        else if (mount.moduleName === "oci" && this.packRatServer.oci !== null) {
            const repositoryName: string = rawPackageName.trim();
            const catalog: OciRepositoryDetails[] = await this.packRatServer.oci.ociRepository.catalog(
                entityManager,
                repositoryName,
            );

            if (catalog.length > 0) {
                const details: OciRepositoryDetails = catalog[0];
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    OciModule.mount,
                    repositoryName,
                );
                const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                const taggedDigests: Set<string> = new Set(details.tags.map((tag) => tag.manifest.digest));
                const sortedTags: OciCatalogTag[] = details.tags
                    .slice()
                    .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
                const versions: PackageVersionItemReport[] = [];

                for (const tag of sortedTags) {
                    const tagSource: TransactionSource =
                        await this.packRatServer.oci.ociRepository.effectiveSource(tag.manifest);
                    versions.push({
                        version: tag.name,
                        publishedAt: tag.updatedAt.toISOString(),
                        publishedBy: null,
                        transactionId: null,
                        source: tagSource,
                        downloadCount: countsByVersion.get(tag.name)?.downloadCount ?? 0,
                        fileCount: 1,
                        digest: tag.manifest.digest,
                        mediaType: tag.manifest.mediaType,
                        artifactType: tag.manifest.artifactType,
                    });
                }

                for (const manifest of details.manifests) {
                    if (!taggedDigests.has(manifest.digest)) {
                        const manifestSource: TransactionSource =
                            await this.packRatServer.oci.ociRepository.effectiveSource(manifest);
                        versions.push({
                            version: manifest.digest,
                            publishedAt: manifest.createdAt.toISOString(),
                            publishedBy: null,
                            transactionId: null,
                            source: manifestSource,
                            downloadCount: countsByVersion.get(manifest.digest)?.downloadCount ?? 0,
                            fileCount: 1,
                            digest: manifest.digest,
                            mediaType: manifest.mediaType,
                            artifactType: manifest.artifactType,
                        });
                    }
                }

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: repositoryName,
                    versions,
                };
            }
        }
        else if (mount.moduleName === "artifacts" && this.packRatServer.artifacts !== null) {
            const packageName: string = rawPackageName.trim();
            const versionsByPackage: Map<string, PublishedVersion[]> =
                await this.packRatServer.artifacts.artifactRepository.versionsByPackage(entityManager, [packageName]);
            const publishedVersions: PublishedVersion[] = versionsByPackage.get(packageName) ?? [];

            if (publishedVersions.length > 0) {
                const filesByVersion: Map<string, PublishedFile[]> = await this.packRatServer.catalogReader.filesByVersion(
                    entityManager,
                    publishedVersions,
                );
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    ArtifactsModule.mount,
                    packageName,
                );
                const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                const newestFirst: PublishedVersion[] = publishedVersions.slice().reverse();
                const versions: PackageVersionItemReport[] = newestFirst.map((entry) => {
                    const allFiles: PublishedFile[] = filesByVersion.get(entry.id) ?? [];
                    const artifactFiles: PublishedFile[] = allFiles.filter(
                        (file) => path.posix.basename(file.path) !== ArtifactRepository.buildInfoName,
                    );
                    const result: PackageVersionItemReport = {
                        version: entry.version,
                        publishedAt: entry.publishedAt.toISOString(),
                        publishedBy: entry.publishedBy || null,
                        transactionId: entry.transactionId,
                        source: entry.source,
                        downloadCount: countsByVersion.get(entry.version)?.downloadCount ?? 0,
                        fileCount: artifactFiles.length,
                    };
                    return result;
                });

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName,
                    versions,
                };
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // inspects one published package version in full detail (files, hashes, downloads, provenance, and metadata).
    private async getPackageVersion(
        requestEntityManager: EntityManager,
        args: GetPackageVersionArguments,
    ): Promise<McpToolCallResult> {
        let result: McpToolCallResult;
        const mount: Mount | null = this.resolveServedMount(args.mountPath);

        if (mount !== null) {
            let detail: PackageVersionDetailReport | null = null;

            if (mount.moduleName === "oci" && this.packRatServer.oci !== null) {
                detail = await this.loadOciVersionDetail(
                    requestEntityManager,
                    mount,
                    args.packageName.trim(),
                    args.version.trim(),
                );
            }
            else {
                detail = await requestEntityManager.transactional(
                    (entityManager: EntityManager) => this.loadCatalogVersionDetail(
                        entityManager,
                        mount,
                        args.packageName.trim(),
                        args.version.trim(),
                    ),
                );
            }

            if (detail !== null) {
                result = McpTools.jsonResult(detail);
            }
            else {
                result = McpTools.errorResult(
                    `Version "${args.version}" of package "${args.packageName}" was not found in "${mount.path}".`,
                );
            }
        }
        else {
            result = McpTools.errorResult(`Unknown or disabled repository mount "${args.mountPath}".`);
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // loads an OCI tag or digest dossier, reading database rows inside a transaction and manifest bytes outside it.
    private async loadOciVersionDetail(
        requestEntityManager: EntityManager,
        mount: Mount,
        repositoryName: string,
        reference: string,
    ): Promise<PackageVersionDetailReport | null> {
        let result: PackageVersionDetailReport | null = null;
        const ociModule: OciModule = this.packRatServer.oci!;
        const loaded: LoadedOciVersionRecords | null = await requestEntityManager.transactional(
            async (entityManager: EntityManager): Promise<LoadedOciVersionRecords | null> => {
                let innerResult: LoadedOciVersionRecords | null = null;
                const manifestEntity: OciManifestEntity | null = await ociModule.ociRepository.manifest(
                    entityManager,
                    repositoryName,
                    reference,
                );

                if (manifestEntity !== null) {
                    const catalog: OciRepositoryDetails[] = await ociModule.ociRepository.catalog(
                        entityManager,
                        repositoryName,
                    );
                    const pointingTags: string[] = (catalog[0]?.tags ?? [])
                        .filter((tag) => tag.manifest.digest === manifestEntity.digest)
                        .map((tag) => tag.name);
                    const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                        entityManager,
                        OciModule.mount,
                        repositoryName,
                    );
                    const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                    const referenceDownloads: number = countsByVersion.get(reference)?.downloadCount ?? 0;
                    const digestDownloads: number = reference !== manifestEntity.digest
                        ? (countsByVersion.get(manifestEntity.digest)?.downloadCount ?? 0)
                        : 0;
                    const dependencyDossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                        entityManager,
                        {
                            mountPath: OciModule.mount.path,
                            format: "oci",
                            packageName: repositoryName,
                            version: manifestEntity.digest,
                        },
                    );

                    innerResult = {
                        manifestEntity,
                        pointingTags,
                        totalDownloads: referenceDownloads + digestDownloads,
                        dependencyDossier,
                    };
                }

                return innerResult;
            },
        );

        if (loaded !== null) {
            const manifestDigest: OciDigest = OciDigest.parse(loaded.manifestEntity.digest);
            const manifestBytes: Buffer = await ociModule.ociRepository.readBlob(manifestDigest);
            const parsedManifest: OciManifest = OciManifest.parse(manifestBytes, loaded.manifestEntity.mediaType);
            const blobDescriptors: OciDescriptorReport[] = parsedManifest.blobDescriptors.map((descriptor) => ({
                mediaType: descriptor.mediaType,
                digest: descriptor.digest.value,
                size: descriptor.size,
            }));
            const manifestDescriptors: OciDescriptorReport[] = parsedManifest.manifestDescriptors.map((descriptor) => ({
                mediaType: descriptor.mediaType,
                digest: descriptor.digest.value,
                size: descriptor.size,
            }));

            const effectiveSource: TransactionSource = await ociModule.ociRepository.effectiveSource(
                loaded.manifestEntity,
            );
            result = {
                mountPath: mount.path,
                moduleName: mount.moduleName,
                packageName: repositoryName,
                version: reference,
                publishedAt: loaded.manifestEntity.createdAt.toISOString(),
                publishedBy: null,
                transactionId: null,
                source: effectiveSource,
                totalDownloads: loaded.totalDownloads,
                files: [
                    {
                        fileName: loaded.manifestEntity.digest,
                        path: `/v2/${repositoryName}/manifests/${loaded.manifestEntity.digest}`,
                        size: loaded.manifestEntity.size,
                        sha256: manifestDigest.hex,
                        downloadCount: loaded.totalDownloads,
                    },
                ],
                resolvedDependencies: loaded.dependencyDossier.resolvedDependencies,
                usedBy: loaded.dependencyDossier.usedBy,
                metadata: {
                    format: "oci",
                    digest: loaded.manifestEntity.digest,
                    mediaType: loaded.manifestEntity.mediaType,
                    size: loaded.manifestEntity.size,
                    artifactType: loaded.manifestEntity.artifactType,
                    subjectDigest: loaded.manifestEntity.subjectDigest,
                    tags: loaded.pointingTags,
                    annotations: loaded.manifestEntity.annotations(),
                    blobDescriptors,
                    manifestDescriptors,
                },
            };
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // loads a single version dossier for Maven, npm, NuGet, PyPI, or Generic Artifacts inside the caller's transaction.
    private async loadCatalogVersionDetail(
        entityManager: EntityManager,
        mount: Mount,
        rawPackageName: string,
        rawVersion: string,
    ): Promise<PackageVersionDetailReport | null> {
        let result: PackageVersionDetailReport | null = null;

        if (mount.moduleName === "maven" && this.packRatServer.maven !== null) {
            const artifact: MavenArtifactCoordinate | null = McpTools.parseMavenArtifact(rawPackageName);
            const releaseRepository: MavenReleaseRepository | null = this.packRatServer.maven.releases(
                mount.repositoryName,
            );

            if (artifact !== null && releaseRepository !== null && MavenCoordinates.isValidPart(rawVersion)) {
                const coordinates: MavenCoordinates = new MavenCoordinates(
                    artifact.groupId,
                    artifact.artifactId,
                    rawVersion,
                );
                const release: MavenRelease | null = await releaseRepository.release(entityManager, coordinates);

                if (release !== null) {
                    const coordinateName: string = `${release.groupId}:${release.artifactId}`;
                    const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                        entityManager,
                        mount,
                        coordinateName,
                    );
                    const versionDownloads: PackageVersionDownloads | undefined = McpTools.downloadsByVersion(counts).get(
                        release.version,
                    );
                    const files: VersionFileReport[] = release.files.map((file) => ({
                        fileName: file.fileName,
                        path: file.path,
                        size: file.size,
                        sha256: file.sha256,
                        downloadCount: McpTools.fileDownloadCountOf(versionDownloads, file.fileName),
                    }));
                    const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                        entityManager,
                        {
                            mountPath: mount.path,
                            format: "maven",
                            packageName: coordinateName,
                            version: release.version,
                        },
                    );

                    result = {
                        mountPath: mount.path,
                        moduleName: mount.moduleName,
                        packageName: coordinateName,
                        version: release.version,
                        publishedAt: release.createdAt,
                        publishedBy: release.createdBy || null,
                        transactionId: release.transactionId,
                        source: {
                            ...(release.githubRepo ? {githubRepo: release.githubRepo} : {}),
                            ...(release.githubCommit ? {githubCommit: release.githubCommit} : {}),
                            ...(release.buildUrl ? {buildUrl: release.buildUrl} : {}),
                            ...(release.buildLabel ? {buildLabel: release.buildLabel} : {}),
                        },
                        totalDownloads: versionDownloads?.downloadCount ?? 0,
                        files,
                        resolvedDependencies: dossier.resolvedDependencies,
                        usedBy: dossier.usedBy,
                        metadata: {
                            format: "maven",
                            groupId: release.groupId,
                            artifactId: release.artifactId,
                            packaging: release.packaging,
                            name: release.name ?? null,
                            description: release.description ?? null,
                            url: release.url ?? null,
                            scmUrl: release.scmUrl ?? null,
                            licenses: release.licenses,
                            dependencies: release.dependencies,
                        },
                    };
                }
            }
        }
        else if (mount.moduleName === "npm" && this.packRatServer.npm !== null) {
            const parsedName: NpmPackageName | null = NpmPackageName.parse(rawPackageName);

            if (parsedName !== null) {
                const release: NpmRelease | null = await this.packRatServer.npm.npmRepository.release(
                    entityManager,
                    parsedName,
                    rawVersion,
                );

                if (release !== null) {
                    const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                        entityManager,
                        NpmModule.mount,
                        parsedName.fullName,
                    );
                    const versionDownloads: PackageVersionDownloads | undefined = McpTools.downloadsByVersion(counts).get(
                        release.version.text,
                    );
                    const tarballFileName: string = release.tarballName;
                    const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                        entityManager,
                        {
                            mountPath: mount.path,
                            format: "npm",
                            packageName: parsedName.fullName,
                            version: release.version.text,
                        },
                    );

                    result = {
                        mountPath: mount.path,
                        moduleName: mount.moduleName,
                        packageName: parsedName.fullName,
                        version: release.version.text,
                        publishedAt: release.published.publishedAt.toISOString(),
                        publishedBy: release.published.publishedBy || null,
                        transactionId: release.published.transactionId,
                        source: release.effectiveSource(),
                        totalDownloads: versionDownloads?.downloadCount ?? 0,
                        files: [
                            {
                                fileName: tarballFileName,
                                path: release.tarball.path,
                                size: release.tarball.size,
                                sha256: release.tarball.sha256,
                                downloadCount: McpTools.fileDownloadCountOf(versionDownloads, tarballFileName),
                            },
                        ],
                        resolvedDependencies: dossier.resolvedDependencies,
                        usedBy: dossier.usedBy,
                        metadata: {
                            format: "npm",
                            description: release.manifest.description ?? null,
                            sha1: release.sha1,
                            integrity: release.integrity,
                            manifest: release.manifest,
                        },
                    };
                }
            }
        }
        else if (mount.moduleName === "nuget" && this.packRatServer.nuget !== null) {
            const pkg: NugetPackage | null = await this.packRatServer.nuget.nugetRepository.find(
                entityManager,
                rawPackageName,
                rawVersion,
            );

            if (pkg !== null && pkg.published !== null) {
                const catalogEntry: PublishedVersion | null = await this.packRatServer.nuget.nugetRepository.version(
                    entityManager,
                    pkg.manifest.id,
                    pkg.manifest.version,
                );
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    NugetModule.mount,
                    pkg.manifest.id,
                );
                const versionDownloads: PackageVersionDownloads | undefined = McpTools.downloadsByVersion(counts).get(
                    pkg.manifest.version,
                );
                const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                    entityManager,
                    {
                        mountPath: mount.path,
                        format: "nuget",
                        packageName: pkg.manifest.id,
                        version: pkg.manifest.version,
                    },
                );

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: pkg.manifest.id,
                    version: pkg.manifest.version,
                    publishedAt: pkg.publishedAt || null,
                    publishedBy: catalogEntry?.publishedBy || null,
                    transactionId: catalogEntry?.transactionId ?? null,
                    source: catalogEntry?.source ?? {},
                    totalDownloads: versionDownloads?.downloadCount ?? 0,
                    files: [
                        {
                            fileName: pkg.fileName,
                            path: pkg.published.path,
                            size: pkg.published.size,
                            sha256: pkg.published.sha256,
                            downloadCount: McpTools.fileDownloadCountOf(versionDownloads, pkg.fileName),
                        },
                    ],
                    resolvedDependencies: dossier.resolvedDependencies,
                    usedBy: dossier.usedBy,
                    metadata: {
                        format: "nuget",
                        id: pkg.manifest.id,
                        version: pkg.manifest.version,
                        authors: pkg.manifest.authors ?? null,
                        description: pkg.manifest.description ?? null,
                        summary: pkg.manifest.summary ?? null,
                        releaseNotes: pkg.manifest.releaseNotes ?? null,
                        tags: pkg.manifest.tags ?? null,
                        projectUrl: pkg.manifest.projectUrl ?? null,
                        license: pkg.manifest.license ?? null,
                        dependencyGroups: pkg.manifest.dependencyGroups,
                    },
                };
            }
        }
        else if (mount.moduleName === "pypi" && this.packRatServer.pypi !== null) {
            const project: PypiProject = new PypiProject(rawPackageName);
            const targetVersion: PypiVersion = new PypiVersion(rawVersion);
            const pypiCatalog: PypiCatalog = new PypiCatalog(this.packRatServer.pypi.pypiRepository);
            const releases: PypiRelease[] = await pypiCatalog.releases(entityManager, project);
            const matchingRelease: PypiRelease | undefined = releases.find(
                (release) => release.version.compare(targetVersion) === 0,
            );

            if (matchingRelease !== undefined) {
                const catalogEntry: PublishedVersion | null = await this.packRatServer.catalogReader.version(
                    entityManager,
                    PypiModule.mount,
                    project.normalizedName,
                    matchingRelease.version.key,
                );
                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    PypiModule.mount,
                    project.normalizedName,
                );
                const countsByVersion: Map<string, PackageVersionDownloads> = McpTools.downloadsByVersion(counts);
                const versionDownloads: PackageVersionDownloads | undefined =
                    countsByVersion.get(matchingRelease.version.value)
                    ?? countsByVersion.get(matchingRelease.version.key);
                const firstFile: PypiDistribution = matchingRelease.files[0];
                const files: VersionFileReport[] = matchingRelease.files.map((distribution) => ({
                    fileName: distribution.fileName,
                    path: PypiModule.mount.resolve(distribution.fileName),
                    size: distribution.size,
                    sha256: distribution.sha256,
                    downloadCount: McpTools.fileDownloadCountOf(versionDownloads, distribution.fileName),
                }));
                const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                    entityManager,
                    {
                        mountPath: mount.path,
                        format: "pypi",
                        packageName: project.normalizedName,
                        version: matchingRelease.version.key,
                    },
                );

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: firstFile.metadata.project.name,
                    version: matchingRelease.version.value,
                    publishedAt: firstFile.uploadedAt || null,
                    publishedBy: catalogEntry?.publishedBy || firstFile.uploadedBy || null,
                    transactionId: catalogEntry?.transactionId ?? null,
                    source: catalogEntry?.source ?? {},
                    totalDownloads: versionDownloads?.downloadCount ?? 0,
                    files,
                    resolvedDependencies: dossier.resolvedDependencies,
                    usedBy: dossier.usedBy,
                    metadata: {
                        format: "pypi",
                        summary: firstFile.metadata.summary || null,
                        requiresPython: firstFile.metadata.requiresPython || null,
                        license: firstFile.metadata.license || null,
                        projectUrl: firstFile.metadata.projectUrl(),
                        requiresDist: firstFile.metadata.dependencies,
                        isWithdrawn: matchingRelease.withdrawal !== null,
                        withdrawalReason: matchingRelease.withdrawal?.reason ?? null,
                        withdrawnAt: matchingRelease.withdrawal?.withdrawnAt.toISOString() ?? null,
                        withdrawnBy: matchingRelease.withdrawal?.withdrawnBy ?? null,
                    },
                };
            }
        }
        else if (mount.moduleName === "artifacts" && this.packRatServer.artifacts !== null) {
            const artifactRepository: ArtifactRepository = this.packRatServer.artifacts.artifactRepository;
            const publishedVersion: PublishedVersion | null = await artifactRepository.version(
                entityManager,
                rawPackageName,
                rawVersion,
            );

            if (publishedVersion !== null) {
                const artifactFiles: PublishedFile[] = await artifactRepository.listArtifactFiles(
                    entityManager,
                    rawPackageName,
                    rawVersion,
                );
                const buildInfoJson: string | null = await artifactRepository.readBuildInfoJson(
                    entityManager,
                    rawPackageName,
                    rawVersion,
                );
                let parsedBuildInfo: unknown = null;

                if (buildInfoJson !== null) {
                    try {
                        parsedBuildInfo = JSON.parse(buildInfoJson);
                    }
                    catch {
                        parsedBuildInfo = null;
                    }
                }

                const counts: PackageVersionDownloads[] = await this.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    ArtifactsModule.mount,
                    rawPackageName,
                );
                const versionDownloads: PackageVersionDownloads | undefined = McpTools.downloadsByVersion(counts).get(
                    rawVersion,
                );
                const files: VersionFileReport[] = artifactFiles.map((file) => {
                    const fileName: string = path.posix.basename(file.path);
                    const result: VersionFileReport = {
                        fileName,
                        path: file.path,
                        size: file.size,
                        sha256: file.sha256,
                        downloadCount: McpTools.fileDownloadCountOf(versionDownloads, fileName),
                    };
                    return result;
                });
                const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                    entityManager,
                    {
                        mountPath: mount.path,
                        format: "artifacts",
                        packageName: rawPackageName,
                        version: publishedVersion.version,
                    },
                );

                result = {
                    mountPath: mount.path,
                    moduleName: mount.moduleName,
                    packageName: rawPackageName,
                    version: publishedVersion.version,
                    publishedAt: publishedVersion.publishedAt.toISOString(),
                    publishedBy: publishedVersion.publishedBy || null,
                    transactionId: publishedVersion.transactionId,
                    source: publishedVersion.source,
                    totalDownloads: versionDownloads?.downloadCount ?? 0,
                    files,
                    resolvedDependencies: dossier.resolvedDependencies,
                    usedBy: dossier.usedBy,
                    metadata: {
                        format: "artifacts",
                        buildInfo: parsedBuildInfo,
                    },
                };
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // finds published package versions and OCI manifests whose resolved dependencies include args.packageName.
    private async findDependents(
        requestEntityManager: EntityManager,
        args: FindDependentsArguments,
    ): Promise<McpToolCallResult> {
        const limit: number = args.limit ?? DEFAULT_LIST_LIMIT_COUNT;
        const trimmedVersion: string | undefined = args.version !== undefined && args.version !== ""
            ? args.version
            : undefined;
        const dependents: DependentArtifactView[] = await requestEntityManager.transactional(
            (entityManager: EntityManager) => dependencyViewModule.loadDependentsReport(
                entityManager,
                args.ecosystem,
                args.packageName,
                trimmedVersion,
                limit,
            ),
        );
        const report: FindDependentsReport = {
            ecosystem: args.ecosystem,
            packageName: args.packageName,
            version: trimmedVersion ?? null,
            totalMatches: dependents.length,
            dependents,
        };
        const result: McpToolCallResult = McpTools.jsonResult(report);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // inspects a publish transaction record in one read-only database transaction.
    private async getTransaction(
        requestEntityManager: EntityManager,
        args: GetTransactionArguments,
    ): Promise<McpToolCallResult> {
        const transaction: Transaction = await requestEntityManager.transactional(
            async (entityManager: EntityManager): Promise<Transaction> => {
                const loaded: Transaction = await this.packRatServer.transactionService.transactionStore.load(
                    entityManager,
                    args.transactionId,
                );
                const ociFiles: TransactionFile[] = this.packRatServer.oci !== null
                    ? await this.packRatServer.oci.ociRepository.stagedTransactionFiles(entityManager, loaded.id)
                    : [];
                const combined: Transaction = loaded.withParticipantFiles(ociFiles);
                return combined;
            },
        );
        const record: ReturnType<Transaction["toJSON"]> = transaction.toJSON();
        const report: TransactionDetailReport = {
            id: record.id,
            status: record.status,
            actorLabel: record.actorLabel,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            committedAt: record.committedAt ?? null,
            source: record.source,
            dependencies: record.dependencies ?? [],
            files: record.files,
        };
        const result: McpToolCallResult = McpTools.jsonResult(report);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // converts validation or domain errors into actionable MCP tool error results instead of 500 JSON-RPC faults.
    private translateError(error: unknown): McpToolCallResult {
        let result: McpToolCallResult;

        if (error instanceof z.ZodError) {
            const messages: string[] = error.issues.map((issue) => {
                const fieldPath: string = issue.path.join(".");
                const prefix: string = fieldPath !== "" ? `${fieldPath}: ` : "";
                const result: string = `${prefix}${issue.message}`;
                return result;
            });
            result = McpTools.errorResult(`Invalid arguments: ${messages.join("; ")}`);
        }
        else if (error instanceof TransactionError) {
            if (error.message === "transaction_not_found") {
                result = McpTools.errorResult("No publish transaction was found with that transactionId.");
            }
            else {
                result = McpTools.errorResult(`Transaction error: ${error.message}`);
            }
        }
        else if (error instanceof OciError) {
            result = McpTools.errorResult(`OCI registry error (${error.code}): ${error.message}`);
        }
        else if (error instanceof Error && error.message === "invalid_project_name") {
            result = McpTools.errorResult("Invalid Python package name.");
        }
        else if (error instanceof Error && error.message === "invalid_python_version") {
            result = McpTools.errorResult("Invalid PEP 440 Python version string.");
        }
        else if (error instanceof Error && error.message === "invalid_coordinates") {
            result = McpTools.errorResult("Invalid Maven coordinates.");
        }
        else {
            throw error;
        }

        return result;
    }
}
