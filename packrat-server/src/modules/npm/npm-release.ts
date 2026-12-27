// this is one published version of an npm package: its manifest, its tarball as the catalog records it, and the
// hashes npm clients check, read together from the catalog and the manifest kept for the tarball.
import type {PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {NpmManifest} from "@/modules/npm/npm-tarball";
import {NpmPackageDetails} from "@/modules/npm/npm-package-details";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import {NpmVersion} from "@/modules/npm/npm-version";

// =====================================================================================================================
export class NpmRelease {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the package the version belongs to.
    readonly packageName: NpmPackageName;
    // the version.
    readonly version: NpmVersion;
    // the version as the catalog records it: when, by whom and from which transaction it was published.
    readonly published: PublishedVersion;
    // the tarball.
    readonly tarball: PublishedFile;
    // the package.json read from the tarball.
    readonly manifest: NpmManifest;
    // the tarball's SHA-1 in hex.
    readonly sha1: string;
    // the tarball's Subresource Integrity string.
    readonly integrity: string;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        packageName: NpmPackageName,
        published: PublishedVersion,
        tarball: PublishedFile,
        manifest: NpmManifest,
        sha1: string,
        integrity: string,
    ) {
        this.packageName = packageName;
        this.version = new NpmVersion(published.version);
        this.published = published;
        this.tarball = tarball;
        this.manifest = manifest;
        this.sha1 = sha1;
        this.integrity = integrity;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the tarball's file name, such as demo-1.0.0.tgz.
    get tarballName(): string {
        return this.packageName.tarballName(this.version.text);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // transaction provenance merged with fallback repository and commit metadata from package.json and version text.
    effectiveSource(): TransactionSource {
        const stored: TransactionSource = this.published.source;
        const details: NpmPackageDetails = NpmPackageDetails.from(this.manifest);
        const fallbackCommit: string | null = details.gitHead ?? NpmPackageDetails.commitFromVersion(this.version.text);
        const fallback: TransactionSource = GitHubTraceability.fromOptionalValues(
            fallbackCommit,
            details.repositoryUrl,
        ).toTransactionSource();
        const githubRepo: string | undefined = stored.githubRepo ?? fallback.githubRepo;
        const githubCommit: string | undefined = stored.githubCommit ?? fallback.githubCommit;
        const result: TransactionSource = {
            ...(githubRepo !== undefined ? {githubRepo} : {}),
            ...(githubCommit !== undefined ? {githubCommit} : {}),
            ...(stored.buildUrl !== undefined ? {buildUrl: stored.buildUrl} : {}),
            ...(stored.buildLabel !== undefined ? {buildLabel: stored.buildLabel} : {}),
        };
        return result;
    }
}
