// this translates Maven files into the shared upload system. Maven decides paths and sends its usual POMs and
// checksums under a repository's mount; this adapter checks them as they arrive and as a whole at commit. It has no
// publish step: a release becomes visible when the catalog records its files, and a published release is sealed.
import * as crypto from "node:crypto";
import * as path from "node:path";
import type {ResolvedDependencyItem} from "@/core/dependencies/artifact-dependency-entity";
import {TransactionError, Transaction, TransactionGroup} from "@/core/transactions/transaction";
import type {AcceptedUpload, IncomingFile, TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {TransactionStore} from "@/core/transactions/transaction-store";
import type {Mount} from "@/core/namespace/mount";
import type {CatalogReader} from "@/core/catalog/catalog-reader";
import {MavenReleaseRepository} from "@/modules/maven/persistence/maven-release-repository";
import type {MavenRepositoryRegistry} from "@/modules/maven/maven-repository-registry";
import type {MavenRelease} from "@/modules/maven/maven-release";
import {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import {MavenPackaging} from "@/modules/maven/maven-packaging";
import {MavenReleaseTarget, ReleaseTarget} from "@/modules/maven/protocol/maven-release-target";
import {MavenPom, MavenPomError} from "@/modules/maven/protocol/maven-pom";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class MavenTransactionPublisher implements TransactionPublisher {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // the coordinates of a package version, whose name is groupId/artifactId.
    private static coordinate(group: TransactionGroup): MavenCoordinates {
        const parts: string[] = group.package.name.split("/");
        if (parts.length !== 2) {
            throw new TransactionError(400, "missing_artifacts");
        }
        const result: MavenCoordinates = new MavenCoordinates(parts[0], parts[1], group.package.version);
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly moduleName: string = "maven";
    // a published release takes no more files; a new build is a new version.
    readonly areVersionsSealed: boolean = true;
    // what is published, read to refuse a release that already is.
    private readonly catalogReader: CatalogReader;
    // the served Maven repositories, which a mount must name.
    private readonly mavenRepositoryRegistry: MavenRepositoryRegistry;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(catalogReader: CatalogReader, mavenRepositoryRegistry: MavenRepositoryRegistry) {
        this.catalogReader = catalogReader;
        this.mavenRepositoryRegistry = mavenRepositoryRegistry;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the published releases of the repository a mount names; a repository that is not served is unknown.
    private repository(mount: Mount): MavenReleaseRepository {
        if (!this.mavenRepositoryRegistry.hasRepository(mount.repositoryName)) {
            throw new TransactionError(404, "unknown_repository");
        }
        const result: MavenReleaseRepository = new MavenReleaseRepository(this.catalogReader, mount);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // explain which publication blocks a new upload, while keeping the existing machine-readable error code.
    private conflict(release: MavenRelease): TransactionError {
        const problems: string[] = [`${release.groupId}:${release.artifactId}:${release.version} was already published at ${release.createdAt}.`];
        problems.push(`Publication transaction: ${release.transactionId}. Inspect that transaction; repeating its commit is safe.`);
        problems.push("A new transaction cannot replace this publication. Use a new version for different files.");
        return new TransactionError(409, "version_exists", problems);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // interpret a native Maven path under a repository's mount, and check POMs and checksums as they arrive.
    async inspect(entityManager: EntityManager, transaction: Transaction, mount: Mount, file: IncomingFile, transactionStore: TransactionStore): Promise<AcceptedUpload> {
        const mavenReleaseRepository: MavenReleaseRepository = this.repository(mount);
        const relativePath: string = file.path;
        const fileName: string = path.posix.basename(relativePath);
        const target: ReleaseTarget | null = MavenReleaseTarget.parse(relativePath);
        if (!target || target.kind !== "file") {
            throw new TransactionError(400, MavenReleaseTarget.rejectionCode(relativePath));
        }
        const coordinates: MavenCoordinates = new MavenCoordinates(target.groupId, target.artifactId, target.version);
        if (file.buffer.length === 0) {
            throw new TransactionError(400, "empty_body");
        }
        if (fileName.endsWith(".pom")) {
            const isBom: boolean = fileName === `${coordinates.artifactId}-bom-${coordinates.version}.pom`;
            const expected: MavenCoordinates = isBom ? new MavenCoordinates(coordinates.groupId, `${coordinates.artifactId}-bom`, coordinates.version) : coordinates;
            let pom: MavenPom;
            try {
                pom = await MavenPom.fromXml(file.buffer.toString("utf8"));
            }
            catch (error: unknown) {
                const problems: string[] = error instanceof MavenPomError ? error.problems : ["The POM is not valid Maven XML. Check its project element and coordinates."];
                throw new TransactionError(400, "invalid_pom", problems);
            }
            // a BOM POM belongs to the companion artifact and is always pom-packaged itself; every other POM
            // declares the packaging the package will be published with.
            const packaging: string = isBom ? "pom" : pom.packaging;
            const problems: string[] = pom.problems(expected, packaging);
            if (problems.length > 0) {
                throw new TransactionError(400, "invalid_pom", problems);
            }
        }

        const checksum: RegExpMatchArray | null = fileName.match(/\.(sha1|md5)$/);
        if (checksum && !new RegExp(`^[a-fA-F0-9]{${checksum[1] === "sha1" ? 40 : 32}}$`).test(file.buffer.toString("utf8").trim())) {
            throw new TransactionError(400, "invalid_checksum");
        }
        if (checksum) {
            const artifactPath: string = mount.resolve(relativePath.replace(/\.(sha1|md5)$/, ""));
            if (!transaction.files.some((saved) => saved.path === artifactPath)) {
                throw new TransactionError(400, "artifact_not_staged");
            }
            const bytes: Buffer = await transactionStore.readFile(transaction, artifactPath);
            if (crypto.createHash(checksum[1]).update(bytes).digest("hex") !== file.buffer.toString("utf8").trim().toLowerCase()) {
                throw new TransactionError(400, "checksum_mismatch");
            }
        }
        const existing: MavenRelease | null = await mavenReleaseRepository.release(entityManager, coordinates);
        if (existing !== null) {
            throw this.conflict(existing);
        }
        const result: AcceptedUpload = {
            package: {
                name: `${coordinates.groupId}/${coordinates.artifactId}`,
                version: coordinates.version,
            },
            invalidate: checksum ? [] : [`${relativePath}.sha1`, `${relativePath}.md5`],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse the staged POM once so validation and publication share its packaging and publication metadata.
    private async stagedPom(transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<MavenPom | null> {
        let result: MavenPom | null = null;
        const coordinates: MavenCoordinates = MavenTransactionPublisher.coordinate(group);
        const pomName: string = `${coordinates.artifactId}-${coordinates.version}.pom`;
        const pomFile: TransactionGroup["files"][number] | undefined = group.files.find((file) => path.posix.basename(file.path) === pomName);
        if (pomFile) {
            const buffer: Buffer = await transactionStore.readFile(transaction, pomFile.path);
            result = await MavenPom.fromXml(buffer.toString("utf8"));
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verify required files and every supplied checksum before publication performs any writes.
    async validate(entityManager: EntityManager, transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<void> {
        const coordinates: MavenCoordinates = MavenTransactionPublisher.coordinate(group);
        const version: string = coordinates.version;
        const names: string[] = group.files.map((file) => path.posix.basename(file.path));

        // the POM is always required; every packaging but pom also requires its own main artifact file.
        const pom: MavenPom | null = await this.stagedPom(transaction, group, transactionStore);
        const packaging: string = pom?.packaging ?? "jar";
        const requiredExtensions: string[] | null = MavenPackaging.requiredExtensions(packaging);
        if (requiredExtensions === null) {
            throw new TransactionError(400, "invalid_pom", [MavenPackaging.unsupportedProblem(packaging)]);
        }
        const missing: string[] = requiredExtensions.map((extension) => `${coordinates.artifactId}-${version}.${extension}`).filter((name) => !names.includes(name));
        if (missing.length > 0) {
            throw new TransactionError(400, "missing_artifacts", missing);
        }
        for (const file of group.files) {
            const fileName: string = path.posix.basename(file.path);
            const buffer: Buffer = await transactionStore.readFile(transaction, file.path);
            if (/\.(sha1|md5)$/.test(fileName)) {
                if (!names.includes(fileName.replace(/\.(sha1|md5)$/, ""))) {
                    throw new TransactionError(400, "artifact_not_staged", [fileName]);
                }
            }
            else {
                for (const algorithm of ["sha1", "md5"] as const) {
                    const checksumName: string = `${fileName}.${algorithm}`;
                    if (names.includes(checksumName)) {
                        const checksum: string = (await transactionStore.readFile(transaction, `${file.path}.${algorithm}`)).toString("utf8").trim().toLowerCase();
                        if (checksum !== crypto.createHash(algorithm).update(buffer).digest("hex")) {
                            throw new TransactionError(400, "checksum_mismatch", [checksumName]);
                        }
                    }
                    else {
                        throw new TransactionError(400, "missing_checksums", [checksumName]);
                    }
                }
            }
        }
        const existing: MavenRelease | null = await this.repository(group.mount).release(entityManager, coordinates);
        if (existing !== null) {
            throw this.conflict(existing);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract concrete non-test dependencies declared in the staged flattened POM when no explicit dependency bundle
    // was attached to the transaction.
    async extractDependencies(
        transaction: Transaction,
        group: TransactionGroup,
        transactionStore: TransactionStore,
    ): Promise<ResolvedDependencyItem[]> {
        const pom: MavenPom | null = await this.stagedPom(transaction, group, transactionStore);
        const result: ResolvedDependencyItem[] = [];
        if (pom !== null) {
            for (const dependency of pom.dependencies) {
                const versionText: string = dependency.version?.trim() ?? "";
                const hasConcreteVersion: boolean = versionText !== "" && !/\$\{[^}]*\}/.test(versionText);
                const isTestOnly: boolean = dependency.scope === "test";
                if (hasConcreteVersion && !isTestOnly) {
                    result.push({
                        ecosystem: "maven",
                        name: `${dependency.groupId}:${dependency.artifactId}`,
                        version: versionText,
                        ...(dependency.scope !== undefined ? {scope: dependency.scope} : {}),
                        isDirect: true,
                    });
                }
            }
        }
        return result;
    }
}
