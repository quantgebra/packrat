// attaches or (for administrators) updates build provenance on published catalog package versions and OCI manifests.
// Any authenticated actor permitted to publish to the target package path may record provenance once when none was
// recorded at publish time; overwriting existing provenance requires administrator privileges.

import type {EntityManager} from "@mikro-orm/sql";
import type {Actor} from "@/core/auth/actor";
import type {CatalogReader, PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import {CatalogVersionEntity} from "@/core/catalog/catalog-version-entity";
import {Mount} from "@/core/namespace/mount";
import * as pathSegments from "@/core/namespace/path-segments";
import {GitHubTraceability, GitHubTraceabilityError} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import type {MavenModule} from "@/modules/maven/maven-module";
import {NpmModule} from "@/modules/npm/npm-module";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import {NugetModule} from "@/modules/nuget/nuget-module";
import {NugetVersion} from "@/modules/nuget/nuget-version";
import {OciError} from "@/modules/oci/oci-error";
import {OciModule} from "@/modules/oci/oci-module";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";
import {PypiProject} from "@/modules/pypi/model/pypi-project";
import {PypiVersion} from "@/modules/pypi/model/pypi-version";
import {PypiModule} from "@/modules/pypi/pypi-module";

// =====================================================================================================================
// every package format supported by PackRat build provenance.
export const PROVENANCE_FORMATS: readonly ["maven", "npm", "nuget", "pypi", "artifacts", "oci"] = [
    "maven",
    "npm",
    "nuget",
    "pypi",
    "artifacts",
    "oci",
] as const;

export type ProvenanceFormat = (typeof PROVENANCE_FORMATS)[number];

// =====================================================================================================================
// validated domain input to ProvenanceService.recordProvenance.
export type ProvenanceUpdateInput = {
    format: ProvenanceFormat;
    repository?: string;
    packageName: string;
    version: string;
    githubRepo?: unknown;
    githubCommit?: unknown;
    buildUrl?: unknown;
    buildLabel?: unknown;
};

// =====================================================================================================================
// confirmation report returned after provenance is persisted on a catalog version or OCI manifest.
export type ProvenanceUpdateReport = {
    status: "recorded";
    format: ProvenanceFormat;
    mountPath: string;
    packageName: string;
    version: string;
    digest: string | null;
    source: TransactionSource;
};

// =====================================================================================================================
// resolved catalog coordinates for a non-OCI package version.
type ResolvedCatalogTarget = {
    mount: Mount;
    catalogPackageName: string;
    catalogVersionKey: string;
    displayPackageName: string;
    displayVersion: string;
    extraWriteScopePath: string | null;
};

// =====================================================================================================================
// structured error thrown when a provenance attachment request is invalid, unauthorized, missing, or already sealed.
export class ProvenanceError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly status: number;
    readonly code: string;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(status: number, code: string) {
        super(code);
        this.status = status;
        this.code = code;
    }
}

// =====================================================================================================================
// coordinates write-once provenance recording across catalog modules and the OCI registry.
export class ProvenanceService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // parse and validate the provenance fields, requiring at least one non-empty field.
    private static parseSource(input: ProvenanceUpdateInput): TransactionSource {
        let traceability: GitHubTraceability;
        try {
            traceability = new GitHubTraceability(
                input.githubCommit,
                input.githubRepo,
                input.buildUrl,
                input.buildLabel,
            );
        }
        catch (error: unknown) {
            if (error instanceof GitHubTraceabilityError) {
                throw new ProvenanceError(400, error.code);
            }
            throw error;
        }
        const result: TransactionSource = traceability.toTransactionSource();
        if (!GitHubTraceability.hasAnyField(result)) {
            throw new ProvenanceError(400, "provenance_fields_required");
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether two normalized TransactionSource objects carry identical provenance fields, making CI retries idempotent.
    private static isSameSource(left: TransactionSource, right: TransactionSource): boolean {
        const isSameRepo: boolean = left.githubRepo === right.githubRepo;
        const isSameCommit: boolean = left.githubCommit === right.githubCommit;
        const isSameBuildUrl: boolean = left.buildUrl === right.buildUrl;
        const isSameBuildLabel: boolean = left.buildLabel === right.buildLabel;
        const result: boolean = isSameRepo && isSameCommit && isSameBuildUrl && isSameBuildLabel;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // split a Maven "groupId:artifactId" or "groupId/artifactId" package identifier into two validated parts.
    private static parseMavenCoordinates(rawPackageName: string, rawVersion: string): MavenCoordinates {
        const trimmedPackage: string = rawPackageName.trim();
        const parts: string[] = trimmedPackage.includes(":")
            ? trimmedPackage.split(":")
            : trimmedPackage.split("/");
        if (parts.length !== 2) {
            throw new ProvenanceError(400, "invalid_package_name");
        }
        const groupId: string = parts[0].trim();
        const artifactId: string = parts[1].trim();
        const version: string = rawVersion.trim();
        if (!MavenCoordinates.isValidGroupId(groupId) || !MavenCoordinates.isValidPart(artifactId)) {
            throw new ProvenanceError(400, "invalid_package_name");
        }
        let result: MavenCoordinates;
        try {
            result = new MavenCoordinates(groupId, artifactId, version);
        }
        catch {
            throw new ProvenanceError(400, "invalid_version");
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly catalogReader: CatalogReader;
    private readonly mavenModule: MavenModule | null;
    private readonly npmModule: NpmModule | null;
    private readonly nugetModule: NugetModule | null;
    private readonly pypiModule: PypiModule | null;
    private readonly artifactsModule: ArtifactsModule | null;
    private readonly ociModule: OciModule | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        catalogReader: CatalogReader,
        mavenModule: MavenModule | null,
        npmModule: NpmModule | null,
        nugetModule: NugetModule | null,
        pypiModule: PypiModule | null,
        artifactsModule: ArtifactsModule | null,
        ociModule: OciModule | null,
    ) {
        this.catalogReader = catalogReader;
        this.mavenModule = mavenModule;
        this.npmModule = npmModule;
        this.nugetModule = nugetModule;
        this.pypiModule = pypiModule;
        this.artifactsModule = artifactsModule;
        this.ociModule = ociModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // attach or (for an administrator) replace build provenance on a published package version or OCI manifest.
    public async recordProvenance(
        entityManager: EntityManager,
        actor: Actor,
        input: ProvenanceUpdateInput,
    ): Promise<ProvenanceUpdateReport> {
        const source: TransactionSource = ProvenanceService.parseSource(input);
        let result: ProvenanceUpdateReport;
        if (input.format === "oci") {
            result = await this.recordOciProvenance(entityManager, actor, input, source);
        }
        else {
            const target: ResolvedCatalogTarget = this.resolveCatalogTarget(input);
            result = await this.recordCatalogProvenance(entityManager, actor, input.format, target, source);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // attach provenance to an OCI manifest identified by tag or sha256:... digest within one OCI repository.
    private async recordOciProvenance(
        entityManager: EntityManager,
        actor: Actor,
        input: ProvenanceUpdateInput,
        source: TransactionSource,
    ): Promise<ProvenanceUpdateReport> {
        const requestedRepository: string = input.repository?.trim() || OciModule.mount.repositoryName;
        if (this.ociModule === null || requestedRepository !== OciModule.mount.repositoryName) {
            throw new ProvenanceError(404, "unknown_repository");
        }
        let ociRepositoryName: string;
        try {
            ociRepositoryName = OciRepository.requireRepositoryName(input.packageName.trim());
        }
        catch {
            throw new ProvenanceError(400, "invalid_package_name");
        }
        const reference: string = input.version.trim();
        if (reference.length === 0) {
            throw new ProvenanceError(400, "invalid_version");
        }
        const canWriteRepository: boolean =
            actor.isAdmin || actor.canWrite(OciModule.mount.resolve(ociRepositoryName));
        if (!canWriteRepository) {
            throw new ProvenanceError(403, "provenance_forbidden");
        }
        let resolvedManifest: OciManifestEntity | null;
        try {
            resolvedManifest = await this.ociModule.ociRepository.manifest(
                entityManager,
                ociRepositoryName,
                reference,
            );
        }
        catch (error: unknown) {
            if (error instanceof OciError) {
                throw new ProvenanceError(400, "invalid_version");
            }
            throw error;
        }
        if (resolvedManifest === null) {
            throw new ProvenanceError(404, "package_version_not_found");
        }
        const lockedManifest: OciManifestEntity | null = await OciManifestEntity.findByRepositoryAndDigestForUpdate(
            entityManager,
            ociRepositoryName,
            resolvedManifest.digest,
        );
        if (lockedManifest === null) {
            throw new ProvenanceError(404, "package_version_not_found");
        }
        if (lockedManifest.hasProvenance() && !actor.isAdmin) {
            if (!ProvenanceService.isSameSource(lockedManifest.effectiveSource(), source)) {
                throw new ProvenanceError(409, "provenance_already_set");
            }
        }
        lockedManifest.setProvenance(source);
        const result: ProvenanceUpdateReport = {
            status: "recorded",
            format: "oci",
            mountPath: OciModule.mount.path,
            packageName: ociRepositoryName,
            version: reference,
            digest: lockedManifest.digest,
            source,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolve format-specific package and version identifiers into canonical catalog lookup coordinates.
    private resolveCatalogTarget(input: ProvenanceUpdateInput): ResolvedCatalogTarget {
        let result: ResolvedCatalogTarget;
        if (input.format === "maven") {
            const repositoryName: string = input.repository?.trim() || "releases";
            if (this.mavenModule === null || this.mavenModule.releases(repositoryName) === null) {
                throw new ProvenanceError(404, "unknown_repository");
            }
            const coordinates: MavenCoordinates = ProvenanceService.parseMavenCoordinates(
                input.packageName,
                input.version,
            );
            result = {
                mount: new Mount("maven", repositoryName),
                catalogPackageName: `${coordinates.groupId}/${coordinates.artifactId}`,
                catalogVersionKey: coordinates.version,
                displayPackageName: `${coordinates.groupId}:${coordinates.artifactId}`,
                displayVersion: coordinates.version,
                extraWriteScopePath: null,
            };
        }
        else if (input.format === "npm") {
            const repositoryName: string = input.repository?.trim() || NpmModule.mount.repositoryName;
            if (this.npmModule === null || repositoryName !== NpmModule.mount.repositoryName) {
                throw new ProvenanceError(404, "unknown_repository");
            }
            const parsedName: NpmPackageName | null = NpmPackageName.parse(input.packageName.trim());
            if (parsedName === null) {
                throw new ProvenanceError(400, "invalid_package_name");
            }
            const versionText: string = input.version.trim();
            if (versionText.length === 0 || versionText.length > 256) {
                throw new ProvenanceError(400, "invalid_version");
            }
            result = {
                mount: NpmModule.mount,
                catalogPackageName: parsedName.fullName,
                catalogVersionKey: versionText,
                displayPackageName: parsedName.fullName,
                displayVersion: versionText,
                extraWriteScopePath: null,
            };
        }
        else if (input.format === "nuget") {
            const repositoryName: string = input.repository?.trim() || NugetModule.mount.repositoryName;
            if (this.nugetModule === null || repositoryName !== NugetModule.mount.repositoryName) {
                throw new ProvenanceError(404, "unknown_repository");
            }
            const trimmedId: string = input.packageName.trim();
            if (trimmedId.length === 0 || !pathSegments.isSafeSegment(trimmedId)) {
                throw new ProvenanceError(400, "invalid_package_name");
            }
            const trimmedVersion: string = input.version.trim();
            const parsedVersion: NugetVersion = new NugetVersion(trimmedVersion);
            if (!parsedVersion.isValid) {
                throw new ProvenanceError(400, "invalid_version");
            }
            result = {
                mount: NugetModule.mount,
                catalogPackageName: trimmedId.toLowerCase(),
                catalogVersionKey: parsedVersion.key,
                displayPackageName: trimmedId,
                displayVersion: trimmedVersion,
                extraWriteScopePath: null,
            };
        }
        else if (input.format === "pypi") {
            const repositoryName: string = input.repository?.trim() || PypiModule.mount.repositoryName;
            if (this.pypiModule === null || repositoryName !== PypiModule.mount.repositoryName) {
                throw new ProvenanceError(404, "unknown_repository");
            }
            let project: PypiProject;
            try {
                project = new PypiProject(input.packageName.trim());
            }
            catch {
                throw new ProvenanceError(400, "invalid_package_name");
            }
            let pypiVersion: PypiVersion;
            try {
                pypiVersion = new PypiVersion(input.version.trim());
            }
            catch {
                throw new ProvenanceError(400, "invalid_version");
            }
            result = {
                mount: PypiModule.mount,
                catalogPackageName: project.normalizedName,
                catalogVersionKey: pypiVersion.key,
                displayPackageName: project.normalizedName,
                displayVersion: pypiVersion.value,
                extraWriteScopePath: PypiModule.mount.resolve(project.normalizedName),
            };
        }
        else {
            const repositoryName: string = input.repository?.trim() || ArtifactsModule.mount.repositoryName;
            if (this.artifactsModule === null || repositoryName !== ArtifactsModule.mount.repositoryName) {
                throw new ProvenanceError(404, "unknown_repository");
            }
            const packageName: string = input.packageName.trim();
            if (!pathSegments.isSafeSegment(packageName)) {
                throw new ProvenanceError(400, "invalid_package_name");
            }
            const versionText: string = input.version.trim();
            if (!pathSegments.isSafeSegment(versionText)) {
                throw new ProvenanceError(400, "invalid_version");
            }
            result = {
                mount: ArtifactsModule.mount,
                catalogPackageName: packageName,
                catalogVersionKey: versionText,
                displayPackageName: packageName,
                displayVersion: versionText,
                extraWriteScopePath: null,
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verify write scope, check write-once immutability, and save provenance on a CatalogVersionEntity.
    private async recordCatalogProvenance(
        entityManager: EntityManager,
        actor: Actor,
        format: ProvenanceFormat,
        target: ResolvedCatalogTarget,
        source: TransactionSource,
    ): Promise<ProvenanceUpdateReport> {
        if (!actor.isAdmin && !actor.canWriteWithin(target.mount.path)) {
            throw new ProvenanceError(403, "provenance_forbidden");
        }
        const publishedVersion: PublishedVersion | null = await this.catalogReader.version(
            entityManager,
            target.mount,
            target.catalogPackageName,
            target.catalogVersionKey,
        );
        let files: PublishedFile[] = [];
        if (publishedVersion !== null) {
            files = await this.catalogReader.files(
                entityManager,
                target.mount,
                target.catalogPackageName,
                target.catalogVersionKey,
            );
        }
        if (publishedVersion === null || files.length === 0) {
            throw new ProvenanceError(404, "package_version_not_found");
        }
        const canWriteExtraPath: boolean =
            target.extraWriteScopePath !== null && actor.canWrite(target.extraWriteScopePath);
        const canWriteAllFiles: boolean = files.every((file) => actor.canWrite(file.path));
        const isAuthorized: boolean = actor.isAdmin || canWriteExtraPath || canWriteAllFiles;
        if (!isAuthorized) {
            throw new ProvenanceError(403, "provenance_forbidden");
        }
        const lockedVersion: CatalogVersionEntity | null = await CatalogVersionEntity.findByIdForUpdate(
            entityManager,
            publishedVersion.id,
        );
        if (lockedVersion === null) {
            throw new ProvenanceError(404, "package_version_not_found");
        }
        const isAlreadySet: boolean =
            lockedVersion.hasOwnSource() || GitHubTraceability.hasAnyField(publishedVersion.source);
        if (isAlreadySet && !actor.isAdmin) {
            if (!ProvenanceService.isSameSource(publishedVersion.source, source)) {
                throw new ProvenanceError(409, "provenance_already_set");
            }
        }
        lockedVersion.setSource(source);
        const result: ProvenanceUpdateReport = {
            status: "recorded",
            format,
            mountPath: target.mount.path,
            packageName: target.displayPackageName,
            version: target.displayVersion,
            digest: null,
            source,
        };
        return result;
    }
}
