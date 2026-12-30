// this keeps transactions in the database and their staged bytes in the blob store. A transaction of uploads lives
// across many requests; each request works in the database transaction its entry point opened, and completing a
// commit records the catalog rows together with the committed status in that one database transaction.
import * as z from "zod";
import {Catalog} from "@/core/catalog/catalog";
import {ArtifactDependencyEntity, StagedDependencyBundleSchema} from "@/core/dependencies/artifact-dependency-entity";
import type {
    ArtifactDependencyOwner,
    ResolvedDependencyItem,
    StagedDependencyBundle,
} from "@/core/dependencies/artifact-dependency-entity";
import {TransactionError, TransactionFile, Transaction} from "@/core/transactions/transaction";
import {TransactionEntity} from "@/core/transactions/transaction-entity";
import type {TransactionEntityInput} from "@/core/transactions/transaction-entity";
import {TransactionFileEntity} from "@/core/transactions/transaction-file-entity";
import {CatalogFileEntity} from "@/core/catalog/catalog-file-entity";
import type {BlobStore} from "@/core/storage/blobs/blob-store";
import type {EntityManager} from "@mikro-orm/sql";
import type {Mount} from "@/core/namespace/mount";

// =====================================================================================================================
export class TransactionStore {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // how long an unreferenced blob is kept after it was last written: longer than a transaction may stay open, so a
    // blob staged by an open transaction, or about to be, is never swept.
    static readonly blobGracePeriodMs: number = 2 * 86400000;

    // -----------------------------------------------------------------------------------------------------------------
    // one directory or file name within a path.
    private static isValidSegment(segment: string): boolean {
        const isSpecial: boolean = segment === "" || segment === "." || segment === "..";
        const hasForbiddenCharacter: boolean = /[<>:"\\|?*\u0000-\u001f\u007f]/.test(segment);
        const hasTrailingDotOrSpace: boolean = /[. ]$/.test(segment);
        const result: boolean = !isSpecial && !hasForbiddenCharacter && !hasTrailingDotOrSpace;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a namespace path starts with "/", and no segment may be empty, a dot directory, or contain characters some file
    // systems reject, since clients save downloaded files under these names.
    private static requireValidPath(namespacePath: string): void {
        const relative: string = namespacePath.startsWith("/") ? namespacePath.slice(1) : "";
        const isEverySegmentValid: boolean = relative.split("/").every((segment) => TransactionStore.isValidSegment(segment));
        if (!isEverySegmentValid) {
            throw new TransactionError(400, "invalid_file_name");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // reject an id that is not a UUID before it reaches the database.
    private static requireId(id: string): void {
        if (!z.uuid().safeParse(id).success) {
            throw new TransactionError(400, "invalid_transaction_id");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one staged file, as the Transaction describes it.
    private static file(transactionFile: TransactionFileEntity): TransactionFile {
        const result: TransactionFile = {
            path: transactionFile.path,
            size: transactionFile.size,
            sha256: transactionFile.sha256,
            package: {
                name: transactionFile.packageName,
                version: transactionFile.packageVersion,
            },
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction, read from its record and its files'; the Transaction checks the record as it is built.
    private static transaction(transactionEntity: TransactionEntity, files: TransactionFile[]): Transaction {
        let parsedDependencies: StagedDependencyBundle[] | undefined;
        if (transactionEntity.dependenciesJson !== null) {
            const rawDependencies: unknown = JSON.parse(transactionEntity.dependenciesJson);
            parsedDependencies = z.array(StagedDependencyBundleSchema).parse(rawDependencies);
        }
        const result: Transaction = new Transaction({
            schema: "packrat.v1.transaction",
            id: transactionEntity.id,
            ownerId: transactionEntity.ownerId,
            actorLabel: transactionEntity.actorLabel,
            status: transactionEntity.status,
            createdAt: transactionEntity.createdAt.toISOString(),
            expiresAt: transactionEntity.expiresAt.toISOString(),
            ...(transactionEntity.committedAt !== null ? {committedAt: transactionEntity.committedAt.toISOString()} : {}),
            source: {
                ...(transactionEntity.githubCommit !== null ? {githubCommit: transactionEntity.githubCommit} : {}),
                ...(transactionEntity.githubRepo !== null ? {githubRepo: transactionEntity.githubRepo} : {}),
                ...(transactionEntity.buildUrl !== null ? {buildUrl: transactionEntity.buildUrl} : {}),
                ...(transactionEntity.buildLabel !== null ? {buildLabel: transactionEntity.buildLabel} : {}),
            },
            ...(parsedDependencies !== undefined && parsedDependencies.length > 0
                ? {dependencies: parsedDependencies}
                : {}),
            files,
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the saved state of a transaction, in the form it is stored in.
    private static entityInput(transaction: Transaction): TransactionEntityInput {
        const record: ReturnType<Transaction["toJSON"]> = transaction.toJSON();
        let dependenciesJson: string | null = null;
        if (record.dependencies !== undefined && record.dependencies.length > 0) {
            dependenciesJson = JSON.stringify(record.dependencies);
        }
        const result: TransactionEntityInput = {
            id: record.id,
            ownerId: record.ownerId,
            actorLabel: record.actorLabel,
            status: record.status,
            githubCommit: record.source.githubCommit ?? null,
            githubRepo: record.source.githubRepo ?? null,
            buildUrl: record.source.buildUrl ?? null,
            buildLabel: record.source.buildLabel ?? null,
            dependenciesJson,
            createdAt: new Date(record.createdAt),
            expiresAt: new Date(record.expiresAt),
            committedAt: record.committedAt !== undefined ? new Date(record.committedAt) : null,
        };
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // where staged and published bytes are kept.
    private readonly blobStore: BlobStore;
    // where a commit records what it published.
    private readonly catalog: Catalog;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(blobStore: BlobStore) {
        this.blobStore = blobStore;
        this.catalog = new Catalog();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // make a newly opened transaction, which has no files yet, in the caller's transaction.
    create(entityManager: EntityManager, transaction: Transaction): void {
        TransactionEntity.create(entityManager, TransactionStore.entityInput(transaction));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction with its staged files, read in the caller's transaction.
    async load(entityManager: EntityManager, id: string): Promise<Transaction> {
        TransactionStore.requireId(id);
        const found: TransactionEntity | null = await TransactionEntity.findById(entityManager, id);
        const result: Transaction = await this.withFiles(entityManager, found);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction with its staged files, its row locked for the rest of the caller's transaction, so that requests
    // that change it take turns.
    async loadForUpdate(entityManager: EntityManager, id: string): Promise<Transaction> {
        TransactionStore.requireId(id);
        const found: TransactionEntity | null = await TransactionEntity.findByIdForUpdate(entityManager, id);
        const result: Transaction = await this.withFiles(entityManager, found);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the transaction a row stands for, with its staged files; a missing row is a missing transaction.
    private async withFiles(entityManager: EntityManager, found: TransactionEntity | null): Promise<Transaction> {
        if (found === null) {
            throw new TransactionError(404, "transaction_not_found");
        }
        const files: TransactionFileEntity[] = await TransactionFileEntity.listByTransaction(entityManager, found.id);
        const result: Transaction = TransactionStore.transaction(found, files.map((row) => TransactionStore.file(row)));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // take the transaction's state and source information into its row; its files are written one at a time by
    // writeFile. The caller's transaction stores the change.
    async save(entityManager: EntityManager, transaction: Transaction): Promise<void> {
        const found: TransactionEntity | null = await TransactionEntity.findById(entityManager, transaction.id);
        if (found === null) {
            throw new TransactionError(404, "transaction_not_found");
        }
        found.update(TransactionStore.entityInput(transaction));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store the bytes, then stage the file and forget the staged files it makes stale in the caller's transaction, so a
    // failed write leaves the manifest as it was.
    async writeFile(entityManager: EntityManager, transaction: Transaction, file: TransactionFile, buffer: Buffer, stale: string[]): Promise<void> {
        TransactionStore.requireValidPath(file.path);
        const sha256: string = await this.blobStore.put(buffer);
        if (sha256 !== file.sha256) {
            throw new Error("staged_file_mismatch");
        }
        await TransactionFileEntity.stage(entityManager, transaction.id, file, stale);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read only files in the transaction's manifest; the blob store checks the bytes against their hash.
    async readFile(transaction: Transaction, filePath: string): Promise<Buffer> {
        const saved: TransactionFile | undefined = transaction.files.find((file) => file.path === filePath);
        if (!saved) {
            throw new TransactionError(400, "missing_artifacts", [filePath]);
        }
        let result: Buffer;
        try {
            result = await this.blobStore.get(saved.sha256);
        }
        catch {
            throw new TransactionError(400, "staged_file_changed", [filePath]);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // prepare a repository for the first upload to it, in the caller's transaction.
    async prepareRepository(entityManager: EntityManager, mount: Mount): Promise<void> {
        await this.catalog.prepareRepository(entityManager, mount);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // make commits to the repositories the transaction writes to take turns, for the rest of the caller's transaction.
    async lockRepositories(entityManager: EntityManager, transaction: Transaction): Promise<void> {
        await this.catalog.lockRepositories(entityManager, transaction);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record what the committed transaction published, its resolved dependencies, and its committed state in the
    // caller's transaction, which stores all of them together or none of them. A commit that loses a race with another
    // one publishing the same package, version or path is refused as a conflict, here or when the caller's transaction
    // commits.
    async complete(
        entityManager: EntityManager,
        transaction: Transaction,
        sealedModules: ReadonlySet<string>,
        resolvedDependencies: ReadonlyArray<{owner: ArtifactDependencyOwner; items: ResolvedDependencyItem[]}> = [],
    ): Promise<void> {
        try {
            if (transaction.groups().length > 0) {
                await this.catalog.record(entityManager, transaction, sealedModules);
            }
            for (const entry of resolvedDependencies) {
                await ArtifactDependencyEntity.replaceForArtifact(entityManager, entry.owner, entry.items);
            }
            await this.save(entityManager, transaction);
        }
        catch (error: unknown) {
            throw TransactionError.ofDatabase(error);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the open transactions, which cleanup expires once their window has passed; their staged files are read in one
    // query, however many transactions are open.
    async open(entityManager: EntityManager): Promise<Transaction[]> {
        const result: Transaction[] = [];
        const found: TransactionEntity[] = await TransactionEntity.listOpen(entityManager);
        const transactionIds: string[] = found.map((row) => row.id);
        const files: TransactionFileEntity[] = await TransactionFileEntity.listByTransactions(entityManager, transactionIds);
        const filesByTransaction: Map<string, TransactionFile[]> = new Map(transactionIds.map((transactionId) => [transactionId, []]));
        for (const file of files) {
            filesByTransaction.get(file.transactionId)!.push(TransactionStore.file(file));
        }
        for (const row of found) {
            try {
                result.push(TransactionStore.transaction(row, filesByTransaction.get(row.id)!));
            }
            catch (error: unknown) {
                console.error("unreadable transaction record", row.id, error instanceof Error ? error.message : "unknown");
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // of the given blobs, those neither published nor staged by an open transaction, read in the caller's transaction.
    async unreferenced(entityManager: EntityManager, sha256s: string[]): Promise<string[]> {
        const published: CatalogFileEntity[] = await CatalogFileEntity.listBySha256s(entityManager, sha256s);
        const staged: TransactionFileEntity[] = await TransactionFileEntity.listBySha256s(entityManager, sha256s);
        const stagers: TransactionEntity[] = await TransactionEntity.listOpenByIds(entityManager, staged.map((file) => file.transactionId));
        const stillOpen: Set<string> = new Set(stagers.map((stager) => stager.id));
        const referenced: Set<string> = new Set([
            ...published.map((file) => file.sha256),
            ...staged.filter((file) => stillOpen.has(file.transactionId)).map((file) => file.sha256),
        ]);
        const result: string[] = sha256s.filter((sha256) => !referenced.has(sha256));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove blobs nothing refers to that were last written before the grace period; the caller says, for each batch of
    // blobs, which of them nothing refers to, in a transaction of its own. Returns how many were removed.
    async sweepBlobs(unreferenced: (sha256s: string[]) => Promise<string[]>, now: number = Date.now()): Promise<number> {
        const result: number = await this.blobStore.sweep(new Date(now - TransactionStore.blobGracePeriodMs), unreferenced);
        return result;
    }
}
