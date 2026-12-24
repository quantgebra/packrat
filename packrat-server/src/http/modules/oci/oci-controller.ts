// the OCI Distribution Specification HTTP API under /v2, with authenticated pulls and upload-key-scoped pushes.
import express from "express";
import type {NextFunction, Request, RequestHandler, Response} from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import type {AuthController} from "@/http/auth/auth-controller";
import type {AuditService} from "@/core/audit/audit-service";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {DownloadStats} from "@/core/stats/download-stats";
import {OciModule} from "@/modules/oci/oci-module";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";
import {OciManifest} from "@/modules/oci/oci-manifest";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";
import type {OciTagPage} from "@/modules/oci/persistence/oci-repository";
import type {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import type {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import type {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";

// =====================================================================================================================
// one byte range requested for a blob.
type OciByteRange = {
    start: number;
    end: number;
};

// =====================================================================================================================
// one manifest entry in a referrers response.
type OciReferrerDescriptor = {
    mediaType: string;
    digest: string;
    size: number;
    artifactType?: string;
    annotations: Record<string, string>;
};

// =====================================================================================================================
export class OciController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly BLOB_UPLOADS_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/uploads\/$/;
    private static readonly BLOB_UPLOAD_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/uploads\/([0-9a-f-]{36})$/;
    private static readonly BLOB_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/([^/]+)$/;
    private static readonly MANIFEST_REGEXP: RegExp = /^\/v2\/(.+)\/manifests\/([^/]+)$/;
    private static readonly REFERRERS_REGEXP: RegExp = /^\/v2\/(.+)\/referrers\/([^/]+)$/;
    private static readonly TAGS_REGEXP: RegExp = /^\/v2\/(.+)\/tags\/list$/;
    private static readonly DEFAULT_TAG_COUNT: number = 100;
    private static readonly MAXIMUM_TAG_COUNT: number = 1000;

    // -----------------------------------------------------------------------------------------------------------------
    // read a single-range request, rejecting malformed, multiple and unsatisfiable ranges.
    private static byteRange(value: string | undefined, size: number): OciByteRange | null {
        let result: OciByteRange | null = null;
        if (value !== undefined) {
            const match: RegExpMatchArray | null = value.trim().match(/^bytes=(\d+)-(\d*)$/);
            if (match === null) {
                throw new OciError(416, "RANGE_INVALID", "The requested byte range is invalid.", value);
            }
            const start: number = Number(match[1]);
            const requestedEnd: number | null = match[2] === "" ? null : Number(match[2]);
            const end: number = requestedEnd === null ? size - 1 : Math.min(requestedEnd, size - 1);
            const isSatisfiable: boolean = start < size && start <= end;
            if (!isSatisfiable) {
                throw new OciError(416, "RANGE_INVALID", "The requested byte range is outside the blob.", value);
            }
            result = {start, end};
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly ociRepository: OciRepository;
    private readonly authController: AuthController;
    private readonly auditService: AuditService;
    private readonly downloadStats: DownloadStats;
    private readonly blobBodyParser: RequestHandler;
    private readonly manifestBodyParser: RequestHandler;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        ociRepository: OciRepository,
        authController: AuthController,
        auditService: AuditService,
        downloadStats: DownloadStats,
    ) {
        this.ociRepository = ociRepository;
        this.authController = authController;
        this.auditService = auditService;
        this.downloadStats = downloadStats;
        this.blobBodyParser = express.raw({
            limit: "64mb",
            type: () => true,
        });
        this.manifestBodyParser = express.raw({
            limit: "4mb",
            type: () => true,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the standard distribution routes; authentication runs before any request body is parsed.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const machine: RequestHandler = this.authController.requirePackageActor.bind(this.authController);
        result.use("/v2", (_req, res, next) => {
            res.set("Docker-Distribution-API-Version", "registry/2.0");
            next();
        });
        result.use("/v2", machine);
        result.get(["/v2", "/v2/"], this.endpoint(this.apiCheck));
        result.post(OciController.BLOB_UPLOADS_REGEXP, this.blobBodyParser, this.endpoint(this.beginUpload));
        result.get(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.uploadStatus));
        result.patch(OciController.BLOB_UPLOAD_REGEXP, this.blobBodyParser, this.endpoint(this.appendUpload));
        result.put(OciController.BLOB_UPLOAD_REGEXP, this.blobBodyParser, this.endpoint(this.finishUpload));
        result.delete(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.cancelUpload));
        result.head(OciController.BLOB_REGEXP, this.endpoint(this.readBlob));
        result.get(OciController.BLOB_REGEXP, this.endpoint(this.readBlob));
        result.delete(OciController.BLOB_REGEXP, this.endpoint(this.unsupportedContentChange));
        result.put(OciController.MANIFEST_REGEXP, this.manifestBodyParser, this.endpoint(this.publishManifest));
        result.head(OciController.MANIFEST_REGEXP, this.endpoint(this.readManifest));
        result.get(OciController.MANIFEST_REGEXP, this.endpoint(this.readManifest));
        result.delete(OciController.MANIFEST_REGEXP, this.endpoint(this.unsupportedContentChange));
        result.get(OciController.REFERRERS_REGEXP, this.endpoint(this.referrers));
        result.get(OciController.TAGS_REGEXP, this.endpoint(this.tags));
        result.use("/v2", this.errorHandler.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // express 4-style handlers forward promise and body-parser failures to one OCI error writer.
    private endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
        const result: RequestHandler = (req, res): void => {
            void handler.call(this, req, res).catch((error: unknown) => this.failure(req, res, error));
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private errorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
        if (res.headersSent) {
            next(error);
        }
        else {
            this.failure(req, res, error);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // expected failures use the distribution error envelope; programming errors remain generic.
    private failure(req: Request, res: Response, error: unknown): void {
        let status: number = 500;
        let code: string = "INTERNAL";
        let message: string = "The registry operation failed.";
        let detail: string | null = null;
        if (error instanceof OciError) {
            status = error.status;
            code = error.code;
            message = error.message;
            detail = error.detail;
        }
        else {
            const bodyParserStatus: unknown = typeof error === "object" && error !== null
                ? (error as {status?: unknown}).status
                : undefined;
            if (bodyParserStatus === 413) {
                status = 413;
                code = "SIZE_INVALID";
                message = "The request body exceeds the registry's limit.";
            }
            else {
                console.error("OCI request failed", error);
            }
        }
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "OCI_REQUEST_FAILED",
            resourceType: "oci",
            statusCode: status,
            errorCode: code,
        });
        res.status(status).json({
            errors: [
                {
                    code,
                    message,
                    detail,
                },
            ],
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the API version check doubles as the credential check used by docker login.
    private async apiCheck(_req: Request, res: Response): Promise<void> {
        res.status(200).json({});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a resumable session, or accept a complete blob when the digest query names one.
    private async beginUpload(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const digestText: string | null = OciController.queryText(req, "digest");
        const upload: OciUploadEntity = await this.transaction(
            res,
            async (entityManager: EntityManager): Promise<OciUploadEntity> =>
                this.ociRepository.beginUpload(entityManager, repositoryName),
        );
        await this.ociRepository.createUploadFile(upload.id);
        if (digestText === null) {
            OciController.setUploadHeaders(res, upload);
            res.status(202).set("Content-Length", "0").end();
        }
        else {
            const bytes: Buffer = OciController.body(req);
            await this.transaction(res, async (entityManager) => {
                const current: OciUploadEntity = await this.ociRepository.upload(entityManager, upload.id, repositoryName);
                await this.ociRepository.appendUpload(current, bytes, req.get("Content-Range"));
            });
            await this.completeUpload(req, res, upload.id, repositoryName, OciDigest.parse(digestText));
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // append one chunk and report the new resumption offset.
    private async appendUpload(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const id: string = OciController.uploadId(req);
        const bytes: Buffer = OciController.body(req);
        const upload: OciUploadEntity = await this.transaction(res, async (entityManager) => {
            const current: OciUploadEntity = await this.ociRepository.upload(entityManager, id, repositoryName);
            await this.ociRepository.appendUpload(current, bytes, req.get("Content-Range"));
            return current;
        });
        OciController.setUploadHeaders(res, upload);
        res.status(202).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // append an optional final chunk, verify the digest and publish the blob.
    private async finishUpload(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const id: string = OciController.uploadId(req);
        const digestText: string | null = OciController.queryText(req, "digest");
        if (digestText === null) {
            throw new OciError(400, "DIGEST_INVALID", "Completing a blob upload requires its digest query parameter.");
        }
        const bytes: Buffer = OciController.body(req);
        if (bytes.length > 0) {
            await this.transaction(res, async (entityManager) => {
                const current: OciUploadEntity = await this.ociRepository.upload(entityManager, id, repositoryName);
                await this.ociRepository.appendUpload(current, bytes, req.get("Content-Range"));
            });
        }
        await this.completeUpload(req, res, id, repositoryName, OciDigest.parse(digestText));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store the completed file outside a database transaction, then make its repository record and close the upload.
    private async completeUpload(
        req: Request,
        res: Response,
        id: string,
        repositoryName: string,
        expectedDigest: OciDigest,
    ): Promise<void> {
        const pending: OciUploadEntity = await this.transaction(
            res,
            (entityManager) => this.ociRepository.upload(entityManager, id, repositoryName),
        );
        const storedDigest: OciDigest = await this.ociRepository.storeUpload(pending, expectedDigest);
        const current: OciUploadEntity = await this.transaction(
            res,
            (entityManager) => this.ociRepository.upload(entityManager, id, repositoryName),
        );
        const blob: OciBlobEntity = await this.transaction(
            res,
            (entityManager) => this.ociRepository.completeUpload(entityManager, current, storedDigest),
        );
        await this.ociRepository.removeUploadFile(id);
        res.set("Location", OciController.blobPath(repositoryName, storedDigest.value));
        res.set("Docker-Content-Digest", storedDigest.value);
        res.status(201).set("Content-Length", "0").end();
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "OCI_BLOB_UPLOADED",
            resourceType: "oci_blob",
            resourceId: `${repositoryName}@${blob.digest}`,
            statusCode: 201,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // report where a client may resume an upload.
    private async uploadStatus(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const upload: OciUploadEntity = await this.transaction(
            res,
            (entityManager) => this.ociRepository.upload(entityManager, OciController.uploadId(req), repositoryName),
        );
        OciController.setUploadHeaders(res, upload);
        res.status(204).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // cancel only the upload session; published content is unaffected.
    private async cancelUpload(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const id: string = OciController.uploadId(req);
        await this.transaction(res, async (entityManager) => {
            const upload: OciUploadEntity = await this.ociRepository.upload(entityManager, id, repositoryName);
            upload.delete(entityManager);
        });
        await this.ociRepository.removeUploadFile(id);
        res.status(204).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // publish a manifest or index after all its references have been checked.
    private async publishManifest(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        this.requireWrite(req, repositoryName);
        const reference: string = OciController.reference(req);
        const manifest: OciManifest = OciManifest.parse(OciController.body(req), req.get("Content-Type"));
        await this.ociRepository.storeManifest(manifest);
        const stored: OciManifestEntity = await this.transaction(
            res,
            (entityManager) => this.ociRepository.publishManifest(entityManager, repositoryName, manifest, reference),
        );
        res.set("Location", OciController.manifestPath(repositoryName, stored.digest));
        res.set("Docker-Content-Digest", stored.digest);
        if (manifest.subjectDescriptor !== null) {
            res.set("OCI-Subject", manifest.subjectDescriptor.digest.value);
        }
        res.status(201).set("Content-Length", "0").end();
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "OCI_MANIFEST_PUBLISHED",
            resourceType: "oci_manifest",
            resourceId: `${repositoryName}@${stored.digest}`,
            statusCode: 201,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve an immutable manifest directly or resolve a tag first; HEAD returns the same metadata without bytes.
    private async readManifest(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        const reference: string = OciController.reference(req);
        const manifest: OciManifestEntity | null = await this.transaction(
            res,
            (entityManager) => this.ociRepository.manifest(entityManager, repositoryName, reference),
        );
        if (manifest === null) {
            throw new OciError(404, "MANIFEST_UNKNOWN", "The manifest or tag is unknown.", reference);
        }
        res.set("Content-Type", manifest.mediaType);
        res.set("Docker-Content-Digest", manifest.digest);
        res.set("ETag", `"${manifest.digest}"`);
        res.set("Content-Length", String(manifest.size));
        if (req.method === "HEAD") {
            res.status(200).end();
        }
        else {
            const bytes: Buffer = await this.ociRepository.readBlob(OciDigest.parse(manifest.digest));
            res.status(200).send(bytes);
            this.recordDownload(req, res, repositoryName, reference, manifest.digest, "OCI_MANIFEST_DOWNLOADED");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve a blob, including one byte range, with its digest and exact length.
    private async readBlob(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        const digest: OciDigest = OciDigest.parse(OciController.reference(req));
        const blob: OciBlobEntity | null = await this.transaction(
            res,
            (entityManager) => this.ociRepository.blob(entityManager, repositoryName, digest),
        );
        if (blob === null) {
            throw new OciError(404, "BLOB_UNKNOWN", "The blob is unknown in this repository.", digest.value);
        }
        const range: OciByteRange | null = OciController.byteRange(req.get("Range"), blob.size);
        const status: number = range === null ? 200 : 206;
        const contentLength: number = range === null ? blob.size : range.end - range.start + 1;
        res.set("Content-Type", "application/octet-stream");
        res.set("Docker-Content-Digest", blob.digest);
        res.set("Accept-Ranges", "bytes");
        res.set("Content-Length", String(contentLength));
        if (range !== null) {
            res.set("Content-Range", `bytes ${range.start}-${range.end}/${blob.size}`);
        }
        if (req.method === "HEAD") {
            res.status(status).end();
        }
        else {
            const bytes: Buffer = await this.ociRepository.readBlob(digest);
            const content: Buffer = range === null ? bytes : bytes.subarray(range.start, range.end + 1);
            res.status(status).send(content);
            this.recordDownload(req, res, repositoryName, digest.value, blob.digest, "OCI_BLOB_DOWNLOADED");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list an OCI index of manifests that refer to the requested subject, with optional artifactType filtering.
    private async referrers(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        const subjectDigest: OciDigest = OciDigest.parse(OciController.reference(req));
        const artifactType: string | null = OciController.queryText(req, "artifactType");
        const manifests: OciManifestEntity[] = await this.transaction(
            res,
            (entityManager) => this.ociRepository.referrers(entityManager, repositoryName, subjectDigest, artifactType),
        );
        const descriptors: OciReferrerDescriptor[] = manifests.map((manifest) => ({
            mediaType: manifest.mediaType,
            digest: manifest.digest,
            size: manifest.size,
            ...(manifest.artifactType === null ? {} : {artifactType: manifest.artifactType}),
            annotations: manifest.annotations(),
        }));
        if (artifactType !== null) {
            res.set("OCI-Filters-Applied", "artifactType");
        }
        res.set("Content-Type", "application/vnd.oci.image.index.v1+json");
        res.status(200).send(Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.index.v1+json",
            manifests: descriptors,
        })));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // content deletion is deliberately unsupported in this version; 405 lets clients discover that cleanly.
    private async unsupportedContentChange(_req: Request, _res: Response): Promise<void> {
        throw new OciError(405, "UNSUPPORTED", "Deleting OCI content is not supported.");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list tags and provide the next-page link when another page exists.
    private async tags(req: Request, res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        const maximumCount: number = OciController.tagCount(req);
        const last: string | null = OciController.queryText(req, "last");
        if (last !== null && !OciManifest.isValidTag(last)) {
            throw new OciError(400, "TAG_INVALID", "The last tag is invalid.", last);
        }
        const page: OciTagPage = await this.transaction(
            res,
            (entityManager) => this.ociRepository.tags(entityManager, repositoryName, last, maximumCount),
        );
        if (page.hasMore) {
            const nextLast: string = page.tags[page.tags.length - 1];
            res.set("Link", `</v2/${repositoryName}/tags/list?n=${maximumCount}&last=${encodeURIComponent(nextLast)}>; rel="next"`);
        }
        res.status(200).json({
            name: repositoryName,
            tags: page.tags,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // only an upload key whose /oci/main scope contains the repository may change it.
    private requireWrite(req: Request, repositoryName: string): void {
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        if (req.auth?.canWrite(namespacePath) !== true) {
            throw new OciError(403, "DENIED", "This credential may not publish to the requested repository.", repositoryName);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    private recordDownload(
        req: Request,
        res: Response,
        repositoryName: string,
        version: string,
        digest: string,
        action: string,
    ): void {
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action,
            resourceType: "oci",
            resourceId: `${repositoryName}@${digest}`,
            statusCode: res.statusCode,
        });
        this.downloadStats.increment({
            mount: OciModule.mount,
            packageName: repositoryName,
            version,
            fileName: digest,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    private transaction<T>(res: Response, work: (entityManager: EntityManager) => Promise<T>): Promise<T> {
        const result: Promise<T> = requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(work);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static repositoryName(req: Request): string {
        const result: string = OciRepository.requireRepositoryName(String(req.params[0] ?? ""));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static uploadId(req: Request): string {
        const result: string = String(req.params[1] ?? "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static reference(req: Request): string {
        const result: string = String(req.params[1] ?? "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static body(req: Request): Buffer {
        const result: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static queryText(req: Request, name: string): string | null {
        const value: unknown = req.query[name];
        const result: string | null = typeof value === "string" ? value : null;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static tagCount(req: Request): number {
        const text: string | null = OciController.queryText(req, "n");
        let result: number = OciController.DEFAULT_TAG_COUNT;
        if (text !== null) {
            const isWholeNumber: boolean = /^\d+$/.test(text);
            const parsed: number = Number(text);
            const isInRange: boolean = parsed >= 1 && parsed <= OciController.MAXIMUM_TAG_COUNT;
            if (!isWholeNumber || !isInRange) {
                throw new OciError(400, "PAGINATION_INVALID", "The n parameter must be from 1 to 1000.", text);
            }
            result = parsed;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static setUploadHeaders(res: Response, upload: OciUploadEntity): void {
        res.set("Location", OciController.uploadPath(upload.repositoryName, upload.id));
        res.set("Docker-Upload-UUID", upload.id);
        res.set("Range", `0-${Math.max(0, upload.size - 1)}`);
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static uploadPath(repositoryName: string, id: string): string {
        const result: string = `/v2/${repositoryName}/blobs/uploads/${id}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static blobPath(repositoryName: string, digest: string): string {
        const result: string = `/v2/${repositoryName}/blobs/${digest}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static manifestPath(repositoryName: string, digest: string): string {
        const result: string = `/v2/${repositoryName}/manifests/${digest}`;
        return result;
    }
}
