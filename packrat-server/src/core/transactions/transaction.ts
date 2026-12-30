// this is a container for a set of related writes. It has no format and no target: each file is written to a path in
// the namespace, and the module owning that path's mount says which package version the file belongs to. At commit the
// files are grouped by mount and package version, and each group is validated and published by its module.
import * as crypto from "node:crypto";
import * as z from "zod";
import {UniqueConstraintViolationException} from "@mikro-orm/core";
import {ArtifactDependencyEntity, StagedDependencyBundleSchema} from "@/core/dependencies/artifact-dependency-entity";
import type {StagedDependencyBundle} from "@/core/dependencies/artifact-dependency-entity";
import {Mount} from "@/core/namespace/mount";

// =====================================================================================================================
// one package version, in terms every module shares.
export type PackageVersion = {
    // the package name; a module whose names have several parts joins them with "/", as Maven's groupId/artifactId.
    name: string;
    // the package version, as the module writes it.
    version: string;
};

// =====================================================================================================================
// one received file, described by the bytes actually received rather than by the client's declaration.
export type TransactionFile = {
    // the file's absolute path in the namespace, such as /maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar.
    path: string;
    size: number;
    sha256: string;
    // the package version the owning module said this file belongs to.
    package: PackageVersion;
};

// =====================================================================================================================
// where the uploaded files were built from; every field is optional.
export type TransactionSource = {
    // the Git commit the files were built from.
    githubCommit?: string;
    // the GitHub repository holding that commit.
    githubRepo?: string;
    // the HTTPS URL of the CI build or workflow run that produced the files.
    buildUrl?: string;
    // optional short display label for the CI build run.
    buildLabel?: string;
};

// =====================================================================================================================
export class TransactionError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // the error to report for a failure of the database during a commit: losing a race with another commit that
    // published the same package, version or path is a conflict; any other failure is passed on as it is.
    static ofDatabase(error: unknown): unknown {
        let result: unknown = error;
        if (error instanceof UniqueConstraintViolationException) {
            result = new TransactionError(409, "publication_conflict", ["Another transaction published the same files at the same time."]);
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // HTTP status returned for this failure.
    readonly status: number;
    // per-field validation detail messages.
    readonly problems: string[];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(status: number, message: string, problems: string[] = []) {
        super(message);
        this.status = status;
        this.problems = problems;
    }
}

// =====================================================================================================================
// the files of one package version under one mount, which its module validates and publishes as a whole.
export class TransactionGroup {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the repository the files were written to.
    readonly mount: Mount;
    // the package version they belong to.
    readonly package: PackageVersion;
    // the files, in the order they were received.
    readonly files: TransactionFile[];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(mount: Mount, packageVersion: PackageVersion, files: TransactionFile[]) {
        this.mount = mount;
        this.package = packageVersion;
        this.files = files;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a stable key naming this package version in its repository, used for locks and staging folders.
    get key(): string {
        return `${this.mount.path}:${this.package.name.toLowerCase()}:${this.package.version}`;
    }
}

// =====================================================================================================================
export class Transaction {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly packageSchema = z.object({
        name: z.string().min(1),
        version: z.string().min(1),
    });
    // these are actual received bytes, not a client's unverified declaration.
    private static readonly fileSchema = z.object({
        path: z.string().startsWith("/"),
        size: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        package: Transaction.packageSchema,
    });
    private static readonly sourceSchema = z.object({
        githubCommit: z.string().optional(),
        githubRepo: z.string().optional(),
        buildUrl: z.string().optional(),
        buildLabel: z.string().optional(),
    });
    static readonly schema = z.object({
        schema: z.literal("packrat.v1.transaction"),
        id: z.uuid(),
        ownerId: z.string().min(1),
        actorLabel: z.string().min(1),
        status: z.enum(["open", "committed", "cancelled", "expired"]),
        createdAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        committedAt: z.iso.datetime().optional(),
        source: Transaction.sourceSchema,
        dependencies: z.array(StagedDependencyBundleSchema).optional(),
        files: z.array(Transaction.fileSchema),
    });

    // -----------------------------------------------------------------------------------------------------------------
    // create the same 24-hour upload window for every transaction; files are written to it afterwards.
    static create(ownerId: string, actorLabel: string, now: number = Date.now()): Transaction {
        const result: Transaction = new Transaction({
            schema: "packrat.v1.transaction",
            id: crypto.randomUUID(),
            ownerId,
            actorLabel,
            status: "open",
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 86400000).toISOString(),
            source: {},
            files: [],
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly record: z.infer<typeof Transaction.schema>;

    // -----------------------------------------------------------------------------------------------------------------
    // validate saved records before trusting their status or file descriptions.
    constructor(value: unknown) {
        this.record = Transaction.schema.parse(structuredClone(value));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return the unique ID used in control requests and upload URLs.
    get id(): string {
        return this.record.id;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return the stable user or CI identity allowed to operate this transaction.
    get ownerId(): string {
        return this.record.ownerId;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return the readable publisher label saved with the packages.
    get actorLabel(): string {
        return this.record.actorLabel;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return the current lifecycle state.
    get status(): z.infer<typeof Transaction.schema>["status"] {
        return this.record.status;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return where the files were built from, as far as the client said.
    get source(): TransactionSource {
        return { ...this.record.source };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return a detached copy of per-artifact resolved dependency bundles staged on this transaction.
    get dependencies(): StagedDependencyBundle[] {
        const current: StagedDependencyBundle[] = this.record.dependencies ?? [];
        const result: StagedDependencyBundle[] = current.map((bundle) => structuredClone(bundle));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return a copy of accepted file reports; callers cannot edit internal state.
    get files(): TransactionFile[] {
        return this.record.files.map((file) => structuredClone(file));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return a detached Transaction view combining catalog-staged files with virtual files from TransactionParticipants.
    withParticipantFiles(participantFiles: TransactionFile[]): Transaction {
        let result: Transaction = this;
        if (participantFiles.length > 0) {
            result = new Transaction({
                ...this.toJSON(),
                files: [...this.files, ...participantFiles],
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the accepted files grouped by mount and package version, in the order each group was first written.
    groups(): TransactionGroup[] {
        const byKey: Map<string, TransactionGroup> = new Map();
        for (const file of this.files) {
            const mount: Mount = Mount.ofPath(file.path);
            const candidate: TransactionGroup = new TransactionGroup(mount, file.package, []);
            const group: TransactionGroup = byKey.get(candidate.key) ?? candidate;
            group.files.push(file);
            byKey.set(group.key, group);
        }
        const result: TransactionGroup[] = [...byKey.values()];
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check expiry at the exact deadline, not one instant later.
    isExpired(now: number = Date.now()): boolean {
        return now >= Date.parse(this.record.expiresAt);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // prevent uploads, cancellation and a second publication once the transaction has stopped.
    requireOpen(): void {
        if (this.status === "expired") {
            throw new TransactionError(410, "transaction_expired");
        }
        if (this.status !== "open") {
            throw new TransactionError(409, "transaction_not_open");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove dependent checksums before replacing file bytes, so a failed write cannot leave trusted old hashes.
    forget(paths: string[]): void {
        this.requireOpen();
        this.record.files = this.record.files.filter((file) => !paths.includes(file.path));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // save the hash and size calculated from the bytes we actually received.
    received(file: TransactionFile): void {
        this.requireOpen();
        this.record.files = this.record.files.filter((saved) => saved.path !== file.path);
        this.record.files.push(Transaction.fileSchema.parse(file));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // add or replace source information while the upload is open; fields not given keep their values.
    updateSource(source: TransactionSource): void {
        this.requireOpen();
        this.record.source = Transaction.sourceSchema.parse({
            ...this.record.source,
            ...source,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // replace the staged per-artifact resolved dependency bundles while the transaction is open, deduplicating by
    // mount+package+version within the supplied array (passing [] clears previously staged bundles).
    updateDependencies(bundles: StagedDependencyBundle[]): void {
        this.requireOpen();
        const byTargetKey: Map<string, StagedDependencyBundle> = new Map();
        for (const incoming of bundles) {
            const parsed: StagedDependencyBundle = StagedDependencyBundleSchema.parse(incoming);
            byTargetKey.set(ArtifactDependencyEntity.bundleTargetKey(parsed), parsed);
        }
        if (byTargetKey.size > 0) {
            this.record.dependencies = [...byTargetKey.values()];
        }
        else {
            delete this.record.dependencies;
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the catalog has recorded every file; subsequent commit requests return this saved success.
    complete(): void {
        this.requireOpen();
        this.record.status = "committed";
        this.record.committedAt = new Date().toISOString();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // terminal states never silently publish or roll back files.
    stop(status: "cancelled" | "expired"): void {
        this.requireOpen();
        this.record.status = status;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return a detached record for persistence and status responses.
    toJSON(): z.infer<typeof Transaction.schema> {
        return structuredClone(this.record);
    }
}
