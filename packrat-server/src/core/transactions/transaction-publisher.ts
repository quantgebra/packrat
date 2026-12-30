// publishers are what a module adds to the shared upload lifecycle. The service routes each write to the publisher of
// the module owning the path's mount, and at commit hands each group of files to that same publisher to check before
// the catalog records them; no module copies files anywhere, so recording them publishes them.
import type {ResolvedDependencyItem} from "@/core/dependencies/artifact-dependency-entity";
import type {PackageVersion, Transaction, TransactionGroup, TransactionSource} from "@/core/transactions/transaction";
import type {TransactionStore} from "@/core/transactions/transaction-store";
import type {Mount} from "@/core/namespace/mount";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// one file as a native client sent it, before the module has checked it.
export type IncomingFile = {
    // where the file goes, relative to the mount it is written to, with "/" between directories.
    path: string;
    buffer: Buffer;
    // whatever else the native client sent with the file, such as Twine's form fields; the module interprets it.
    input?: unknown;
    // source information sent with the file, added to the transaction's.
    source?: TransactionSource;
};

// =====================================================================================================================
// what a module says about a file it accepted.
export type AcceptedUpload = {
    // the package version the file belongs to.
    package: PackageVersion;
    // other staged files, relative to the same mount, that this file makes stale, such as old checksums.
    invalidate?: string[];
    // default provenance parsed from a package declaration (such as buildinfo.json), applied only when unset on the transaction.
    defaultSource?: TransactionSource;
};

// =====================================================================================================================
// what a module adds to the shared upload lifecycle.
export interface TransactionPublisher {

    // the module whose mounts this publisher handles.
    readonly moduleName: string;
    // whether a published version is sealed: a later transaction may not add files to it.
    readonly areVersionsSealed: boolean;

    // -----------------------------------------------------------------------------------------------------------------
    // check one file written under one of the module's mounts, and say which package version it belongs to; it reads in
    // the caller's transaction.
    inspect(entityManager: EntityManager, transaction: Transaction, mount: Mount, file: IncomingFile, transactionStore: TransactionStore): Promise<AcceptedUpload>;

    // -----------------------------------------------------------------------------------------------------------------
    // check one package version's files as a whole, before anything is published, in the caller's transaction, which
    // also stores whatever the module keeps of the files.
    validate(entityManager: EntityManager, transaction: Transaction, group: TransactionGroup, transactionStore: TransactionStore): Promise<void>;

    // -----------------------------------------------------------------------------------------------------------------
    // extract resolved dependencies embedded natively in staged manifests (such as flattened Maven POMs) when the
    // caller did not attach an explicit dependency bundle for this group on the transaction.
    extractDependencies?(
        transaction: Transaction,
        group: TransactionGroup,
        transactionStore: TransactionStore,
    ): Promise<ResolvedDependencyItem[]>;
}
