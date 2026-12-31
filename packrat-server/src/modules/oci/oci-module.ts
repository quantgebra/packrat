// the OCI module owns one private distribution registry at the standard /v2 API; /oci/main is its upload-key scope.
import * as path from "node:path";
import * as z from "zod";
import {Mount} from "@/core/namespace/mount";
import type {PackRatModule, ModuleBootSettings} from "@/core/packrat-module";
import type {TransactionParticipant} from "@/core/transactions/transaction-participant";
import type {TransactionPublisher} from "@/core/transactions/transaction-publisher";
import {OciTransactionParticipant} from "@/modules/oci/oci-transaction-participant";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";

// =====================================================================================================================
// optional configuration body accepted by the OCI module factory.
const OciModuleOptionsSchema = z.strictObject({
    maxBlobBytes: z.number().int().positive().optional(),
});

export type OciModuleOptions = z.infer<typeof OciModuleOptionsSchema>;

// =====================================================================================================================
// validate the module body and build its registry under the server's data root.
export function createOciModule(config: unknown, context: ModuleBootSettings): OciModule {
    const parsed: z.ZodSafeParseResult<OciModuleOptions> = OciModuleOptionsSchema.safeParse(config);
    if (!parsed.success) {
        throw new Error(`invalid_module_config: ${context.source}`);
    }
    const maxBlobBytes: number = parsed.data.maxBlobBytes ?? OciRepository.DEFAULT_MAXIMUM_BLOB_BYTES;
    const result: OciModule = new OciModule(path.join(context.dataRoot, "oci"), maxBlobBytes);
    return result;
}

// =====================================================================================================================
export class OciModule implements PackRatModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // the logical repository used for upload-key scopes and accounting; OCI repository names live beneath it.
    static readonly mount: Mount = new Mount("oci", "main");

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    readonly name: string = "oci";
    // blobs, manifests, tags and resumable uploads.
    readonly ociRepository: OciRepository;
    // OCI uses content-addressed manifest staging rather than Catalog file paths.
    readonly publishers: TransactionPublisher[];
    // transactional OCI participant promoting /v2/transactions/:id/<repo>/... staging on commit.
    readonly participants: TransactionParticipant[];

    // -----------------------------------------------------------------------------------------------------------------
    constructor(root: string, maximumBlobBytes: number = OciRepository.DEFAULT_MAXIMUM_BLOB_BYTES) {
        this.ociRepository = new OciRepository(root, maximumBlobBytes);
        this.publishers = [];
        this.participants = [new OciTransactionParticipant(this.ociRepository)];
    }

    // -----------------------------------------------------------------------------------------------------------------
    mounts(): Mount[] {
        return [OciModule.mount];
    }
}
