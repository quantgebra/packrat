// modules that manage their own content-addressed storage outside Catalog (such as OCI under /v2/transactions/:id/...)
// implement TransactionParticipant so their staged content shares the exact same open -> inspect -> commit / cancel
// transaction boundary, RBAC checks, provenance, and resolved dependency persistence.

import type {EntityManager} from "@mikro-orm/sql";
import type {ArtifactFormat} from "@/core/dependencies/artifact-dependency-entity";
import type {Transaction, TransactionFile} from "@/core/transactions/transaction";

// =====================================================================================================================
// one published package version or OCI manifest committed by a transaction, used to match staged dependency bundles.
export type CommittedArtifactTarget = {
    mountPath: string;
    format: ArtifactFormat;
    packageName: string;
    // canonical version persisted on ArtifactDependencyEntity (for OCI, the immutable sha256:... manifest digest).
    canonicalVersion: string;
    // every version/tag/digest spelling accepted from StagedDependencyBundle.version (for OCI: digest + staged tags).
    acceptedVersions: string[];
};

// =====================================================================================================================
// connects a non-catalog module's transactional staging tables to TransactionService.
export interface TransactionParticipant {

    readonly moduleName: string;

    // -----------------------------------------------------------------------------------------------------------------
    // virtual file entries representing content currently staged in transactionId, included in GET /transactions/:id
    // status reports and checked for non-empty commits and actor publish permissions.
    stagedFiles(entityManager: EntityManager, transactionId: string): Promise<TransactionFile[]>;

    // -----------------------------------------------------------------------------------------------------------------
    // atomically promote everything staged in transaction into the live repository inside the commit DB transaction,
    // returning the committed artifact targets that staged dependency bundles may attach to.
    commit(entityManager: EntityManager, transaction: Transaction): Promise<CommittedArtifactTarget[]>;

    // -----------------------------------------------------------------------------------------------------------------
    // discard temporary staging state when an open transaction is cancelled or expires.
    discard(entityManager: EntityManager, transactionId: string): Promise<void>;
}
