// the OCI registry's domain operations: content-addressed blobs, resumable uploads, immutable manifests and mutable tags.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as z from "zod";
import type {EntityManager} from "@mikro-orm/sql";
import {BlobStore} from "@/core/storage/blobs/blob-store";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";
import {OciManifest} from "@/modules/oci/oci-manifest";
import type {OciDescriptor} from "@/modules/oci/oci-manifest";
import {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciTagEntity} from "@/modules/oci/persistence/oci-tag-entity";
import {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";

// =====================================================================================================================
// one page of a repository's tags.
export type OciTagPage = {
    tags: string[];
    hasMore: boolean;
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
    private static readonly REPOSITORY_NAME_REGEXP: RegExp =
        /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;

    // maximum size of an image config JSON blob inspected for fallback org.opencontainers.image.* Labels.
    private static readonly MAXIMUM_CONFIG_BLOB_BYTES: number = 1024 * 1024;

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
    // check the distribution specification's repository-name grammar before using a name in a route or record.
    static requireRepositoryName(value: string): string {
        const isValid: boolean = value.length <= 255 && OciRepository.REPOSITORY_NAME_REGEXP.test(value);
        if (!isValid) {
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

    // -----------------------------------------------------------------------------------------------------------------
    constructor(root: string) {
        this.blobStore = new BlobStore(path.join(root, "blobs"));
        this.uploadRoot = path.join(root, "uploads");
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
    // open a durable resumable upload record in the caller's database transaction.
    beginUpload(entityManager: EntityManager, repositoryName: string): OciUploadEntity {
        const result: OciUploadEntity = OciUploadEntity.create(entityManager, repositoryName);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // create the empty temporary .part file on disk outside the database transaction.
    async createUploadFile(id: string): Promise<void> {
        await fs.mkdir(this.uploadRoot, {recursive: true});
        await fs.writeFile(this.uploadPath(id), Buffer.alloc(0), {flag: "wx"});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // find a live upload, refusing unknown, repository-mismatched and expired ids alike.
    async upload(entityManager: EntityManager, id: string, repositoryName: string): Promise<OciUploadEntity> {
        const result: OciUploadEntity | null = await OciUploadEntity.findByIdAndRepository(entityManager, id, repositoryName);
        if (result === null) {
            throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "The blob upload is unknown.", id);
        }
        if (result.isExpired(new Date())) {
            throw new OciError(404, "BLOB_UPLOAD_UNKNOWN", "The blob upload has expired.", id);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // append the next chunk at the current offset, checking Content-Range when the client supplies it.
    async appendUpload(upload: OciUploadEntity, bytes: Buffer, contentRange: string | undefined): Promise<void> {
        this.checkContentRange(upload, bytes, contentRange);
        await fs.appendFile(this.uploadPath(upload.id), bytes);
        upload.recordAppend(bytes.length);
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
    // make a stored blob visible in its repository and close the upload in the caller's transaction.
    async completeUpload(entityManager: EntityManager, upload: OciUploadEntity, digest: OciDigest): Promise<OciBlobEntity> {
        const stats: {size: number} = await fs.stat(this.uploadPath(upload.id));
        if (stats.size !== upload.size) {
            throw new OciError(416, "BLOB_UPLOAD_INVALID", "The upload changed while it was being completed.", upload.id);
        }
        let result: OciBlobEntity | null = await OciBlobEntity.findAnyByRepositoryAndDigest(
            entityManager,
            upload.repositoryName,
            digest.value,
        );
        if (result === null) {
            result = OciBlobEntity.create(entityManager, upload.repositoryName, digest.value, upload.size);
        }
        else if (result.deletedAt !== null) {
            result.restore(upload.size, new Date());
        }
        upload.delete(entityManager);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove the temporary file after its upload record has been committed as closed.
    async removeUploadFile(id: string): Promise<void> {
        await fs.rm(this.uploadPath(id), {force: true});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store manifest bytes before the database transaction that validates and publishes their references.
    async storeManifest(manifest: OciManifest): Promise<void> {
        await this.blobStore.put(manifest.bytes);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // publish a manifest by digest, or atomically create or move its tag after checking every referenced descriptor.
    async publishManifest(
        entityManager: EntityManager,
        repositoryName: string,
        manifest: OciManifest,
        reference: string,
    ): Promise<OciManifestEntity> {
        await this.checkManifestReferences(entityManager, repositoryName, manifest);
        const now: Date = new Date();
        let result: OciManifestEntity | null = await OciManifestEntity.findAnyByRepositoryAndDigest(
            entityManager,
            repositoryName,
            manifest.digest.value,
        );
        if (result === null) {
            result = OciManifestEntity.create(
                entityManager,
                repositoryName,
                manifest.digest.value,
                manifest.mediaType,
                manifest.bytes.length,
                manifest.artifactType,
                manifest.subjectDescriptor?.digest.value ?? null,
                manifest.annotations,
            );
        }
        else if (result.deletedAt !== null) {
            result.restore(
                manifest.mediaType,
                manifest.bytes.length,
                manifest.artifactType,
                manifest.subjectDescriptor?.digest.value ?? null,
                manifest.annotations,
                now,
            );
        }
        if (OciDigest.isValid(reference)) {
            if (reference !== manifest.digest.value) {
                throw new OciError(400, "DIGEST_INVALID", "The manifest reference does not match its bytes.", reference);
            }
        }
        else {
            if (!OciManifest.isValidTag(reference)) {
                throw new OciError(400, "TAG_INVALID", "The tag is invalid.", reference);
            }
            const tag: OciTagEntity | null = await OciTagEntity.findAnyByRepositoryAndName(
                entityManager,
                repositoryName,
                reference,
            );
            if (tag === null) {
                OciTagEntity.create(entityManager, repositoryName, reference, manifest.digest.value);
            }
            else {
                tag.pointTo(manifest.digest.value, now);
            }
        }
        return result;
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
    // verify all config, layer, child and subject descriptors in fixed numbers of queries.
    private async checkManifestReferences(
        entityManager: EntityManager,
        repositoryName: string,
        manifest: OciManifest,
    ): Promise<void> {
        const blobs: OciBlobEntity[] = await OciBlobEntity.listByRepositoryAndDigests(
            entityManager,
            repositoryName,
            manifest.blobDescriptors.map((descriptor) => descriptor.digest.value),
        );
        const blobByDigest: Map<string, OciBlobEntity> = new Map(blobs.map((blob) => [blob.digest, blob]));
        for (const descriptor of manifest.blobDescriptors) {
            this.checkDescriptor(descriptor, blobByDigest.get(descriptor.digest.value), "blob");
        }
        const manifests: OciManifestEntity[] = await OciManifestEntity.listByRepositoryAndDigests(
            entityManager,
            repositoryName,
            manifest.manifestDescriptors.map((descriptor) => descriptor.digest.value),
        );
        const manifestByDigest: Map<string, OciManifestEntity> = new Map(manifests.map((item) => [item.digest, item]));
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
    // an optional chunk range must begin at the current upload offset and describe exactly the supplied bytes.
    private checkContentRange(upload: OciUploadEntity, bytes: Buffer, contentRange: string | undefined): void {
        if (contentRange !== undefined) {
            const match: RegExpMatchArray | null = contentRange.trim().match(/^(?:bytes\s+)?(\d+)-(\d+)$/);
            if (match === null) {
                throw new OciError(416, "BLOB_UPLOAD_INVALID", "The Content-Range is invalid.", contentRange);
            }
            const start: number = Number(match[1]);
            const end: number = Number(match[2]);
            const isExpectedStart: boolean = start === upload.size;
            const isExpectedLength: boolean = end === start + bytes.length - 1;
            if (!isExpectedStart || !isExpectedLength) {
                throw new OciError(416, "BLOB_UPLOAD_INVALID", "The chunk does not begin at the upload's current offset.", contentRange);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    private uploadPath(id: string): string {
        const result: string = path.join(this.uploadRoot, `${id}.part`);
        return result;
    }
}
