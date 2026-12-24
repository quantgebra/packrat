// this checks Python upload forms and coordinates withdrawals. Publishing is handled by PypiTransactionPublisher
// during shared commit. Who may publish or withdraw is decided by the repositories of the actor's upload key.

import type {Mount} from "@/core/namespace/mount";
import type {PypiRepository} from "@/modules/pypi/persistence/pypi-repository";
import type {PypiDistribution} from "@/modules/pypi/model/pypi-distribution";
import type {PypiProject} from "@/modules/pypi/model/pypi-project";
import type {PypiVersion} from "@/modules/pypi/model/pypi-version";
import type {PypiUploadInput} from "@/modules/pypi/model/pypi-upload-input";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
export class PypiUploadService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // check the standard Twine form without publishing or advancing the shared transaction.
    static validate(uploadRequest: PypiUploadInput, distribution: PypiDistribution): void {
        if (uploadRequest.project.normalizedName !== distribution.metadata.project.normalizedName || uploadRequest.version.compare(distribution.metadata.version) !== 0) {
            throw new Error("package_identity_mismatch");
        }
        if ((uploadRequest.fileType === "bdist_wheel") !== distribution.fileName.endsWith(".whl")) {
            throw new Error("distribution_type_mismatch");
        }
        if (uploadRequest.sha256 !== distribution.sha256) {
            throw new Error("checksum_mismatch");
        }
        const pythonTag: string = distribution.fileName.endsWith(".whl") ? distribution.fileName.split("-").slice(-3)[0] : "source";
        if (uploadRequest.metadataVersion !== distribution.metadata.formatVersion || uploadRequest.pythonTag !== pythonTag) {
            throw new Error("package_identity_mismatch");
        }
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the feature's storage for projects, releases, and withdrawals.
    private readonly pypiRepository: PypiRepository;
    // the Python repository's mount, whose paths an upload key must be allowed to write.
    private readonly mount: Mount;

    // -----------------------------------------------------------------------------------------------------------------
    // keep the feature's storage and its mount together.
    constructor(pypiRepository: PypiRepository, mount: Mount) {
        this.pypiRepository = pypiRepository;
        this.mount = mount;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // withdraw a bad release without deleting its files in the caller's transaction; who may is the caller's decision.
    async withdraw(
        entityManager: EntityManager,
        project: PypiProject,
        version: PypiVersion,
        reason: string,
        withdrawnBy: string,
    ): Promise<void> {
        await this.pypiRepository.withdraw(entityManager, project, version, reason, withdrawnBy);
    }
}
