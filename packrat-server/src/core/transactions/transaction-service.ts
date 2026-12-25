// this is the single upload lifecycle. Every operation works in the database transaction its entry point opened (a
// request, a command, a step of cleanup) and is handed as its first parameter. An operation that changes a transaction
// locks its row first, so that uploads, commit and cancellation of one transaction take turns, in this process and in
// any other. A commit also locks the repositories it writes to before it validates, so that two commits to one
// repository take turns; the catalog's unique keys refuse whatever still races past that.
import * as crypto from "node:crypto";
import type {EntityManager} from "@mikro-orm/sql";
import {Actor} from "@/core/auth/actor";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import {TransactionError, Transaction, TransactionFile, TransactionGroup} from "@/core/transactions/transaction";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {AcceptedUpload, IncomingFile, TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {Mount} from "@/core/namespace/mount";
import type {TransactionStore} from "@/core/transactions/transaction-store";

// =====================================================================================================================
export class TransactionService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // a transaction belongs to the API key that opened it, the signed-in user, or the system task, not to a display
    // name.
    static ownerIdOf(actor: Actor): string {
        let result: string;
        if (actor.kind === "api_key_user") {
            result = `key:${actor.apiKeyId}`;
        }
        else if (actor.kind === "system") {
            result = `system:${actor.loginName}`;
        }
        else {
            result = `user:${actor.userId}`;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse a write to a path outside the actor's repositories.
    private static requireWritable(actor: Actor, namespacePath: string): void {
        if (!actor.canWrite(namespacePath)) {
            throw new TransactionError(403, "upload_forbidden", [`This key may not publish to ${namespacePath}.`]);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse a JSON body carrying provenance fields, requiring at least one field when isRequired is true.
    private static parseSourceBody(body: unknown, isRequired: boolean): TransactionSource | null {
        let result: TransactionSource | null = null;
        const fields: {
            githubCommit?: unknown;
            githubRepo?: unknown;
            buildUrl?: unknown;
            buildLabel?: unknown;
        } = typeof body === "object" && body !== null ? body : {};
        const hasCommitOrRepo: boolean = fields.githubCommit !== undefined || fields.githubRepo !== undefined;
        const hasBuildFields: boolean = fields.buildUrl !== undefined || fields.buildLabel !== undefined;
        const hasAnyField: boolean = hasCommitOrRepo || hasBuildFields;
        if (!hasAnyField) {
            if (isRequired) {
                throw new TransactionError(
                    400,
                    "invalid_request",
                    ["Give githubCommit, githubRepo, buildUrl, or buildLabel."],
                );
            }
        }
        else {
            const source: GitHubTraceability = new GitHubTraceability(
                fields.githubCommit,
                fields.githubRepo,
                fields.buildUrl,
                fields.buildLabel,
            );
            result = source.toTransactionSource();
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // persistence for transaction records and their staged files.
    readonly transactionStore: TransactionStore;
    // each module's publisher, by module name.
    private readonly publishers: Map<string, TransactionPublisher>;
    // the modules whose published versions take no files from a later transaction.
    private readonly sealedModules: ReadonlySet<string>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(transactionStore: TransactionStore, available: TransactionPublisher[]) {
        this.transactionStore = transactionStore;
        this.publishers = new Map(available.map((publisher) => [publisher.moduleName, publisher]));
        this.sealedModules = new Set(available.filter((publisher) => publisher.areVersionsSealed).map((publisher) => publisher.moduleName));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the publisher of the module owning a mount; a disabled or unknown module accepts no writes.
    private publisher(mount: Mount): TransactionPublisher {
        const result: TransactionPublisher | undefined = this.publishers.get(mount.moduleName);
        if (!result) {
            throw new TransactionError(404, "unknown_mount");
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the transaction, locked for the rest of the caller's transaction, when the actor owns it; every operation is
    // authenticated, including inspection and retries of an already committed upload.
    private async owned(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const result: Transaction = await this.transactionStore.loadForUpdate(entityManager, id);
        if (result.ownerId !== TransactionService.ownerIdOf(actor)) {
            throw new TransactionError(403, "transaction_forbidden");
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // an open transaction whose window has passed is expired, which the caller's transaction stores.
    private async expireWhenDue(entityManager: EntityManager, transaction: Transaction): Promise<void> {
        const hasExpired: boolean = transaction.status === "open" && transaction.isExpired();
        if (hasExpired) {
            transaction.stop("expired");
            await this.transactionStore.save(entityManager, transaction);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse an operation on a transaction that is not open, or whose window has passed.
    private requireOpen(transaction: Transaction): void {
        transaction.requireOpen();
        if (transaction.isExpired()) {
            throw new TransactionError(410, "transaction_expired");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction opens with no files and optional initial build provenance; what it may contain is decided write by write.
    begin(entityManager: EntityManager, actor: Actor, initialSourceBody?: unknown): Transaction {
        const result: Transaction = Transaction.create(TransactionService.ownerIdOf(actor), actor.label());
        const initialSource: TransactionSource | null = TransactionService.parseSourceBody(initialSourceBody, false);
        if (initialSource !== null) {
            result.updateSource(initialSource);
        }
        this.transactionStore.create(entityManager, result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // status reports describe received files without advancing publication; an upload whose window has passed is
    // reported, and stored, as expired.
    async inspect(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        await this.expireWhenDue(entityManager, result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check one file and stage it in the transaction.
    private async stageFile(entityManager: EntityManager, transaction: Transaction, actor: Actor, mount: Mount, file: IncomingFile): Promise<void> {
        const transactionPublisher: TransactionPublisher = this.publisher(mount);
        const namespacePath: string = mount.resolve(file.path);
        TransactionService.requireWritable(actor, namespacePath);
        const doesDifferOnlyInCase: boolean = transaction.files.some((saved) => saved.path !== namespacePath && saved.path.toLowerCase() === namespacePath.toLowerCase());
        if (doesDifferOnlyInCase) {
            throw new TransactionError(400, "invalid_file_name");
        }
        const accepted: AcceptedUpload = await transactionPublisher.inspect(entityManager, transaction, mount, file, this.transactionStore);
        let mergedSource: TransactionSource | null = null;
        if (accepted.defaultSource !== undefined) {
            const current: TransactionSource = transaction.source;
            const defaultsToApply: TransactionSource = {
                ...(current.githubCommit === undefined && accepted.defaultSource.githubCommit !== undefined
                    ? {githubCommit: accepted.defaultSource.githubCommit}
                    : {}),
                ...(current.githubRepo === undefined && accepted.defaultSource.githubRepo !== undefined
                    ? {githubRepo: accepted.defaultSource.githubRepo}
                    : {}),
            };
            if (GitHubTraceability.hasAnyField(defaultsToApply)) {
                mergedSource = defaultsToApply;
            }
        }
        if (file.source !== undefined) {
            mergedSource = {
                ...(mergedSource ?? {}),
                ...file.source,
            };
        }
        if (mergedSource !== null) {
            transaction.updateSource(mergedSource);
            await this.transactionStore.save(entityManager, transaction);
        }

        // the file and the staged files it makes stale, such as old checksums, change together.
        const stale: string[] = (accepted.invalidate ?? []).map((relative) => mount.resolve(relative));
        const received: TransactionFile = {
            path: namespacePath,
            size: file.buffer.length,
            sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"),
            package: accepted.package,
        };
        await this.transactionStore.writeFile(entityManager, transaction, received, file.buffer, stale);
        transaction.forget(stale);
        transaction.received(received);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // write files under one mount; the module owning it checks each file and says which package version it belongs to.
    async stage(entityManager: EntityManager, id: string, actor: Actor, mount: Mount, files: IncomingFile[]): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        this.requireOpen(result);
        this.publisher(mount);
        if (files.length === 0) {
            throw new TransactionError(400, "no_artifacts");
        }
        await this.transactionStore.prepareRepository(entityManager, mount);
        for (const file of files) {
            await this.stageFile(entityManager, result, actor, mount, file);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // source information can change while the transaction is open.
    async updateSource(entityManager: EntityManager, id: string, actor: Actor, body: unknown): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        this.requireOpen(result);
        const parsedSource: TransactionSource | null = TransactionService.parseSourceBody(body, true);
        if (parsedSource !== null) {
            result.updateSource(parsedSource);
        }
        await this.transactionStore.save(entityManager, result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // only this operation publishes: it validates every group and records the whole transaction in the catalog in the
    // caller's transaction, which publishes it when it commits. The committer must still be allowed to write every file
    // it publishes, and retrying success simply returns the saved record. A refused commit leaves the transaction open,
    // since the caller's transaction then stores nothing.
    async commit(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        if (result.status !== "committed") {
            for (const file of result.files) {
                TransactionService.requireWritable(actor, file.path);
            }
            this.requireOpen(result);
            const groups: TransactionGroup[] = result.groups();
            if (groups.length === 0) {
                throw new TransactionError(400, "missing_artifacts");
            }
            await this.transactionStore.lockRepositories(entityManager, result);
            for (const group of groups) {
                await this.publisher(group.mount).validate(entityManager, result, group, this.transactionStore);
            }
            result.complete();
            await this.transactionStore.complete(entityManager, result, this.sealedModules);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // cancellation discards staging and never removes published packages.
    async cancel(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        if (result.status !== "cancelled") {
            this.requireOpen(result);
            result.stop("cancelled");
            await this.transactionStore.save(entityManager, result);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // expire the abandoned open uploads, in the caller's transaction.
    async expireAbandoned(entityManager: EntityManager): Promise<void> {
        for (const transaction of await this.transactionStore.open(entityManager)) {
            await this.expireWhenDue(entityManager, transaction);
        }
    }
}
