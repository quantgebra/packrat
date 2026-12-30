// connects transactional OCI staging (/v2/transactions/:id/<repo>/...) to PackRat's shared TransactionService so
// staged blobs, manifests, tags, provenance, and resolved dependencies publish atomically at commit.

import type {EntityManager} from "@mikro-orm/sql";
import type {Transaction, TransactionFile} from "@/core/transactions/transaction";
import type {CommittedArtifactTarget, TransactionParticipant} from "@/core/transactions/transaction-participant";
import type {OciRepository} from "@/modules/oci/persistence/oci-repository";

// =====================================================================================================================
export class OciTransactionParticipant implements TransactionParticipant {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly moduleName: string = "oci";
    private readonly ociRepository: OciRepository;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(ociRepository: OciRepository) {
        this.ociRepository = ociRepository;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async stagedFiles(entityManager: EntityManager, transactionId: string): Promise<TransactionFile[]> {
        const result: TransactionFile[] = await this.ociRepository.stagedTransactionFiles(entityManager, transactionId);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async commit(entityManager: EntityManager, transaction: Transaction): Promise<CommittedArtifactTarget[]> {
        const result: CommittedArtifactTarget[] = await this.ociRepository.promoteTransaction(
            entityManager,
            transaction,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async discard(entityManager: EntityManager, transactionId: string): Promise<void> {
        const cancelledUploadIds: string[] = await this.ociRepository.discardTransaction(entityManager, transactionId);
        for (const uploadId of cancelledUploadIds) {
            await this.ociRepository.removeUploadFile(uploadId);
        }
    }
}
