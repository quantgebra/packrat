// the OCI registry's domain operations: content-addressed blobs, resumable uploads, immutable manifests and mutable tags.
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {Readable} from "node:stream";
import * as z from "zod";
import type {EntityManager} from "@mikro-orm/sql";
import {BlobStore} from "@/core/storage/blobs/blob-store";
import {CatalogSequenceEntity} from "@/core/catalog/catalog-sequence-entity";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {Transaction, TransactionFile, TransactionSource} from "@/core/transactions/transaction";
import type {CommittedArtifactTarget} from "@/core/transactions/transaction-participant";
import {Mount} from "@/core/namespace/mount";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";
import {OciManifest} from "@/modules/oci/oci-manifest";
import type {OciDescriptor} from "@/modules/oci/oci-manifest";
import {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciTagEntity} from "@/modules/oci/persistence/oci-tag-entity";
import {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";
import {TransactionOciBlobEntity} from "@/modules/oci/persistence/transaction-oci-blob-entity";
import {TransactionOciManifestEntity} from "@/modules/oci/persistence/transaction-oci-manifest-entity";
import {TransactionOciTagEntity} from "@/modules/oci/persistence/transaction-oci-tag-entity";

// =====================================================================================================================
// one page of a repository's tags.
export type OciTagPage = {
    tags: string[];
    hasMore: boolean;
};

// =====================================================================================================================
// a validated Content-Range header on a chunked OCI blob upload request.
export type OciUploadRange = {
    start: number;
    end: number;
    expectedLength: number;
    rawHeader: string;
};

// =====================================================================================================================
// one tag and the immutable manifest it currently selects in the browser catalog.
export type OciCatalogTag = {
    name: string;
    manifest: OciManifestEntity;
    createdAt: Date;
    updatedAt: Date;
};

// =====================================================================================================================
// every tag and manifest of one OCI repository, including manifests that have no tag.
export type OciRepositoryDetails = {
    repositoryName: string;
    tags: OciCatalogTag[];
    manifests: OciManifestEntity[];
};

// =====================================================================================================================
// resolved display description and provenance for an OCI manifest, falling back to Docker/OCI image config Labels.
export type OciManifestMetadata = {
    description: string | null;
    source: TransactionSource;
};

// =====================================================================================================================
// one child manifest entry inside a multi-platform OCI image index or Docker manifest list.
export type OciChildManifestDescriptor = {
    mediaType: string;
    digest: string;
    size: number;
    platform: string | null;
};

// =====================================================================================================================
// full parsed descriptors, image config labels, and resolved provenance for an OCI version detail page.
export type OciManifestInspection = {
    description: string | null;
    source: TransactionSource;
    configDescriptor: OciDescriptor | null;
    layerDescriptors: OciDescriptor[];
    childManifests: OciChildManifestDescriptor[];
    configLabels: Record<string, string>;
};

// =====================================================================================================================
// loose schema reading optional platform metadata from child descriptors in an OCI image index or manifest list.
const IndexChildManifestsSchema = z.looseObject({
    manifests: z.array(
        z.looseObject({
            digest: z.string(),
            platform: z.looseObject({
                os: z.string().optional(),
                architecture: z.string().optional(),
                variant: z.string().optional(),
            }).optional(),
        }),
    ).optional(),
});

// =====================================================================================================================
// loose schema extracting Labels from an OCI or Docker v2 image configuration JSON blob.
const ImageConfigLabelsSchema = z.looseObject({
    config: z.looseObject({
        Labels: z.record(z.string(), z.unknown()).nullable().optional(),
    }).nullable().optional(),
    container_config: z.looseObject({
        Labels: z.record(z.string(), z.unknown()).nullable().optional(),
    }).nullable().optional(),
});

// =====================================================================================================================
export class OciRepository {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // default 10 GiB per-blob ceiling when streaming OCI layers directly to disk.
    static readonly DEFAULT_MAXIMUM_BLOB_BYTES: number = 10 * 1024 * 1024 * 1024;

    private static readonly REPOSITORY_NAME_REGEXP: RegExp =
        /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;

    // maximum size of an image config JSON blob inspected for fallback org.opencontainers.image.* Labels.
    private static readonly MAXIMUM_CONFIG_BLOB_BYTES: number = 1024 * 1024;

    // -----------------------------------------------------------------------------------------------------------------
    // write every byte of chunk to handle starting at position, handling partial kernel writes.
    private static async writeAllAtOffset(
        handle: fs.FileHandle,
        chunk: Buffer,
        position: number,
    ): Promise<void> {
        let writtenOffset: number = 0;
        while (writtenOffset < chunk.length) {
            const writeResult: {bytesWritten: number} = await handle.write(
                chunk,
                writtenOffset,
                chunk.length - writtenOffset,
                position + writtenOffset,
            );
            if (writeResult.bytesWritten <= 0) {
                throw new Error("oci_upload_short_write");
            }
            writtenOffset += writeResult.bytesWritten;
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // copy string-valued entries from an optional Docker/OCI config Labels map into target.
    private static copyStringLabels(
        source: Record<string, unknown> | null | undefined,
        target: Record<string, string>,
    ): void {
        if (source !== null && source !== undefined) {
            for (const [key, value] of Object.entries(source)) {
                if (typeof value === "string" && value.length > 0) {
                    target[key] = value;
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // check the distribution specification's repository-name grammar before using a name in a route or record,
    // reserving the top-level "transactions" segment for transactional pushes (/v2/transactions/:id/<repo>/...).
    static requireRepositoryName(value: string): string {
        const isReservedNamespace: boolean = value === "transactions" || value.startsWith("transactions/");
        const isValidGrammar: boolean = value.length <= 255 && OciRepository.REPOSITORY_NAME_REGEXP.test(value);
        if (isReservedNamespace || !isValidGrammar) {
            throw new OciError(400, "NAME_INVALID", "The repository name is invalid.", value);
        }
        const result: string = value;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract human-readable os/architecture[/variant] strings keyed by child manifest digest from raw index JSON.
    private static parsePlatformsByDigest(manifestBytes: Buffer): Map<string, string> {
        const result: Map<string, string> = new Map();
        try {
            const rawJson: unknown = JSON.parse(manifestBytes.toString("utf8"));
            const parsed: z.ZodSafeParseResult<z.infer<typeof IndexChildManifestsSchema>> =
                IndexChildManifestsSchema.safeParse(rawJson);
            if (parsed.success && parsed.data.manifests !== undefined) {
                for (const item of parsed.data.manifests) {
                    const os: string = item.platform?.os?.trim() ?? "";
                    const architecture: string = item.platform?.architecture?.trim() ?? "";
                    const variant: string = item.platform?.variant?.trim() ?? "";
                    const isMeaningfulPlatform: boolean =
                        os.length > 0 && architecture.length > 0 && !(os === "unknown" && architecture === "unknown");
                    if (isMeaningfulPlatform) {
                        const label: string = variant.length > 0
                            ? `${os}/${architecture}/${variant}`
                            : `${os}/${architecture}`;
                        result.set(item.digest, label);
                    }
                }
            }
        }
        catch {
            // malformed or non-index JSON carries no child platform map.
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // content bytes shared by equal digests, independent of repository access records.
    private readonly blobStore: BlobStore;
    // temporary files receiving resumable uploads.
    private readonly uploadRoot: string;
    // maximum total bytes allowed for a single uploaded OCI blob.
    private readonly maximumBlobBytes: number;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(root: string, maximumBlobBytes: number = OciRepository.DEFAULT_MAXIMUM_BLOB_BYTES) {
        this.blobStore = new BlobStore(path.join(root, "blobs"));
        this.uploadRoot = path.join(root, "uploads");
        this.maximumBlobBytes = maximumBlobBytes;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a repository blob, or null when that repository has not received it.
    async blob(entityManager: EntityManager, repositoryName: string, digest: OciDigest): Promise<OciBlobEntity | null> {
        const result: OciBlobEntity | null = await OciBlobEntity.findByRepositoryAndDigest(
            entityManager,
            repositoryName,
            digest.value,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read bytes and verify them against their content address.
    async readBlob(digest: OciDigest): Promise<Buffer> {
        const result: Buffer = await this.blobStore.get(digest.hex);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a readable file stream for a blob (or an inclusive byte range) so large OCI layer pulls stay constant-memory.
    async openBlobStream(
        digest: OciDigest,
        range: {start: number; end: number} | null,
    ): Promise<nodeFs.ReadStream> {
        let rangeOption: {start: number; end: number} | undefined;
        if (range !== null) {
            rangeOption = range;
        }
        const result: nodeFs.ReadStream = await this.blobStore.openReadStream(digest.hex, rangeOption);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a durable resumable upload record bound to an open publish transaction.
    beginTransactionUpload(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
    ): OciUploadEntity {
        const result: OciUploadEntity = OciUploadEntity.create(entityManager, repositoryName, transactionId);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // create the empty temporary .part file on disk outside the database transaction.
    async createUploadFile(id: string): Promise<void> {
        await fs.mkdir(this.uploadRoot, {recursive: true});
        await fs.writeFile(this.uploadPath(id), Buffer.alloc(0), {flag: "wx"});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // find a live upload inside one open publish transaction, refusing unknown, mismatched, and expired ids alike.
    async transactionUpload(
        entityManager: EntityManager,
        id: string,
        transactionId: string,
        repositoryName: string,
    ): Promise<OciUploadEntity> {
        const result: OciUploadEntity | null = await OciUploadEntity.findByIdTransactionAndRepository(
            entityManager,
            id,
            transactionId,
            repositoryName,
        );
        if (result === null) {
            throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "The blob upload is unknown.", id);
        }
        if (result.isExpired(new Date())) {
            throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "The blob upload has expired.", id);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // validate an optional Content-Range header against the upload's current offset and blob size ceiling before I/O.
    parseUploadContentRange(currentSize: number, contentRange: string | undefined): OciUploadRange | null {
        let result: OciUploadRange | null = null;
        if (contentRange !== undefined) {
            const match: RegExpMatchArray | null = contentRange.trim().match(/^(?:bytes\s+)?(\d+)-(\d+)$/);
            if (match === null) {
                throw new OciError(416, "BLOB_UPLOAD_INVALID", "The Content-Range is invalid.", contentRange);
            }
            const start: number = Number(match[1]);
            const end: number = Number(match[2]);
            const isValidBounds: boolean = Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start;
            if (!isValidBounds) {
                throw new OciError(416, "BLOB_UPLOAD_INVALID", "The Content-Range is invalid.", contentRange);
            }
            if (start !== currentSize) {
                throw new OciError(
                    416,
                    "BLOB_UPLOAD_INVALID",
                    "The chunk does not begin at the upload's current offset.",
                    contentRange,
                );
            }
            const expectedLength: number = end - start + 1;
            if (currentSize + expectedLength > this.maximumBlobBytes) {
                throw new OciError(
                    413,
                    "SIZE_INVALID",
                    "The request body exceeds the registry's limit.",
                    String(this.maximumBlobBytes),
                );
            }
            result = {
                start,
                end,
                expectedLength,
                rawHeader: contentRange,
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stream incoming upload bytes straight to the temporary .part file outside any database transaction, rolling back
    // to expectedOffset on range mismatch, premature stream abort, or blob-size limit overflow.
    async appendUploadStream(
        uploadId: string,
        expectedOffset: number,
        source: AsyncIterable<Buffer | string>,
        range: OciUploadRange | null,
        isStreamComplete?: () => boolean,
    ): Promise<number> {
        let handle: fs.FileHandle;
        try {
            handle = await fs.open(this.uploadPath(uploadId), "r+");
        }
        catch (error: unknown) {
            const code: unknown = typeof error === "object" && error !== null
                ? (error as {code?: unknown}).code
                : undefined;
            if (code === "ENOENT") {
                throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "The blob upload is unknown.", uploadId);
            }
            throw error;
        }

        let bytesWritten: number = 0;
        let shouldRollbackOnError: boolean = false;
        try {
            const initialStats: {size: number} = await handle.stat();
            if (initialStats.size !== expectedOffset) {
                throw new OciError(
                    416,
                    "BLOB_UPLOAD_INVALID",
                    "The chunk does not begin at the upload's current offset.",
                    String(initialStats.size),
                );
            }
            shouldRollbackOnError = true;

            let chunkIterable: AsyncIterable<Buffer | string> = source;
            if (source instanceof Readable) {
                chunkIterable = source.iterator({destroyOnReturn: false}) as AsyncIterable<Buffer | string>;
            }

            for await (const rawChunk of chunkIterable) {
                let chunk: Buffer;
                if (Buffer.isBuffer(rawChunk)) {
                    chunk = rawChunk;
                }
                else {
                    chunk = Buffer.from(rawChunk);
                }
                if (chunk.length > 0) {
                    const nextUploadSize: number = expectedOffset + bytesWritten + chunk.length;
                    if (nextUploadSize > this.maximumBlobBytes) {
                        throw new OciError(
                            413,
                            "SIZE_INVALID",
                            "The request body exceeds the registry's limit.",
                            String(this.maximumBlobBytes),
                        );
                    }
                    if (range !== null && bytesWritten + chunk.length > range.expectedLength) {
                        throw new OciError(
                            416,
                            "BLOB_UPLOAD_INVALID",
                            "The chunk does not begin at the upload's current offset.",
                            range.rawHeader,
                        );
                    }
                    await OciRepository.writeAllAtOffset(
                        handle,
                        chunk,
                        expectedOffset + bytesWritten,
                    );
                    bytesWritten += chunk.length;
                }
            }

            if (isStreamComplete !== undefined && !isStreamComplete()) {
                throw new OciError(
                    400,
                    "BLOB_UPLOAD_INVALID",
                    "The blob upload stream ended before completion.",
                    uploadId,
                );
            }
            if (range !== null && bytesWritten !== range.expectedLength) {
                throw new OciError(
                    416,
                    "BLOB_UPLOAD_INVALID",
                    "The chunk does not begin at the upload's current offset.",
                    range.rawHeader,
                );
            }
        }
        catch (error: unknown) {
            if (shouldRollbackOnError) {
                await handle.truncate(expectedOffset).catch(() => undefined);
            }
            throw error;
        }
        finally {
            await handle.close();
        }
        return bytesWritten;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record a completed disk stream append in the database, verifying the upload offset did not race concurrently.
    async recordStreamedAppend(
        entityManager: EntityManager,
        id: string,
        transactionId: string,
        repositoryName: string,
        expectedOffset: number,
        bytesWritten: number,
    ): Promise<OciUploadEntity> {
        const current: OciUploadEntity = await this.transactionUpload(
            entityManager,
            id,
            transactionId,
            repositoryName,
        );
        if (current.size !== expectedOffset) {
            throw new OciError(
                416,
                "BLOB_UPLOAD_INVALID",
                "The chunk does not begin at the upload's current offset.",
                String(current.size),
            );
        }
        if (bytesWritten > 0) {
            current.recordAppend(bytesWritten);
        }
        return current;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // restore the temporary .part file back to expectedOffset if database commit after disk streaming fails.
    async rollbackUploadFileOffset(uploadId: string, expectedOffset: number): Promise<void> {
        await fs.truncate(this.uploadPath(uploadId), expectedOffset).catch(() => undefined);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stream an upload into content-addressed storage and verify that it has the digest the client named.
    async storeUpload(upload: OciUploadEntity, expectedDigest: OciDigest): Promise<OciDigest> {
        const storedHex: string = await this.blobStore.putFile(this.uploadPath(upload.id));
        const result: OciDigest = OciDigest.fromSha256(storedHex);
        if (result.value !== expectedDigest.value) {
            throw new OciError(
                400,
                "DIGEST_INVALID",
                "The uploaded bytes do not match the requested digest.",
                expectedDigest.value,
            );
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stage a completed blob upload inside its publish transaction and close the upload session.
    async completeTransactionUpload(
        entityManager: EntityManager,
        upload: OciUploadEntity,
        digest: OciDigest,
    ): Promise<TransactionOciBlobEntity> {
        if (upload.transactionId === null) {
            throw new OciError(400, "BLOB_UPLOAD_INVALID", "Upload session has no transaction.", upload.id);
        }
        const stats: {size: number} = await fs.stat(this.uploadPath(upload.id));
        if (stats.size !== upload.size) {
            throw new OciError(416, "BLOB_UPLOAD_INVALID", "The upload changed while it was being completed.", upload.id);
        }
        const result: TransactionOciBlobEntity = await TransactionOciBlobEntity.stage(
            entityManager,
            upload.transactionId,
            upload.repositoryName,
            digest.value,
            upload.size,
        );
        upload.delete(entityManager);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // mount an already-published CAS blob from another OCI repository into an open transaction without re-uploading.
    async mountTransactionBlob(
        entityManager: EntityManager,
        transactionId: string,
        targetRepositoryName: string,
        fromRepositoryName: string,
        digest: OciDigest,
    ): Promise<TransactionOciBlobEntity | null> {
        let result: TransactionOciBlobEntity | null = null;
        const sourceBlob: OciBlobEntity | null = await OciBlobEntity.findByRepositoryAndDigest(
            entityManager,
            fromRepositoryName,
            digest.value,
        );
        if (sourceBlob !== null) {
            result = await TransactionOciBlobEntity.stage(
                entityManager,
                transactionId,
                targetRepositoryName,
                digest.value,
                sourceBlob.size,
            );
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // look up a blob inside an open transaction, seeing both newly staged blobs and blobs already committed in repo.
    async stagedOrPublishedBlob(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        digest: OciDigest,
    ): Promise<{digest: string; size: number} | null> {
        let result: {digest: string; size: number} | null = null;
        const staged: TransactionOciBlobEntity | null = await TransactionOciBlobEntity.find(
            entityManager,
            transactionId,
            repositoryName,
            digest.value,
        );
        if (staged !== null) {
            result = {
                digest: staged.digest,
                size: staged.size,
            };
        }
        else {
            const committed: OciBlobEntity | null = await OciBlobEntity.findByRepositoryAndDigest(
                entityManager,
                repositoryName,
                digest.value,
            );
            if (committed !== null) {
                result = {
                    digest: committed.digest,
                    size: committed.size,
                };
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove the temporary file after its upload record has been committed as closed.
    async removeUploadFile(id: string): Promise<void> {
        await fs.rm(this.uploadPath(id), {force: true});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store manifest bytes before the database transaction that validates and stages their references.
    async storeManifest(manifest: OciManifest): Promise<void> {
        await this.blobStore.put(manifest.bytes);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stage a manifest (and optional tag) inside an open publish transaction after verifying all referenced blobs and
    // child manifests exist either in the open transaction or already committed in repositoryName.
    async stageManifest(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        manifest: OciManifest,
        reference: string,
    ): Promise<TransactionOciManifestEntity> {
        await this.checkStagedManifestReferences(entityManager, transactionId, repositoryName, manifest);
        if (OciDigest.isValid(reference)) {
            if (reference !== manifest.digest.value) {
                throw new OciError(
                    400,
                    "DIGEST_INVALID",
                    "The manifest reference does not match its bytes.",
                    reference,
                );
            }
        }
        else if (!OciManifest.isValidTag(reference)) {
            throw new OciError(400, "TAG_INVALID", "The tag is invalid.", reference);
        }

        const result: TransactionOciManifestEntity = await TransactionOciManifestEntity.stage(
            entityManager,
            transactionId,
            repositoryName,
            manifest.digest.value,
            manifest.mediaType,
            manifest.bytes.length,
            manifest.artifactType,
            manifest.subjectDescriptor?.digest.value ?? null,
            manifest.annotations,
        );
        if (!OciDigest.isValid(reference)) {
            await TransactionOciTagEntity.stage(
                entityManager,
                transactionId,
                repositoryName,
                reference,
                manifest.digest.value,
            );
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolve an immutable digest or mutable tag within an open transaction, falling back to already-committed records.
    async stagedOrPublishedManifest(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        reference: string,
    ): Promise<{digest: string; mediaType: string; size: number} | null> {
        let result: {digest: string; mediaType: string; size: number} | null = null;
        if (OciDigest.isValid(reference)) {
            const staged: TransactionOciManifestEntity | null = await TransactionOciManifestEntity.find(
                entityManager,
                transactionId,
                repositoryName,
                reference,
            );
            if (staged !== null) {
                result = {
                    digest: staged.digest,
                    mediaType: staged.mediaType,
                    size: staged.size,
                };
            }
            else {
                const committed: OciManifestEntity | null = await OciManifestEntity.findByRepositoryAndDigest(
                    entityManager,
                    repositoryName,
                    reference,
                );
                if (committed !== null) {
                    result = {
                        digest: committed.digest,
                        mediaType: committed.mediaType,
                        size: committed.size,
                    };
                }
            }
        }
        else if (reference.startsWith("sha256:")) {
            OciDigest.parse(reference);
        }
        else if (OciManifest.isValidTag(reference)) {
            const stagedTag: TransactionOciTagEntity | null = await TransactionOciTagEntity.find(
                entityManager,
                transactionId,
                repositoryName,
                reference,
            );
            if (stagedTag !== null) {
                result = await this.stagedOrPublishedManifest(
                    entityManager,
                    transactionId,
                    repositoryName,
                    stagedTag.manifestDigest,
                );
            }
            else {
                const committed: OciManifestEntity | null = await this.manifest(
                    entityManager,
                    repositoryName,
                    reference,
                );
                if (committed !== null) {
                    result = {
                        digest: committed.digest,
                        mediaType: committed.mediaType,
                        size: committed.size,
                    };
                }
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize OCI blobs and manifests staged in transactionId as virtual TransactionFile entries for
    // GET /transactions/:id and commit permission checks.
    async stagedTransactionFiles(entityManager: EntityManager, transactionId: string): Promise<TransactionFile[]> {
        const blobs: TransactionOciBlobEntity[] = await TransactionOciBlobEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        const manifests: TransactionOciManifestEntity[] = await TransactionOciManifestEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        const tags: TransactionOciTagEntity[] = await TransactionOciTagEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        const tagsByRepoAndDigest: Map<string, string[]> = new Map();
        for (const tag of tags) {
            const key: string = `${tag.repositoryName}\0${tag.manifestDigest}`;
            const existing: string[] | undefined = tagsByRepoAndDigest.get(key);
            if (existing === undefined) {
                tagsByRepoAndDigest.set(key, [tag.name]);
            }
            else {
                existing.push(tag.name);
            }
        }
        const blobFiles: TransactionFile[] = blobs.map((blob) => ({
            path: `/oci/main/${blob.repositoryName}/blobs/${blob.digest}`,
            size: blob.size,
            sha256: OciDigest.parse(blob.digest).hex,
            package: {
                name: blob.repositoryName,
                version: blob.digest,
            },
        }));
        const manifestFiles: TransactionFile[] = manifests.map((manifest) => {
            const key: string = `${manifest.repositoryName}\0${manifest.digest}`;
            const pointingTags: string[] = tagsByRepoAndDigest.get(key) ?? [];
            const primaryVersion: string = pointingTags[0] ?? manifest.digest;
            const file: TransactionFile = {
                path: `/oci/main/${manifest.repositoryName}/manifests/${manifest.digest}`,
                size: manifest.size,
                sha256: OciDigest.parse(manifest.digest).hex,
                package: {
                    name: manifest.repositoryName,
                    version: primaryVersion,
                },
            };
            return file;
        });
        const result: TransactionFile[] = [...blobFiles, ...manifestFiles];
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // atomically promote all staged OCI blobs, manifests (with sealed transaction provenance), and tags into live
    // repository records when transaction commits.
    async promoteTransaction(
        entityManager: EntityManager,
        transaction: Transaction,
    ): Promise<CommittedArtifactTarget[]> {
        const stagedBlobs: TransactionOciBlobEntity[] = await TransactionOciBlobEntity.listByTransaction(
            entityManager,
            transaction.id,
        );
        const stagedManifests: TransactionOciManifestEntity[] = await TransactionOciManifestEntity.listByTransaction(
            entityManager,
            transaction.id,
        );
        const stagedTags: TransactionOciTagEntity[] = await TransactionOciTagEntity.listByTransaction(
            entityManager,
            transaction.id,
        );

        const hasAnyStagedOci: boolean =
            stagedBlobs.length > 0 || stagedManifests.length > 0 || stagedTags.length > 0;
        const result: CommittedArtifactTarget[] = [];

        if (hasAnyStagedOci) {
            const ociMount: Mount = new Mount("oci", "main");
            const mountRepository: RepositoryEntity | null = await RepositoryEntity.findByMount(
                entityManager,
                ociMount,
            );
            if (mountRepository !== null) {
                const counter: CatalogSequenceEntity | null = await CatalogSequenceEntity.findForUpdate(
                    entityManager,
                    mountRepository.id,
                );
                if (counter === null) {
                    CatalogSequenceEntity.create(entityManager, mountRepository.id);
                }
            }

            const now: Date = new Date();
            for (const stagedBlob of stagedBlobs) {
                const existingBlob: OciBlobEntity | null = await OciBlobEntity.findAnyByRepositoryAndDigest(
                    entityManager,
                    stagedBlob.repositoryName,
                    stagedBlob.digest,
                );
                if (existingBlob === null) {
                    OciBlobEntity.create(
                        entityManager,
                        stagedBlob.repositoryName,
                        stagedBlob.digest,
                        stagedBlob.size,
                    );
                }
                else if (existingBlob.deletedAt !== null) {
                    existingBlob.restore(stagedBlob.size, now);
                }
            }

            const hasProvenance: boolean = GitHubTraceability.hasAnyField(transaction.source);
            const tagsByRepoAndDigest: Map<string, string[]> = new Map();
            for (const stagedTag of stagedTags) {
                const key: string = `${stagedTag.repositoryName}\0${stagedTag.manifestDigest}`;
                const list: string[] | undefined = tagsByRepoAndDigest.get(key);
                if (list === undefined) {
                    tagsByRepoAndDigest.set(key, [stagedTag.name]);
                }
                else {
                    list.push(stagedTag.name);
                }
            }

            for (const stagedManifest of stagedManifests) {
                let manifestEntity: OciManifestEntity | null = await OciManifestEntity.findAnyByRepositoryAndDigest(
                    entityManager,
                    stagedManifest.repositoryName,
                    stagedManifest.digest,
                );
                let shouldStampProvenance: boolean = false;
                if (manifestEntity === null) {
                    manifestEntity = OciManifestEntity.create(
                        entityManager,
                        stagedManifest.repositoryName,
                        stagedManifest.digest,
                        stagedManifest.mediaType,
                        stagedManifest.size,
                        stagedManifest.artifactType,
                        stagedManifest.subjectDigest,
                        stagedManifest.annotations(),
                    );
                    shouldStampProvenance = true;
                }
                else if (manifestEntity.deletedAt !== null) {
                    manifestEntity.restore(
                        stagedManifest.mediaType,
                        stagedManifest.size,
                        stagedManifest.artifactType,
                        stagedManifest.subjectDigest,
                        stagedManifest.annotations(),
                        now,
                    );
                    shouldStampProvenance = true;
                }
                else if (!manifestEntity.hasProvenance()) {
                    shouldStampProvenance = true;
                }

                if (hasProvenance && shouldStampProvenance) {
                    manifestEntity.setProvenance(transaction.source);
                }

                const key: string = `${stagedManifest.repositoryName}\0${stagedManifest.digest}`;
                const pointingTags: string[] = tagsByRepoAndDigest.get(key) ?? [];
                result.push({
                    mountPath: ociMount.path,
                    format: "oci",
                    packageName: stagedManifest.repositoryName,
                    canonicalVersion: stagedManifest.digest,
                    acceptedVersions: [stagedManifest.digest, ...pointingTags],
                });
            }

            for (const stagedTag of stagedTags) {
                const existingTag: OciTagEntity | null = await OciTagEntity.findAnyByRepositoryAndName(
                    entityManager,
                    stagedTag.repositoryName,
                    stagedTag.name,
                );
                if (existingTag === null) {
                    OciTagEntity.create(
                        entityManager,
                        stagedTag.repositoryName,
                        stagedTag.name,
                        stagedTag.manifestDigest,
                    );
                }
                else {
                    existingTag.pointTo(stagedTag.manifestDigest, now);
                }
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // discard open upload sessions and staging rows belonging to a cancelled or expired publish transaction.
    async discardTransaction(entityManager: EntityManager, transactionId: string): Promise<string[]> {
        const uploads: OciUploadEntity[] = await OciUploadEntity.listByTransaction(entityManager, transactionId);
        const uploadIds: string[] = [];
        for (const upload of uploads) {
            uploadIds.push(upload.id);
            upload.delete(entityManager);
        }
        const stagedTags: TransactionOciTagEntity[] = await TransactionOciTagEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        for (const tag of stagedTags) {
            tag.delete(entityManager);
        }
        const stagedManifests: TransactionOciManifestEntity[] = await TransactionOciManifestEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        for (const manifest of stagedManifests) {
            manifest.delete(entityManager);
        }
        const stagedBlobs: TransactionOciBlobEntity[] = await TransactionOciBlobEntity.listByTransaction(
            entityManager,
            transactionId,
        );
        for (const blob of stagedBlobs) {
            blob.delete(entityManager);
        }
        return uploadIds;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolve either an immutable digest or a mutable tag within one repository.
    async manifest(
        entityManager: EntityManager,
        repositoryName: string,
        reference: string,
    ): Promise<OciManifestEntity | null> {
        let result: OciManifestEntity | null = null;
        if (OciDigest.isValid(reference)) {
            result = await OciManifestEntity.findByRepositoryAndDigest(entityManager, repositoryName, reference);
        }
        else if (reference.startsWith("sha256:")) {
            OciDigest.parse(reference);
        }
        else if (OciManifest.isValidTag(reference)) {
            const tag: OciTagEntity | null = await OciTagEntity.findByRepositoryAndName(entityManager, repositoryName, reference);
            if (tag !== null) {
                result = await OciManifestEntity.findByRepositoryAndDigest(entityManager, repositoryName, tag.manifestDigest);
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list manifests that name a subject, optionally restricted to one artifact type; an absent subject has an empty page.
    async referrers(
        entityManager: EntityManager,
        repositoryName: string,
        subjectDigest: OciDigest,
        artifactType: string | null,
    ): Promise<OciManifestEntity[]> {
        const found: OciManifestEntity[] = await OciManifestEntity.listByRepositoryAndSubject(
            entityManager,
            repositoryName,
            subjectDigest.value,
        );
        let result: OciManifestEntity[] = found;
        if (artifactType !== null) {
            result = found.filter((manifest) => manifest.artifactType === artifactType);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list tags in lexical order with the distribution API's last and n pagination fields.
    async tags(
        entityManager: EntityManager,
        repositoryName: string,
        last: string | null,
        maximumCount: number,
    ): Promise<OciTagPage> {
        const rows: OciTagEntity[] = await OciTagEntity.listPage(entityManager, repositoryName, last, maximumCount + 1);
        const hasMore: boolean = rows.length > maximumCount;
        const pageRows: OciTagEntity[] = hasMore ? rows.slice(0, maximumCount) : rows;
        const result: OciTagPage = {
            tags: pageRows.map((row) => row.name),
            hasMore,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the browser catalog in two queries, optionally restricted to one repository.
    async catalog(entityManager: EntityManager, repositoryName: string | null = null): Promise<OciRepositoryDetails[]> {
        const result: OciRepositoryDetails[] = [];
        const tags: OciTagEntity[] = await OciTagEntity.listForCatalog(entityManager, repositoryName);
        const manifests: OciManifestEntity[] = await OciManifestEntity.listForCatalog(entityManager, repositoryName);
        const tagsByRepository: Map<string, OciTagEntity[]> = new Map();
        const manifestsByRepository: Map<string, OciManifestEntity[]> = new Map();
        const manifestsByRepositoryAndDigest: Map<string, OciManifestEntity> = new Map();
        const repositoryNames: Set<string> = new Set();

        for (const manifest of manifests) {
            repositoryNames.add(manifest.repositoryName);
            const repositoryManifests: OciManifestEntity[] | undefined = manifestsByRepository.get(manifest.repositoryName);
            if (repositoryManifests === undefined) {
                manifestsByRepository.set(manifest.repositoryName, [manifest]);
            }
            else {
                repositoryManifests.push(manifest);
            }
            manifestsByRepositoryAndDigest.set(`${manifest.repositoryName}\0${manifest.digest}`, manifest);
        }

        for (const tag of tags) {
            repositoryNames.add(tag.repositoryName);
            const repositoryTags: OciTagEntity[] | undefined = tagsByRepository.get(tag.repositoryName);
            if (repositoryTags === undefined) {
                tagsByRepository.set(tag.repositoryName, [tag]);
            }
            else {
                repositoryTags.push(tag);
            }
        }

        const sortedRepositoryNames: string[] = [...repositoryNames].sort((left, right) => left.localeCompare(right));
        for (const name of sortedRepositoryNames) {
            const catalogTags: OciCatalogTag[] = [];
            const repositoryTags: OciTagEntity[] = tagsByRepository.get(name) ?? [];
            for (const tag of repositoryTags) {
                const manifest: OciManifestEntity | undefined = manifestsByRepositoryAndDigest.get(
                    `${name}\0${tag.manifestDigest}`,
                );
                if (manifest !== undefined) {
                    catalogTags.push({
                        name: tag.name,
                        manifest,
                        createdAt: tag.createdAt,
                        updatedAt: tag.updatedAt,
                    });
                }
            }
            result.push({
                repositoryName: name,
                tags: catalogTags,
                manifests: manifestsByRepository.get(name) ?? [],
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolves display description and build provenance for a manifest, preferring explicit provenance and manifest
    // annotations and falling back to org.opencontainers.image.* labels in the image config JSON blob (including the
    // primary child manifest of an OCI image index).
    async manifestMetadata(manifestEntity: OciManifestEntity): Promise<OciManifestMetadata> {
        const directAnnotations: Record<string, string> = manifestEntity.annotations();
        let description: string | null = directAnnotations["org.opencontainers.image.description"] || null;
        let source: TransactionSource = manifestEntity.effectiveSource();
        const hasRepoAndCommit: boolean = Boolean(source.githubRepo && source.githubCommit);
        const hasDescription: boolean = description !== null;

        if (!(hasRepoAndCommit && hasDescription)) {
            const configLabels: Record<string, string> = await this.readImageConfigLabels(manifestEntity);
            if (description === null) {
                description = configLabels["org.opencontainers.image.description"] || null;
            }
            const labelFallback: GitHubTraceability = GitHubTraceability.fromOptionalValues(
                configLabels["org.opencontainers.image.revision"],
                configLabels["org.opencontainers.image.source"],
            );
            const mergedCommit: string | undefined = source.githubCommit ?? labelFallback.githubCommit;
            const mergedRepo: string | undefined = source.githubRepo ?? labelFallback.githubRepo;
            source = {
                ...(mergedCommit !== undefined ? {githubCommit: mergedCommit} : {}),
                ...(mergedRepo !== undefined ? {githubRepo: mergedRepo} : {}),
                ...(source.buildUrl !== undefined ? {buildUrl: source.buildUrl} : {}),
                ...(source.buildLabel !== undefined ? {buildLabel: source.buildLabel} : {}),
            };
        }

        const result: OciManifestMetadata = {
            description,
            source,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // resolves build provenance for a manifest, including config-blob org.opencontainers.image.* label fallback.
    async effectiveSource(manifestEntity: OciManifestEntity): Promise<TransactionSource> {
        const metadata: OciManifestMetadata = await this.manifestMetadata(manifestEntity);
        const result: TransactionSource = metadata.source;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // inspects a manifest's layers, config descriptor, multi-platform child descriptors, config labels, and provenance.
    async inspectManifest(manifestEntity: OciManifestEntity): Promise<OciManifestInspection> {
        const metadata: OciManifestMetadata = await this.manifestMetadata(manifestEntity);
        let configDescriptor: OciDescriptor | null = null;
        let layerDescriptors: OciDescriptor[] = [];
        let childManifests: OciChildManifestDescriptor[] = [];
        let configLabels: Record<string, string> = {};

        try {
            const manifestDigest: OciDigest = OciDigest.parse(manifestEntity.digest);
            const manifestBytes: Buffer = await this.readBlob(manifestDigest);
            const parsedManifest: OciManifest = OciManifest.parse(manifestBytes, manifestEntity.mediaType);
            configDescriptor = parsedManifest.configDescriptor;
            if (configDescriptor !== null) {
                layerDescriptors = parsedManifest.blobDescriptors.slice(1);
                configLabels = await this.extractConfigBlobLabels(configDescriptor);
            }
            else {
                layerDescriptors = parsedManifest.blobDescriptors;
            }

            if (parsedManifest.manifestDescriptors.length > 0) {
                const platformByDigest: Map<string, string> = OciRepository.parsePlatformsByDigest(manifestBytes);
                childManifests = parsedManifest.manifestDescriptors.map((descriptor) => ({
                    mediaType: descriptor.mediaType,
                    digest: descriptor.digest.value,
                    size: descriptor.size,
                    platform: platformByDigest.get(descriptor.digest.value) ?? null,
                }));
                if (Object.keys(configLabels).length === 0) {
                    configLabels = await this.readImageConfigLabels(manifestEntity);
                }
            }
        }
        catch {
            configDescriptor = null;
            layerDescriptors = [];
            childManifests = [];
            configLabels = {};
        }

        const result: OciManifestInspection = {
            description: metadata.description,
            source: metadata.source,
            configDescriptor,
            layerDescriptors,
            childManifests,
            configLabels,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // reads fallback labels from a manifest's config JSON blob (or an OCI image index's primary child manifest),
    // returning an empty map when the manifest is not a container image or its config blob is unavailable.
    private async readImageConfigLabels(manifestEntity: OciManifestEntity): Promise<Record<string, string>> {
        let result: Record<string, string> = {};
        try {
            const manifestDigest: OciDigest = OciDigest.parse(manifestEntity.digest);
            const manifestBytes: Buffer = await this.readBlob(manifestDigest);
            const parsedManifest: OciManifest = OciManifest.parse(manifestBytes, manifestEntity.mediaType);
            if (parsedManifest.configDescriptor !== null) {
                result = await this.extractConfigBlobLabels(parsedManifest.configDescriptor);
            }
            else if (parsedManifest.manifestDescriptors.length > 0) {
                for (const childDescriptor of parsedManifest.manifestDescriptors) {
                    const childLabels: Record<string, string> = await this.readChildManifestLabels(childDescriptor);
                    if (Object.keys(childLabels).length > 0) {
                        result = childLabels;
                        break;
                    }
                }
            }
        }
        catch {
            result = {};
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // inspects one child manifest inside an OCI image index for annotations and config-blob Labels.
    private async readChildManifestLabels(childDescriptor: OciDescriptor): Promise<Record<string, string>> {
        let result: Record<string, string> = {};
        try {
            const childBytes: Buffer = await this.readBlob(childDescriptor.digest);
            const childManifest: OciManifest = OciManifest.parse(childBytes, childDescriptor.mediaType);
            let configLabels: Record<string, string> = {};
            if (childManifest.configDescriptor !== null) {
                configLabels = await this.extractConfigBlobLabels(childManifest.configDescriptor);
            }
            result = {
                ...configLabels,
                ...childManifest.annotations,
            };
        }
        catch {
            result = {};
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parses container_config.Labels and config.Labels from a small JSON config blob.
    private async extractConfigBlobLabels(configDescriptor: OciDescriptor): Promise<Record<string, string>> {
        const result: Record<string, string> = {};
        if (configDescriptor.size <= OciRepository.MAXIMUM_CONFIG_BLOB_BYTES) {
            try {
                const configBytes: Buffer = await this.readBlob(configDescriptor.digest);
                const rawJson: unknown = JSON.parse(configBytes.toString("utf8"));
                const parsed: z.ZodSafeParseResult<z.infer<typeof ImageConfigLabelsSchema>> =
                    ImageConfigLabelsSchema.safeParse(rawJson);
                if (parsed.success) {
                    OciRepository.copyStringLabels(parsed.data.container_config?.Labels, result);
                    OciRepository.copyStringLabels(parsed.data.config?.Labels, result);
                }
            }
            catch {
                // non-JSON artifact config blobs carry no Docker/OCI image Labels.
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // verify all config, layer, and child manifest descriptors against the union of content staged in transactionId and
    // content already published in repositoryName.
    private async checkStagedManifestReferences(
        entityManager: EntityManager,
        transactionId: string,
        repositoryName: string,
        manifest: OciManifest,
    ): Promise<void> {
        const blobDigests: string[] = manifest.blobDescriptors.map((descriptor) => descriptor.digest.value);
        const committedBlobs: OciBlobEntity[] = await OciBlobEntity.listByRepositoryAndDigests(
            entityManager,
            repositoryName,
            blobDigests,
        );
        const stagedBlobs: TransactionOciBlobEntity[] = await TransactionOciBlobEntity.listByDigests(
            entityManager,
            transactionId,
            repositoryName,
            blobDigests,
        );
        const blobByDigest: Map<string, {size: number}> = new Map();
        for (const blob of committedBlobs) {
            blobByDigest.set(blob.digest, blob);
        }
        for (const blob of stagedBlobs) {
            blobByDigest.set(blob.digest, blob);
        }
        for (const descriptor of manifest.blobDescriptors) {
            this.checkDescriptor(descriptor, blobByDigest.get(descriptor.digest.value), "blob");
        }

        const manifestDigests: string[] = manifest.manifestDescriptors.map((descriptor) => descriptor.digest.value);
        const committedManifests: OciManifestEntity[] = await OciManifestEntity.listByRepositoryAndDigests(
            entityManager,
            repositoryName,
            manifestDigests,
        );
        const stagedManifests: TransactionOciManifestEntity[] = await TransactionOciManifestEntity.listByDigests(
            entityManager,
            transactionId,
            repositoryName,
            manifestDigests,
        );
        const manifestByDigest: Map<string, {size: number}> = new Map();
        for (const item of committedManifests) {
            manifestByDigest.set(item.digest, item);
        }
        for (const item of stagedManifests) {
            manifestByDigest.set(item.digest, item);
        }
        for (const descriptor of manifest.manifestDescriptors) {
            this.checkDescriptor(descriptor, manifestByDigest.get(descriptor.digest.value), "manifest");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one descriptor must name existing content of exactly the declared size.
    private checkDescriptor(
        descriptor: OciDescriptor,
        content: {size: number} | undefined,
        kind: "blob" | "manifest",
    ): void {
        if (content === undefined) {
            const code: string = kind === "blob" ? "MANIFEST_BLOB_UNKNOWN" : "MANIFEST_UNKNOWN";
            throw new OciError(400, code, `The manifest refers to an unknown ${kind}.`, descriptor.digest.value);
        }
        if (content.size !== descriptor.size) {
            throw new OciError(400, "MANIFEST_INVALID", "A descriptor size does not match its content.", descriptor.digest.value);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    private uploadPath(id: string): string {
        const result: string = path.join(this.uploadRoot, `${id}.part`);
        return result;
    }
}
