// this checks generic package files as they are written and at commit. A package version's files, including its
// buildinfo.json declaration, are written under <package>/<version>/ in the mount; at commit the catalog records them,
// so the module copies nothing. A published version is sealed.
import * as path from "node:path";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import {TransactionError, Transaction, TransactionFile, TransactionGroup} from "@/core/transactions/transaction";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {AcceptedUpload, IncomingFile, TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {TransactionStore} from "@/core/transactions/transaction-store";
import type {Mount} from "@/core/namespace/mount";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import {ArtifactFile} from "@/modules/artifacts/artifact-file";
import {ArtifactDeclarationError} from "@/modules/artifacts/declared-artifact";
import type {DeclaredArtifact} from "@/modules/artifacts/declared-artifact";
import {BuildInfo, BuildInfoValidationError} from "@/modules/artifacts/build-info";
import {ArtifactRepository} from "@/modules/artifacts/artifact-repository";
import * as pathSegments from "@/core/namespace/path-segments";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// where a file sits in the mount: its package version and its name within it.
type ArtifactPath = {
    // the package name, the first segment of the path.
    packageName: string;
    // the package version, the second segment.
    version: string;
    // the file's name, the third and last segment.
    fileName: string;
};

// =====================================================================================================================
export class ArtifactTransactionPublisher implements TransactionPublisher {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // read <package>/<version>/<file> from a path relative to the mount.
    private static artifactPath(relativePath: string): ArtifactPath {
        const segments: string[] = relativePath.split("/");
        const isWellFormed: boolean = segments.length === 3 && segments.every((segment) => pathSegments.isSafeSegment(segment));
        if (!isWellFormed) {
            throw new TransactionError(400, "invalid_file_name", ["Generic files are written to <package>/<version>/<file>."]);
        }
        const result: ArtifactPath = {
            packageName: segments[0],
            version: segments[1],
            fileName: segments[2],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read a staged buildinfo.json, reporting a malformed one as a fixable upload error.
    private static parseBuildInfo(bytes: Buffer): BuildInfo {
        let result: BuildInfo;
        let value: unknown;
        try {
            value = JSON.parse(bytes.toString("utf8"));
        }
        catch {
            throw new TransactionError(400, "invalid_buildinfo", ["buildinfo.json is not valid JSON."]);
        }
        try {
            result = BuildInfo.fromJson(value);
        }
        catch (error: unknown) {
            if (error instanceof BuildInfoValidationError) {
                throw new TransactionError(400, "invalid_buildinfo", error.details.map((issue) => `${issue.path}: ${issue.message}`));
            }
            if (error instanceof ArtifactDeclarationError) {
                throw new TransactionError(400, "invalid_buildinfo", [error.message]);
            }
            throw error;
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly moduleName: string = "artifacts";
    readonly areVersionsSealed: boolean = true;
    // the published packages, read to refuse a version that is already published before commit.
    private readonly artifactRepository: ArtifactRepository;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(artifactRepository: ArtifactRepository) {
        this.artifactRepository = artifactRepository;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the staged declaration of one package version, or null while it has not been written.
    private async stagedBuildInfo(transaction: Transaction, mount: Mount, at: ArtifactPath, transactionStore: TransactionStore): Promise<BuildInfo | null> {
        let result: BuildInfo | null = null;
        const declarationPath: string = mount.resolve(`${at.packageName}/${at.version}/${ArtifactRepository.buildInfoName}`);
        const isStaged: boolean = transaction.files.some((file) => file.path === declarationPath);
        if (isStaged) {
            result = ArtifactTransactionPublisher.parseBuildInfo(await transactionStore.readFile(transaction, declarationPath));
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check a file against its package version's declaration; a file without one is checked at commit.
    private checkDeclared(buildInfo: BuildInfo, fileName: string, buffer: Buffer): void {
        const declared: DeclaredArtifact | null = buildInfo.artifact(fileName);
        if (!declared) {
            throw new TransactionError(400, "unexpected_artifact", [fileName]);
        }
        const mismatch: string | null = declared.mismatch(new ArtifactFile(fileName, buffer));
        if (mismatch) {
            throw new TransactionError(400, mismatch, [fileName]);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a declaration is parsed as it arrives; any other file is checked against the declaration once it is staged.
    async inspect(entityManager: EntityManager, transaction: Transaction, mount: Mount, file: IncomingFile, transactionStore: TransactionStore): Promise<AcceptedUpload> {
        const at: ArtifactPath = ArtifactTransactionPublisher.artifactPath(file.path);
        let defaultSource: TransactionSource | undefined;
        if (at.fileName === ArtifactRepository.buildInfoName) {
            const parsedBuildInfo: BuildInfo = ArtifactTransactionPublisher.parseBuildInfo(file.buffer);
            const extracted: GitHubTraceability = GitHubTraceability.fromOptionalValues(
                parsedBuildInfo.commit,
                parsedBuildInfo.repo,
            );
            const candidateSource: TransactionSource = extracted.toTransactionSource();
            if (GitHubTraceability.hasAnyField(candidateSource)) {
                defaultSource = candidateSource;
            }
        }
        else {
            const buildInfo: BuildInfo | null = await this.stagedBuildInfo(transaction, mount, at, transactionStore);
            if (buildInfo) {
                this.checkDeclared(buildInfo, at.fileName, file.buffer);
            }
        }
        const result: AcceptedUpload = {
            package: {
                name: at.packageName,
                version: at.version,
            },
            ...(defaultSource !== undefined ? {defaultSource} : {}),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the group's staged declaration; every group must contain one.
    private async buildInfo(transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<BuildInfo> {
        const declaration: TransactionFile | undefined = group.files.find((file) => path.posix.basename(file.path) === ArtifactRepository.buildInfoName);
        if (!declaration) {
            throw new TransactionError(400, "missing_artifacts", [ArtifactRepository.buildInfoName]);
        }
        const result: BuildInfo = ArtifactTransactionPublisher.parseBuildInfo(await transactionStore.readFile(transaction, declaration.path));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse a version another transaction already published; the catalog checks this again when it records the files.
    private async requireUnpublished(entityManager: EntityManager, transaction: Transaction, group: TransactionGroup): Promise<void> {
        const published: PublishedVersion | null = await this.artifactRepository.version(entityManager, group.package.name, group.package.version);
        const isPublishedByOther: boolean = published !== null && published.transactionId !== transaction.id;
        if (isPublishedByOther) {
            throw new TransactionError(409, "version_exists", [`${group.package.name} ${group.package.version} is already published.`]);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // commit must receive every declared file and nothing else, for a version not yet published.
    async validate(entityManager: EntityManager, transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<void> {
        const buildInfo: BuildInfo = await this.buildInfo(transaction, group, transactionStore);
        const names: string[] = group.files.map((file) => path.posix.basename(file.path));
        const missing: string[] = buildInfo.outputs.filter((output) => !names.includes(output.name)).map((output) => output.name);
        if (missing.length > 0) {
            throw new TransactionError(400, "missing_artifacts", missing);
        }
        for (const file of group.files) {
            const fileName: string = path.posix.basename(file.path);
            if (fileName !== ArtifactRepository.buildInfoName) {
                this.checkDeclared(buildInfo, fileName, await transactionStore.readFile(transaction, file.path));
            }
        }
        await this.requireUnpublished(entityManager, transaction, group);
    }
}
