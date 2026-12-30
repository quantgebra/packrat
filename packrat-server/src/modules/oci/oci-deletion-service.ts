// safety-checked OCI repository soft-deletion: refuses deletion when the repository has recorded pulls, and marks its
// tag, manifest, and blob pointer records as deleted without touching shared CAS bytes in oci/blobs/.

import type {EntityManager} from "@mikro-orm/sql";
import {CatalogSequenceEntity} from "@/core/catalog/catalog-sequence-entity";
import {ArtifactDependencyEntity} from "@/core/dependencies/artifact-dependency-entity";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import {DownloadCountEntity} from "@/core/stats/download-count-entity";
import {OciModule} from "@/modules/oci/oci-module";
import {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";
import {OciTagEntity} from "@/modules/oci/persistence/oci-tag-entity";
import {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";

// =====================================================================================================================
// summary of the pointer records marked deleted and open uploads cancelled for one OCI repository.
export type OciDeletionReport = {
    repositoryName: string;
    deletedTagCount: number;
    deletedManifestCount: number;
    deletedBlobCount: number;
    cancelledUploadIds: string[];
};

// =====================================================================================================================
// marks an unused OCI repository's tag, manifest, and blob pointers deleted while leaving CAS blobs untouched.
export class OciDeletionService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // locks the OCI mount, refuses deletion when recorded pulls exist, and soft-deletes every active pointer of
    // repositoryName in the caller's transaction.
    async deleteRepository(
        entityManager: EntityManager,
        rawRepositoryName: string,
        now: Date = new Date(),
    ): Promise<OciDeletionReport> {
        let validRepositoryName: string;
        try {
            validRepositoryName = OciRepository.requireRepositoryName(rawRepositoryName);
        }
        catch {
            throw new Error("invalid_oci_repository_name");
        }

        const mountRepository: RepositoryEntity | null = await RepositoryEntity.findByMount(
            entityManager,
            OciModule.mount,
        );
        if (mountRepository !== null) {
            await CatalogSequenceEntity.findForUpdate(entityManager, mountRepository.id);
        }

        const activeTags: OciTagEntity[] = await OciTagEntity.listActiveByRepository(
            entityManager,
            validRepositoryName,
        );
        const activeManifests: OciManifestEntity[] = await OciManifestEntity.listActiveByRepository(
            entityManager,
            validRepositoryName,
        );
        const activeBlobs: OciBlobEntity[] = await OciBlobEntity.listActiveByRepository(
            entityManager,
            validRepositoryName,
        );
        const hasTags: boolean = activeTags.length > 0;
        const hasManifests: boolean = activeManifests.length > 0;
        const hasBlobs: boolean = activeBlobs.length > 0;
        const hasActiveContent: boolean = hasTags || hasManifests || hasBlobs;
        if (!hasActiveContent) {
            throw new Error("oci_repository_not_found");
        }

        let downloadCounts: DownloadCountEntity[] = [];
        if (mountRepository !== null) {
            downloadCounts = await DownloadCountEntity.listByPackage(
                entityManager,
                mountRepository.id,
                validRepositoryName,
            );
        }
        const hasDownloads: boolean = downloadCounts.some((count) => count.downloadCount > 0);
        if (hasDownloads) {
            throw new Error("oci_repository_has_downloads");
        }

        for (const tag of activeTags) {
            tag.markDeleted(now);
        }
        for (const manifest of activeManifests) {
            manifest.markDeleted(now);
        }
        for (const blob of activeBlobs) {
            blob.markDeleted(now);
        }
        for (const count of downloadCounts) {
            count.delete(entityManager);
        }
        await ArtifactDependencyEntity.deleteForPackage(
            entityManager,
            OciModule.mount.path,
            "oci",
            validRepositoryName,
        );

        const openUploads: OciUploadEntity[] = await OciUploadEntity.listByRepository(
            entityManager,
            validRepositoryName,
        );
        const cancelledUploadIds: string[] = [];
        for (const upload of openUploads) {
            cancelledUploadIds.push(upload.id);
            upload.delete(entityManager);
        }

        const result: OciDeletionReport = {
            repositoryName: validRepositoryName,
            deletedTagCount: activeTags.length,
            deletedManifestCount: activeManifests.length,
            deletedBlobCount: activeBlobs.length,
            cancelledUploadIds,
        };
        return result;
    }
}
