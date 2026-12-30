// these are the JSON documents exchanged with PackRat. They contain no server storage or lifecycle code.
// validate at the HTTP boundary so commands never have to guess which fields the server returned.
import * as z from "zod";

// =====================================================================================================================
// every package format supported by PackRat resolved dependency bundles.
export const ARTIFACT_FORMATS: readonly ["maven", "npm", "nuget", "pypi", "artifacts", "oci"] = [
    "maven",
    "npm",
    "nuget",
    "pypi",
    "artifacts",
    "oci",
] as const;

export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number];

// =====================================================================================================================
// dependency ecosystems recorded in lockfiles and flattened POMs.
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
// one exact resolved dependency version inside a StagedDependencyBundle.
export const ResolvedDependencyItemSchema = z.object({
    ecosystem: z.enum(DEPENDENCY_ECOSYSTEMS),
    name: z.string().trim().min(1).max(512),
    version: z.string().trim().min(1).max(256),
    integrity: z.string().trim().min(1).max(512).optional(),
    scope: z.string().trim().min(1).max(64).optional(),
    isDirect: z.boolean(),
});

// =====================================================================================================================
// per-artifact resolved dependency bundle attached to an open transaction.
export const StagedDependencyBundleSchema = z.object({
    format: z.enum(ARTIFACT_FORMATS),
    repository: z.string().trim().min(1).max(128).optional(),
    packageName: z.string().trim().min(1).max(512),
    version: z.string().trim().min(1).max(256),
    dependencies: z.array(ResolvedDependencyItemSchema).max(5000),
});

// =====================================================================================================================
// build declaration file (buildinfo.json) sent with Generic Artifact uploads.
export const BuildInfoSchema = z.strictObject({
    schema: z.literal("packrat.v1.buildinfo"),
    builder: z.string().min(1).max(128),
    repo: z.string().min(1).max(500),
    commit: z.string().regex(/^[a-fA-F0-9]{7,128}$/),
    tools: z.record(z.string(), z.string().min(1).max(64)).refine((value) => Object.keys(value).length > 0),
    outputs: z.array(z.strictObject({
        name: z.string().min(1).max(256),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        size: z.number().int().nonnegative(),
        mediaType: z.string().min(1).max(128),
    })).min(1).max(20),
    builtAt: z.iso.datetime(),
});

// =====================================================================================================================
// the source of a transaction's files as the CLI sends it to the server, checked strictly since it comes from flags.
export const TransactionSourceInputSchema = z.object({
    githubRepo: z.url().refine((value) => {
        const parsed: URL = new URL(value);
        const result: boolean = parsed.protocol === "https:" && parsed.hostname === "github.com";
        return result;
    }),
    githubCommit: z.string().regex(/^[a-fA-F0-9]{7,40}$/),
    buildUrl: z.url().refine((value) => {
        const parsed: URL = new URL(value);
        const hasNoCredentials: boolean = parsed.username === "" && parsed.password === "";
        const result: boolean = parsed.protocol === "https:" && hasNoCredentials;
        return result;
    }, "Supply an HTTPS build URL without credentials."),
    buildLabel: z.string().trim().min(1).max(120).refine(
        (value) => !/[\u0000-\u001F\u007F]/.test(value),
        "Build label must not contain control characters.",
    ),
}).partial().refine(
    (value) => Boolean(value.githubRepo || value.githubCommit || value.buildUrl || value.buildLabel),
    "Supply --github-repo, --github-commit, --build-url, --build-label, or --github-env.",
);

// =====================================================================================================================
// combined provenance and resolved-dependency metadata payload sent to POST /transactions or PATCH /transactions/:id/metadata.
export const TransactionMetadataInputSchema = z.object({
    githubRepo: z.url().refine((value) => {
        const parsed: URL = new URL(value);
        const result: boolean = parsed.protocol === "https:" && parsed.hostname === "github.com";
        return result;
    }).optional(),
    githubCommit: z.string().regex(/^[a-fA-F0-9]{7,40}$/).optional(),
    buildUrl: z.url().refine((value) => {
        const parsed: URL = new URL(value);
        const hasNoCredentials: boolean = parsed.username === "" && parsed.password === "";
        const result: boolean = parsed.protocol === "https:" && hasNoCredentials;
        return result;
    }, "Supply an HTTPS build URL without credentials.").optional(),
    buildLabel: z.string().trim().min(1).max(120).refine(
        (value) => !/[\u0000-\u001F\u007F]/.test(value),
        "Build label must not contain control characters.",
    ).optional(),
    dependencies: z.array(StagedDependencyBundleSchema).optional(),
}).refine(
    (value) => Boolean(
        value.githubRepo
        || value.githubCommit
        || value.buildUrl
        || value.buildLabel
        || value.dependencies !== undefined,
    ),
    "Supply --github-repo, --github-commit, --build-url, --build-label, --github-env, or --dependencies-file.",
);

// =====================================================================================================================
// the package version a staged file belongs to, as the server's module decided.
const PackageVersionSchema = z.object({
    name: z.string(),
    version: z.string(),
});

// =====================================================================================================================
// one staged file entry inside a transaction report.
const FileSchema = z.object({
    path: z.string(),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    package: PackageVersionSchema,
});

// =====================================================================================================================
// the source of a transaction's files or a published version's provenance as the server reports it.
const TransactionSourceJsonSchema = z.object({
    githubCommit: z.string().optional(),
    githubRepo: z.string().optional(),
    buildUrl: z.string().optional(),
    buildLabel: z.string().optional(),
});

// =====================================================================================================================
// JSON document returned for GET/POST/PATCH /transactions*.
export const TransactionJsonSchema = z.object({
    schema: z.literal("packrat.v1.transaction"),
    id: z.uuid(),
    ownerId: z.string(),
    actorLabel: z.string(),
    status: z.enum(["open", "committed", "cancelled", "expired"]),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    committedAt: z.iso.datetime().optional(),
    source: TransactionSourceJsonSchema,
    dependencies: z.array(StagedDependencyBundleSchema).optional(),
    files: z.array(FileSchema),
    // the transaction's root; a native client appends the path of the repository it uploads into.
    uploadUrl: z.url(),
});

// =====================================================================================================================
export const UploadJsonSchema = z.object({
    id: z.uuid(),
    status: z.string(),
    uploaded: z.array(z.string()),
});

// =====================================================================================================================
export const PackagesSchema = z.object({
    packageNames: z.array(z.string()),
    packageRepos: z.record(z.string(), z.string()).optional(),
});

// =====================================================================================================================
export const VersionsSchema = z.object({
    packageName: z.string(),
    versions: z.array(z.string()),
}).passthrough();

// =====================================================================================================================
export const ArtifactsSchema = z.object({
    packageName: z.string(),
    version: z.string(),
    artifactFileNames: z.array(z.string()),
});

// =====================================================================================================================
export const ErrorSchema = z.object({
    error: z.string(),
    problems: z.array(z.string()).optional(),
});

// =====================================================================================================================
// the authenticated API key summary inside GET /api/whoami.
const WhoamiKeyJsonSchema = z.object({
    id: z.string(),
    name: z.string(),
    prefix: z.string(),
    isReadOnly: z.boolean(),
    createdAt: z.string(),
    expiresAt: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
});

// =====================================================================================================================
// the owner account summary inside GET /api/whoami.
const WhoamiOwnerJsonSchema = z.object({
    userId: z.string(),
    username: z.string(),
    displayName: z.string(),
    isServiceAccount: z.boolean(),
});

// =====================================================================================================================
// the effective permission summary inside GET /api/whoami.
const WhoamiPermissionsJsonSchema = z.object({
    roleNames: z.array(z.string()),
    isAdmin: z.boolean(),
    canPublish: z.boolean(),
    repositoryPaths: z.array(z.string()),
});

// =====================================================================================================================
// JSON document returned by GET /api/whoami for an authenticated API key.
export const ApiKeyWhoamiJsonSchema = z.object({
    key: WhoamiKeyJsonSchema,
    owner: WhoamiOwnerJsonSchema,
    permissions: WhoamiPermissionsJsonSchema,
});

export type BuildInfo = z.infer<typeof BuildInfoSchema>;
export type StagedDependencyBundle = z.infer<typeof StagedDependencyBundleSchema>;
export type TransactionSourceInput = z.infer<typeof TransactionSourceInputSchema>;
export type TransactionMetadataInput = z.infer<typeof TransactionMetadataInputSchema>;
export type TransactionJsonType = z.infer<typeof TransactionJsonSchema>;
export type UploadJsonType = z.infer<typeof UploadJsonSchema>;
export type ApiKeyWhoamiJsonType = z.infer<typeof ApiKeyWhoamiJsonSchema>;
