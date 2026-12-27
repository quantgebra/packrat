// this connects npm packages to the shared upload lifecycle. A tarball is written to <name>/-/<name>-<version>.tgz
// under the npm mount, as its own package.json names it, and checked when it arrives and again at commit, where its
// manifest is kept for package documents; the catalog record publishes it, so the module copies nothing. A published
// version is sealed, as npm requires: a version once published can never be published again with other contents.
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import {TransactionError, Transaction, TransactionGroup} from "@/core/transactions/transaction";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {AcceptedUpload, IncomingFile, TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {TransactionStore} from "@/core/transactions/transaction-store";
import type {Mount} from "@/core/namespace/mount";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import {NpmPackageDetails} from "@/modules/npm/npm-package-details";
import {NpmTarball} from "@/modules/npm/npm-tarball";
import type {NpmRepository} from "@/modules/npm/persistence/npm-repository";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class NpmTransactionPublisher implements TransactionPublisher {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // read a tarball, reporting one that cannot be read, or whose manifest npm would not accept, as a fixable upload
    // error.
    private static async parse(bytes: Buffer): Promise<NpmTarball> {
        let result: NpmTarball;
        try {
            result = await NpmTarball.fromBuffer(bytes);
        }
        catch (error: unknown) {
            const reason: string = error instanceof Error ? error.message : "invalid_tarball";
            throw new TransactionError(400, "invalid_package", [reason]);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract optional default provenance from an npm publish document hint and the tarball's package.json.
    private static defaultSourceOf(tarball: NpmTarball, input: unknown): TransactionSource {
        const inputRecord: {githubCommit?: unknown; githubRepo?: unknown} =
            typeof input === "object" && input !== null ? (input as {githubCommit?: unknown; githubRepo?: unknown}) : {};
        const details: NpmPackageDetails = NpmPackageDetails.from(tarball.manifest);
        const commitCandidate: unknown = inputRecord.githubCommit
            ?? details.gitHead
            ?? NpmPackageDetails.commitFromVersion(tarball.version.text);
        const repoCandidate: unknown = inputRecord.githubRepo ?? details.repositoryUrl;
        const result: TransactionSource = GitHubTraceability.fromOptionalValues(
            commitCandidate,
            repoCandidate,
        ).toTransactionSource();
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly moduleName: string = "npm";
    readonly areVersionsSealed: boolean = true;
    // the published packages, read to refuse a version that is already published before commit, and where each
    // tarball's manifest is kept.
    private readonly npmRepository: NpmRepository;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(npmRepository: NpmRepository) {
        this.npmRepository = npmRepository;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a tarball must sit at the path its own manifest names, and that version must not be published yet.
    async inspect(entityManager: EntityManager, transaction: Transaction, _mount: Mount, file: IncomingFile): Promise<AcceptedUpload> {
        const tarball: NpmTarball = await NpmTransactionPublisher.parse(file.buffer);
        if (file.path !== tarball.path) {
            throw new TransactionError(400, "invalid_file_name", [`This npm tarball is written to ${tarball.path}.`]);
        }
        await this.requireUnpublished(entityManager, transaction, tarball);
        const defaultSource: TransactionSource = NpmTransactionPublisher.defaultSourceOf(tarball, file.input);
        const result: AcceptedUpload = {
            package: {
                name: tarball.packageName.fullName,
                version: tarball.version.text,
            },
            ...(GitHubTraceability.hasAnyField(defaultSource) ? {defaultSource} : {}),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a version is published from its one tarball, which must still be unpublished; then its manifest is kept, before
    // the catalog makes the tarball visible.
    async validate(entityManager: EntityManager, transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<void> {
        if (group.files.length !== 1) {
            throw new TransactionError(400, "invalid_package", ["An npm package version is published from exactly one tarball."]);
        }
        const tarball: NpmTarball = await NpmTransactionPublisher.parse(await transactionStore.readFile(transaction, group.files[0].path));
        const isSameVersion: boolean = tarball.packageName.fullName === group.package.name && tarball.version.text === group.package.version;
        if (!isSameVersion) {
            throw new TransactionError(400, "package_identity_mismatch");
        }
        await this.requireUnpublished(entityManager, transaction, tarball);
        await this.npmRepository.rememberManifest(entityManager, tarball);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse a version another transaction already published; the catalog checks this again when it records the file.
    private async requireUnpublished(entityManager: EntityManager, transaction: Transaction, tarball: NpmTarball): Promise<void> {
        const published: PublishedVersion | null = await this.npmRepository.version(entityManager, tarball.packageName, tarball.version.text);
        const isPublishedByOther: boolean = published !== null && published.transactionId !== transaction.id;
        if (isPublishedByOther) {
            throw new TransactionError(409, "version_exists", [`${tarball.packageName.fullName}@${tarball.version.text} is already published.`]);
        }
    }
}
