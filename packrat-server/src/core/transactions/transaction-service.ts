// this is the single upload lifecycle. Every operation works in the database transaction its entry point opened (a
// request, a command, a step of cleanup) and is handed as its first parameter. An operation that changes a transaction
// locks its row first, so that uploads, commit and cancellation of one transaction take turns, in this process and in
// any other. A commit also locks the repositories it writes to before it validates, so that two commits to one
// repository take turns; the catalog's unique keys refuse whatever still races past that.
import * as crypto from "node:crypto";
import * as z from "zod";
import type {EntityManager} from "@mikro-orm/sql";
import {Actor} from "@/core/auth/actor";
import * as artifactDependencyModule from "@/core/dependencies/artifact-dependency-entity";
import {ArtifactDependencyEntity, StagedDependencyBundleSchema} from "@/core/dependencies/artifact-dependency-entity";
import type {
    ArtifactDependencyOwner,
    ArtifactFormat,
    ResolvedDependencyItem,
    StagedDependencyBundle,
} from "@/core/dependencies/artifact-dependency-entity";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import {TransactionError, Transaction, TransactionFile, TransactionGroup} from "@/core/transactions/transaction";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {CommittedArtifactTarget, TransactionParticipant} from "@/core/transactions/transaction-participant";
import type {AcceptedUpload, IncomingFile, TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {Mount} from "@/core/namespace/mount";
import type {TransactionStore} from "@/core/transactions/transaction-store";

// =====================================================================================================================
// parsed provenance and resolved dependency bundles accepted by POST /transactions and PATCH /transactions/:id/metadata.
type ParsedTransactionMetadata = {
    source: TransactionSource | null;
    dependencies: StagedDependencyBundle[] | null;
};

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
    // parse a JSON body carrying provenance fields and/or per-artifact resolved dependency bundles, requiring at least
    // one field when isRequired is true.
    private static parseMetadataBody(body: unknown, isRequired: boolean): ParsedTransactionMetadata {
        const fields: {
            githubCommit?: unknown;
            githubRepo?: unknown;
            buildUrl?: unknown;
            buildLabel?: unknown;
            dependencies?: unknown;
        } = typeof body === "object" && body !== null ? body : {};
        const hasCommitOrRepo: boolean = fields.githubCommit !== undefined || fields.githubRepo !== undefined;
        const hasBuildFields: boolean = fields.buildUrl !== undefined || fields.buildLabel !== undefined;
        const hasSourceField: boolean = hasCommitOrRepo || hasBuildFields;
        const hasDependenciesField: boolean = fields.dependencies !== undefined;

        if (!hasSourceField && !hasDependenciesField && isRequired) {
            throw new TransactionError(
                400,
                "invalid_request",
                ["Give githubCommit, githubRepo, buildUrl, buildLabel, or dependencies."],
            );
        }

        let source: TransactionSource | null = null;
        if (hasSourceField) {
            const traceability: GitHubTraceability = new GitHubTraceability(
                fields.githubCommit,
                fields.githubRepo,
                fields.buildUrl,
                fields.buildLabel,
            );
            source = traceability.toTransactionSource();
        }

        let dependencies: StagedDependencyBundle[] | null = null;
        if (hasDependenciesField) {
            const parsedBundles: z.ZodSafeParseResult<StagedDependencyBundle[]> =
                z.array(StagedDependencyBundleSchema).safeParse(fields.dependencies);
            if (!parsedBundles.success) {
                throw new TransactionError(
                    400,
                    "invalid_dependencies",
                    parsedBundles.error.issues.map((issue) => `${issue.path.join(".") || "dependencies"}: ${issue.message}`),
                );
            }
            dependencies = parsedBundles.data;
        }

        const result: ParsedTransactionMetadata = {
            source,
            dependencies,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check whether a module name is one of the known artifact formats supporting resolved dependency rows.
    private static isArtifactFormat(moduleName: string): moduleName is ArtifactFormat {
        const formats: readonly string[] = artifactDependencyModule.ARTIFACT_FORMATS;
        const result: boolean = formats.includes(moduleName);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // match every staged dependency bundle against the artifacts actually committed in this transaction.
    private static resolveDependencyPlan(
        transaction: Transaction,
        committedTargets: CommittedArtifactTarget[],
        autoExtractedByGroupKey: Map<string, {target: CommittedArtifactTarget; items: ResolvedDependencyItem[]}>,
    ): Array<{owner: ArtifactDependencyOwner; items: ResolvedDependencyItem[]}> {
        const targetByAcceptedKey: Map<string, CommittedArtifactTarget> = new Map();
        for (const target of committedTargets) {
            const pkgKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(target.format, target.packageName);
            for (const acceptedVersion of target.acceptedVersions) {
                const verKey: string = ArtifactDependencyEntity.normalizeVersionKey(acceptedVersion, target.format);
                targetByAcceptedKey.set(`${target.mountPath}\0${pkgKey}\0${verKey}`, target);
            }
        }

        const plannedByCanonicalOwnerKey: Map<string, {owner: ArtifactDependencyOwner; items: ResolvedDependencyItem[]}> =
            new Map();
        const unmatchedProblems: string[] = [];

        for (const bundle of transaction.dependencies) {
            const lookupKey: string = ArtifactDependencyEntity.bundleTargetKey(bundle);
            const matchedTarget: CommittedArtifactTarget | undefined = targetByAcceptedKey.get(lookupKey);
            if (matchedTarget === undefined) {
                const mount: Mount = ArtifactDependencyEntity.mountOfBundle(bundle);
                unmatchedProblems.push(
                    `Dependency bundle for ${mount.path} ${bundle.packageName}@${bundle.version} does not match any artifact staged in this transaction.`,
                );
            }
            else {
                const canonicalPkgKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(
                    matchedTarget.format,
                    matchedTarget.packageName,
                );
                const canonicalVerKey: string = ArtifactDependencyEntity.normalizeVersionKey(
                    matchedTarget.canonicalVersion,
                    matchedTarget.format,
                );
                const ownerKey: string = `${matchedTarget.mountPath}\0${canonicalPkgKey}\0${canonicalVerKey}`;
                const displayPackageName: string = matchedTarget.format === "oci"
                    ? matchedTarget.packageName
                    : ArtifactDependencyEntity.normalizeDisplayName(bundle.format, bundle.packageName);
                plannedByCanonicalOwnerKey.set(ownerKey, {
                    owner: {
                        mountPath: matchedTarget.mountPath,
                        format: matchedTarget.format,
                        packageName: displayPackageName,
                        version: matchedTarget.canonicalVersion,
                        transactionId: transaction.id,
                    },
                    items: bundle.dependencies,
                });
            }
        }

        if (unmatchedProblems.length > 0) {
            throw new TransactionError(400, "unmatched_dependency_bundle", unmatchedProblems);
        }

        for (const [ownerKey, extracted] of autoExtractedByGroupKey.entries()) {
            if (!plannedByCanonicalOwnerKey.has(ownerKey) && extracted.items.length > 0) {
                plannedByCanonicalOwnerKey.set(ownerKey, {
                    owner: {
                        mountPath: extracted.target.mountPath,
                        format: extracted.target.format,
                        packageName: ArtifactDependencyEntity.normalizeDisplayName(
                            extracted.target.format,
                            extracted.target.packageName,
                        ),
                        version: extracted.target.canonicalVersion,
                        transactionId: transaction.id,
                    },
                    items: extracted.items,
                });
            }
        }

        const result: Array<{owner: ArtifactDependencyOwner; items: ResolvedDependencyItem[]}> = [
            ...plannedByCanonicalOwnerKey.values(),
        ];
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
    // non-catalog modules (such as OCI) participating in the shared transaction lifecycle.
    private readonly participants: readonly TransactionParticipant[];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        transactionStore: TransactionStore,
        available: TransactionPublisher[],
        participants: TransactionParticipant[] = [],
    ) {
        this.transactionStore = transactionStore;
        this.publishers = new Map(available.map((publisher) => [publisher.moduleName, publisher]));
        this.sealedModules = new Set(
            available.filter((publisher) => publisher.areVersionsSealed).map((publisher) => publisher.moduleName),
        );
        this.participants = [...participants];
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction opens with no files and optional initial build provenance / dependency metadata; what it may
    // contain is decided write by write.
    begin(entityManager: EntityManager, actor: Actor, initialMetadataBody?: unknown): Transaction {
        const result: Transaction = Transaction.create(TransactionService.ownerIdOf(actor), actor.label());
        const parsed: ParsedTransactionMetadata = TransactionService.parseMetadataBody(initialMetadataBody, false);
        if (parsed.source !== null) {
            result.updateSource(parsed.source);
        }
        if (parsed.dependencies !== null) {
            result.updateDependencies(parsed.dependencies);
        }
        this.transactionStore.create(entityManager, result);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // status reports describe received files (including staged OCI manifests) without advancing publication; an upload
    // whose window has passed is reported, and stored, as expired.
    async inspect(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const loaded: Transaction = await this.owned(entityManager, id, actor);
        await this.expireWhenDue(entityManager, loaded);
        const extraFiles: TransactionFile[] = await this.collectParticipantFiles(entityManager, loaded.id);
        const result: Transaction = loaded.withParticipantFiles(extraFiles);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verify and lock an open transaction for a non-catalog participant (such as OCI /v2/transactions/:id/<repo>/...),
    // checking both transaction ownership/open state and actor publish permission for namespacePath.
    async authorizeParticipantWrite(
        entityManager: EntityManager,
        id: string,
        actor: Actor,
        namespacePath: string,
    ): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        this.requireOpen(result);
        TransactionService.requireWritable(actor, namespacePath);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verify an open transaction for an intra-transaction read by its owner (such as Docker Buildx HEAD/GET checks on
    // /v2/transactions/:id/<repo>/... before commit).
    async authorizeParticipantRead(
        entityManager: EntityManager,
        id: string,
        actor: Actor,
        namespacePath: string,
    ): Promise<Transaction> {
        const result: Transaction = await this.transactionStore.load(entityManager, id);
        if (result.ownerId !== TransactionService.ownerIdOf(actor)) {
            throw new TransactionError(403, "transaction_forbidden");
        }
        this.requireOpen(result);
        TransactionService.requireWritable(actor, namespacePath);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // write files under one mount; the module owning it checks each file and says which package version it belongs to.
    async stage(
        entityManager: EntityManager,
        id: string,
        actor: Actor,
        mount: Mount,
        files: IncomingFile[],
    ): Promise<Transaction> {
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
    // provenance and per-artifact resolved dependency lists can be attached or updated while the transaction is open.
    async updateSource(entityManager: EntityManager, id: string, actor: Actor, body: unknown): Promise<Transaction> {
        const loaded: Transaction = await this.owned(entityManager, id, actor);
        this.requireOpen(loaded);
        const parsed: ParsedTransactionMetadata = TransactionService.parseMetadataBody(body, true);
        if (parsed.source !== null) {
            loaded.updateSource(parsed.source);
        }
        if (parsed.dependencies !== null) {
            loaded.updateDependencies(parsed.dependencies);
        }
        await this.transactionStore.save(entityManager, loaded);
        const extraFiles: TransactionFile[] = await this.collectParticipantFiles(entityManager, loaded.id);
        const result: Transaction = loaded.withParticipantFiles(extraFiles);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // only this operation publishes: it validates every group and participant, promotes staged content, and records the
    // whole transaction and its resolved dependency graph in the caller's database transaction. Retrying success simply
    // returns the saved record; a refused commit leaves the transaction open.
    async commit(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const loaded: Transaction = await this.owned(entityManager, id, actor);
        const participantFiles: TransactionFile[] = await this.collectParticipantFiles(entityManager, loaded.id);
        if (loaded.status !== "committed") {
            for (const file of loaded.files) {
                TransactionService.requireWritable(actor, file.path);
            }
            for (const file of participantFiles) {
                TransactionService.requireWritable(actor, file.path);
            }
            this.requireOpen(loaded);
            const groups: TransactionGroup[] = loaded.groups();
            if (groups.length === 0 && participantFiles.length === 0) {
                throw new TransactionError(400, "missing_artifacts");
            }

            const committedTargets: CommittedArtifactTarget[] = [];
            const autoExtractedByGroupKey: Map<
                string,
                {target: CommittedArtifactTarget; items: ResolvedDependencyItem[]}
            > = new Map();

            if (groups.length > 0) {
                await this.transactionStore.lockRepositories(entityManager, loaded);
                for (const group of groups) {
                    const groupPublisher: TransactionPublisher = this.publisher(group.mount);
                    await groupPublisher.validate(entityManager, loaded, group, this.transactionStore);
                    if (TransactionService.isArtifactFormat(group.mount.moduleName)) {
                        const target: CommittedArtifactTarget = {
                            mountPath: group.mount.path,
                            format: group.mount.moduleName,
                            packageName: group.package.name,
                            canonicalVersion: group.package.version,
                            acceptedVersions: [group.package.version],
                        };
                        committedTargets.push(target);
                        if (groupPublisher.extractDependencies !== undefined) {
                            const extractedItems: ResolvedDependencyItem[] = await groupPublisher.extractDependencies(
                                loaded,
                                group,
                                this.transactionStore,
                            );
                            const pkgKey: string = ArtifactDependencyEntity.normalizeCoordinateKey(
                                target.format,
                                target.packageName,
                            );
                            const verKey: string = ArtifactDependencyEntity.normalizeVersionKey(
                                target.canonicalVersion,
                                target.format,
                            );
                            autoExtractedByGroupKey.set(`${target.mountPath}\0${pkgKey}\0${verKey}`, {
                                target,
                                items: extractedItems,
                            });
                        }
                    }
                }
            }

            for (const participant of this.participants) {
                const participantTargets: CommittedArtifactTarget[] = await participant.commit(entityManager, loaded);
                committedTargets.push(...participantTargets);
            }

            const dependencyPlan: Array<{owner: ArtifactDependencyOwner; items: ResolvedDependencyItem[]}> =
                TransactionService.resolveDependencyPlan(loaded, committedTargets, autoExtractedByGroupKey);

            loaded.complete();
            await this.transactionStore.complete(entityManager, loaded, this.sealedModules, dependencyPlan);
        }
        const result: Transaction = loaded.withParticipantFiles(participantFiles);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // cancellation discards staging and never removes published packages.
    async cancel(entityManager: EntityManager, id: string, actor: Actor): Promise<Transaction> {
        const result: Transaction = await this.owned(entityManager, id, actor);
        if (result.status !== "cancelled") {
            this.requireOpen(result);
            for (const participant of this.participants) {
                await participant.discard(entityManager, result.id);
            }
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
            for (const participant of this.participants) {
                await participant.discard(entityManager, transaction.id);
            }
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
    // collect virtual TransactionFile entries from every registered non-catalog participant.
    private async collectParticipantFiles(
        entityManager: EntityManager,
        transactionId: string,
    ): Promise<TransactionFile[]> {
        const result: TransactionFile[] = [];
        for (const participant of this.participants) {
            const files: TransactionFile[] = await participant.stagedFiles(entityManager, transactionId);
            result.push(...files);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check one file and stage it in the transaction.
    private async stageFile(
        entityManager: EntityManager,
        transaction: Transaction,
        actor: Actor,
        mount: Mount,
        file: IncomingFile,
    ): Promise<void> {
        const transactionPublisher: TransactionPublisher = this.publisher(mount);
        const namespacePath: string = mount.resolve(file.path);
        TransactionService.requireWritable(actor, namespacePath);
        const doesDifferOnlyInCase: boolean = transaction.files.some(
            (saved) => saved.path !== namespacePath && saved.path.toLowerCase() === namespacePath.toLowerCase(),
        );
        if (doesDifferOnlyInCase) {
            throw new TransactionError(400, "invalid_file_name");
        }
        const accepted: AcceptedUpload = await transactionPublisher.inspect(
            entityManager,
            transaction,
            mount,
            file,
            this.transactionStore,
        );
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
}
