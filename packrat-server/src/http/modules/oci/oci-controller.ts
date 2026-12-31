// the OCI Distribution Specification HTTP API under /v2: read-only pulls on /v2/<repo>/..., and transactional staging
// pushes (with intra-transaction Buildx/ORAS reads) under /v2/transactions/:id/<repo>/... promoted atomically on commit.
import * as nodeFs from "node:fs";
import * as streamPromises from "node:stream/promises";
import express from "express";
import type {NextFunction, Request, RequestHandler, Response} from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import type {AuthController} from "@/http/auth/auth-controller";
import type {AuditService} from "@/core/audit/audit-service";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {DownloadStats} from "@/core/stats/download-stats";
import {TransactionError} from "@/core/transactions/transaction";
import type {TransactionService} from "@/core/transactions/transaction-service";
import {OciModule} from "@/modules/oci/oci-module";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";
import {OciManifest} from "@/modules/oci/oci-manifest";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";
import type {OciTagPage, OciUploadRange} from "@/modules/oci/persistence/oci-repository";
import type {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import type {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import type {OciUploadEntity} from "@/modules/oci/persistence/oci-upload-entity";
import type {TransactionOciBlobEntity} from "@/modules/oci/persistence/transaction-oci-blob-entity";
import type {TransactionOciManifestEntity} from "@/modules/oci/persistence/transaction-oci-manifest-entity";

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
// pre-checked upload offset and optional Content-Range captured before streaming bytes to disk.
type PreparedUploadAppend = {
    startOffset: number;
    range: OciUploadRange | null;
};

// =====================================================================================================================
export class OciController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly TXN_BLOB_UPLOADS_REGEXP: RegExp = /^\/v2\/transactions\/([^/]+)\/(.+)\/blobs\/uploads\/$/;
    private static readonly TXN_BLOB_UPLOAD_REGEXP: RegExp =
        /^\/v2\/transactions\/([^/]+)\/(.+)\/blobs\/uploads\/([0-9a-f-]{36})$/;
    private static readonly TXN_BLOB_REGEXP: RegExp = /^\/v2\/transactions\/([^/]+)\/(.+)\/blobs\/([^/]+)$/;
    private static readonly TXN_MANIFEST_REGEXP: RegExp = /^\/v2\/transactions\/([^/]+)\/(.+)\/manifests\/([^/]+)$/;

    private static readonly BLOB_UPLOADS_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/uploads\/$/;
    private static readonly BLOB_UPLOAD_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/uploads\/([0-9a-f-]{36})$/;
    private static readonly BLOB_REGEXP: RegExp = /^\/v2\/(.+)\/blobs\/([^/]+)$/;
    private static readonly MANIFEST_REGEXP: RegExp = /^\/v2\/(.+)\/manifests\/([^/]+)$/;
    private static readonly REFERRERS_REGEXP: RegExp = /^\/v2\/(.+)\/referrers\/([^/]+)$/;
    private static readonly TAGS_REGEXP: RegExp = /^\/v2\/(.+)\/tags\/list$/;
    private static readonly DEFAULT_TAG_COUNT: number = 100;
    private static readonly MAXIMUM_TAG_COUNT: number = 1000;
    private static readonly EARLY_REJECTION_DRAIN_BYTES: number = 1024 * 1024;

    // -----------------------------------------------------------------------------------------------------------------
    // close keep-alive and drain up to a small bounded tail when an upload fails before the client finishes streaming.
    private static prepareConnectionForEarlyError(req: Request, res: Response): void {
        if (!req.complete && !req.destroyed) {
            res.set("Connection", "close");
            req.on("error", () => undefined);
            let drainedBytes: number = 0;
            const onData = (chunk: Buffer | string): void => {
                const byteLength: number = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
                drainedBytes += byteLength;
                if (drainedBytes > OciController.EARLY_REJECTION_DRAIN_BYTES) {
                    req.off("data", onData);
                    req.pause();
                    if (res.writableFinished) {
                        req.destroy();
                    }
                    else {
                        res.once("finish", () => {
                            if (!req.destroyed) {
                                req.destroy();
                            }
                        });
                    }
                }
            };
            req.on("data", onData);
            req.resume();
        }
    }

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

    // -----------------------------------------------------------------------------------------------------------------
    // convert a core TransactionError from /v2/transactions/:id/... into the standard OCI distribution error envelope.
    private static translateTransactionError(error: TransactionError): OciError {
        let result: OciError;
        if (error.message === "transaction_not_found" || error.message === "invalid_transaction_id") {
            result = new OciError(404, "NAME_UNKNOWN", "The publish transaction was not found.");
        }
        else if (error.message === "transaction_forbidden" || error.message === "upload_forbidden") {
            result = new OciError(
                403,
                "DENIED",
                "This credential may not publish to the requested transaction or OCI repository.",
            );
        }
        else {
            result = new OciError(error.status, "DENIED", "The publish transaction is not open.", error.message);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionId(req: Request): string {
        const result: string = String(req.params[0] ?? "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionRepositoryName(req: Request): string {
        const result: string = OciRepository.requireRepositoryName(String(req.params[1] ?? ""));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionUploadId(req: Request): string {
        const result: string = String(req.params[2] ?? "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionReference(req: Request): string {
        const result: string = String(req.params[2] ?? "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static repositoryName(req: Request): string {
        const result: string = OciRepository.requireRepositoryName(String(req.params[0] ?? ""));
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
    private static setTransactionUploadHeaders(res: Response, transactionId: string, upload: OciUploadEntity): void {
        res.set("Location", OciController.transactionUploadPath(transactionId, upload.repositoryName, upload.id));
        res.set("Docker-Upload-UUID", upload.id);
        res.set("Range", `0-${Math.max(0, upload.size - 1)}`);
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionUploadPath(transactionId: string, repositoryName: string, id: string): string {
        const result: string = `/v2/transactions/${transactionId}/${repositoryName}/blobs/uploads/${id}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionBlobPath(transactionId: string, repositoryName: string, digest: string): string {
        const result: string = `/v2/transactions/${transactionId}/${repositoryName}/blobs/${digest}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static transactionManifestPath(transactionId: string, repositoryName: string, digest: string): string {
        const result: string = `/v2/transactions/${transactionId}/${repositoryName}/manifests/${digest}`;
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly ociRepository: OciRepository;
    private readonly transactionService: TransactionService;
    private readonly authController: AuthController;
    private readonly auditService: AuditService;
    private readonly downloadStats: DownloadStats;
    private readonly manifestBodyParser: RequestHandler;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        ociRepository: OciRepository,
        transactionService: TransactionService,
        authController: AuthController,
        auditService: AuditService,
        downloadStats: DownloadStats,
    ) {
        this.ociRepository = ociRepository;
        this.transactionService = transactionService;
        this.authController = authController;
        this.auditService = auditService;
        this.downloadStats = downloadStats;
        this.manifestBodyParser = express.raw({
            limit: "4mb",
            type: () => true,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect transactional staging routes first (/v2/transactions/:id/<repo>/...) followed by canonical read-only
    // distribution routes (/v2/<repo>/...). Authentication runs before any request body is parsed.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const machine: RequestHandler = this.authController.requirePackageActor.bind(this.authController);
        result.use("/v2", (_req, res, next) => {
            res.set("Docker-Distribution-API-Version", "registry/2.0");
            next();
        });
        result.use("/v2", machine);
        result.get(["/v2", "/v2/"], this.endpoint(this.apiCheck));

        // transactional staging routes under /v2/transactions/:id/<repo>/...
        result.post(
            OciController.TXN_BLOB_UPLOADS_REGEXP,
            this.endpoint(this.beginTransactionUpload),
        );
        result.get(OciController.TXN_BLOB_UPLOAD_REGEXP, this.endpoint(this.transactionUploadStatus));
        result.patch(
            OciController.TXN_BLOB_UPLOAD_REGEXP,
            this.endpoint(this.appendTransactionUpload),
        );
        result.put(
            OciController.TXN_BLOB_UPLOAD_REGEXP,
            this.endpoint(this.finishTransactionUpload),
        );
        result.delete(OciController.TXN_BLOB_UPLOAD_REGEXP, this.endpoint(this.cancelTransactionUpload));
        result.head(OciController.TXN_BLOB_REGEXP, this.endpoint(this.readTransactionBlob));
        result.get(OciController.TXN_BLOB_REGEXP, this.endpoint(this.readTransactionBlob));
        result.put(
            OciController.TXN_MANIFEST_REGEXP,
            this.manifestBodyParser,
            this.endpoint(this.stageTransactionManifest),
        );
        result.head(OciController.TXN_MANIFEST_REGEXP, this.endpoint(this.readTransactionManifest));
        result.get(OciController.TXN_MANIFEST_REGEXP, this.endpoint(this.readTransactionManifest));

        // canonical read-only routes under /v2/<repo>/... (bare pushes are refused cleanly)
        result.post(OciController.BLOB_UPLOADS_REGEXP, this.endpoint(this.refuseDirectPush));
        result.get(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.refuseDirectPush));
        result.patch(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.refuseDirectPush));
        result.put(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.refuseDirectPush));
        result.delete(OciController.BLOB_UPLOAD_REGEXP, this.endpoint(this.refuseDirectPush));
        result.head(OciController.BLOB_REGEXP, this.endpoint(this.readBlob));
        result.get(OciController.BLOB_REGEXP, this.endpoint(this.readBlob));
        result.delete(OciController.BLOB_REGEXP, this.endpoint(this.unsupportedContentChange));
        result.put(OciController.MANIFEST_REGEXP, this.endpoint(this.refuseDirectPush));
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
    private failure(req: Request, res: Response, rawError: unknown): void {
        const error: unknown = rawError instanceof TransactionError
            ? OciController.translateTransactionError(rawError)
            : rawError;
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
        OciController.prepareConnectionForEarlyError(req, res);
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
    // reject bare non-transactional OCI pushes under /v2/<repo>/... so every push enters through /v2/transactions/:id/.
    private async refuseDirectPush(req: Request, _res: Response): Promise<void> {
        const repositoryName: string = OciController.repositoryName(req);
        throw new OciError(
            405,
            "UNSUPPORTED",
            `Direct OCI push is disabled; push to /v2/transactions/<id>/${repositoryName}.`,
            repositoryName,
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a resumable session inside an open transaction, mount an existing cross-repo blob, or accept a single-POST
    // blob when ?digest= is supplied.
    private async beginTransactionUpload(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const mountDigestText: string | null = OciController.queryText(req, "mount");
        const fromRepoText: string | null = OciController.queryText(req, "from");

        let mountedBlob: TransactionOciBlobEntity | null = null;
        if (mountDigestText !== null && fromRepoText !== null && OciDigest.isValid(mountDigestText)) {
            let validFromRepo: string | null = null;
            try {
                validFromRepo = OciRepository.requireRepositoryName(fromRepoText);
            }
            catch {
                validFromRepo = null;
            }
            if (validFromRepo !== null) {
                const mountDigest: OciDigest = OciDigest.parse(mountDigestText);
                mountedBlob = await this.transaction(
                    res,
                    async (entityManager: EntityManager): Promise<TransactionOciBlobEntity | null> => {
                        await this.transactionService.authorizeParticipantWrite(
                            entityManager,
                            transactionId,
                            req.auth!,
                            namespacePath,
                        );
                        const mounted: TransactionOciBlobEntity | null = await this.ociRepository.mountTransactionBlob(
                            entityManager,
                            transactionId,
                            repositoryName,
                            validFromRepo,
                            mountDigest,
                        );
                        return mounted;
                    },
                );
            }
        }

        if (mountedBlob !== null) {
            res.set(
                "Location",
                OciController.transactionBlobPath(transactionId, repositoryName, mountedBlob.digest),
            );
            res.set("Docker-Content-Digest", mountedBlob.digest);
            res.status(201).set("Content-Length", "0").end();
        }
        else {
            const digestText: string | null = OciController.queryText(req, "digest");
            let expectedDigest: OciDigest | null = null;
            let initialRange: OciUploadRange | null = null;
            if (digestText !== null) {
                expectedDigest = OciDigest.parse(digestText);
                initialRange = this.ociRepository.parseUploadContentRange(0, req.get("Content-Range"));
            }
            const upload: OciUploadEntity = await this.transaction(
                res,
                async (entityManager: EntityManager): Promise<OciUploadEntity> => {
                    await this.transactionService.authorizeParticipantWrite(
                        entityManager,
                        transactionId,
                        req.auth!,
                        namespacePath,
                    );
                    const created: OciUploadEntity = this.ociRepository.beginTransactionUpload(
                        entityManager,
                        transactionId,
                        repositoryName,
                    );
                    return created;
                },
            );
            await this.ociRepository.createUploadFile(upload.id);
            if (expectedDigest === null) {
                OciController.setTransactionUploadHeaders(res, transactionId, upload);
                res.status(202).set("Content-Length", "0").end();
            }
            else {
                await this.streamAndRecordUploadChunk(
                    req,
                    res,
                    transactionId,
                    upload.id,
                    repositoryName,
                    namespacePath,
                    {
                        startOffset: 0,
                        range: initialRange,
                    },
                );
                await this.completeTransactionUpload(
                    req,
                    res,
                    transactionId,
                    upload.id,
                    repositoryName,
                    expectedDigest,
                );
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // append one chunk (or an entire streamed layer) to an open transactional blob upload outside database transactions.
    private async appendTransactionUpload(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const id: string = OciController.transactionUploadId(req);
        const prepared: PreparedUploadAppend = await this.prepareUploadAppend(
            req,
            res,
            transactionId,
            id,
            repositoryName,
            namespacePath,
        );
        const upload: OciUploadEntity = await this.streamAndRecordUploadChunk(
            req,
            res,
            transactionId,
            id,
            repositoryName,
            namespacePath,
            prepared,
        );
        OciController.setTransactionUploadHeaders(res, transactionId, upload);
        res.status(202).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stream an optional final chunk to disk, verify the digest, and stage the blob in the transaction.
    private async finishTransactionUpload(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const id: string = OciController.transactionUploadId(req);
        const digestText: string | null = OciController.queryText(req, "digest");
        if (digestText === null) {
            throw new OciError(400, "DIGEST_INVALID", "Completing a blob upload requires its digest query parameter.");
        }
        const expectedDigest: OciDigest = OciDigest.parse(digestText);
        const prepared: PreparedUploadAppend = await this.prepareUploadAppend(
            req,
            res,
            transactionId,
            id,
            repositoryName,
            namespacePath,
        );
        await this.streamAndRecordUploadChunk(
            req,
            res,
            transactionId,
            id,
            repositoryName,
            namespacePath,
            prepared,
        );
        await this.completeTransactionUpload(
            req,
            res,
            transactionId,
            id,
            repositoryName,
            expectedDigest,
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // authorize the upload session in a short read transaction and validate its optional Content-Range header up front.
    private async prepareUploadAppend(
        req: Request,
        res: Response,
        transactionId: string,
        id: string,
        repositoryName: string,
        namespacePath: string,
    ): Promise<PreparedUploadAppend> {
        const result: PreparedUploadAppend = await this.transaction(
            res,
            async (entityManager: EntityManager): Promise<PreparedUploadAppend> => {
                await this.transactionService.authorizeParticipantWrite(
                    entityManager,
                    transactionId,
                    req.auth!,
                    namespacePath,
                );
                const current: OciUploadEntity = await this.ociRepository.transactionUpload(
                    entityManager,
                    id,
                    transactionId,
                    repositoryName,
                );
                const range: OciUploadRange | null = this.ociRepository.parseUploadContentRange(
                    current.size,
                    req.get("Content-Range"),
                );
                return {
                    startOffset: current.size,
                    range,
                };
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stream request bytes directly to the temporary .part file outside any DB transaction, then record the new offset.
    private async streamAndRecordUploadChunk(
        req: Request,
        res: Response,
        transactionId: string,
        id: string,
        repositoryName: string,
        namespacePath: string,
        prepared: PreparedUploadAppend,
    ): Promise<OciUploadEntity> {
        const bytesWritten: number = await this.ociRepository.appendUploadStream(
            id,
            prepared.startOffset,
            req,
            prepared.range,
            () => req.complete && !req.aborted,
        );
        let result: OciUploadEntity;
        try {
            result = await this.transaction(
                res,
                async (entityManager: EntityManager): Promise<OciUploadEntity> => {
                    await this.transactionService.authorizeParticipantWrite(
                        entityManager,
                        transactionId,
                        req.auth!,
                        namespacePath,
                    );
                    const updated: OciUploadEntity = await this.ociRepository.recordStreamedAppend(
                        entityManager,
                        id,
                        transactionId,
                        repositoryName,
                        prepared.startOffset,
                        bytesWritten,
                    );
                    return updated;
                },
            );
        }
        catch (error: unknown) {
            if (bytesWritten > 0) {
                await this.ociRepository.rollbackUploadFileOffset(id, prepared.startOffset);
            }
            throw error;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store the completed file in CAS outside a database transaction, then record its transaction staging pointer.
    private async completeTransactionUpload(
        req: Request,
        res: Response,
        transactionId: string,
        id: string,
        repositoryName: string,
        expectedDigest: OciDigest,
    ): Promise<void> {
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const pending: OciUploadEntity = await this.transaction(res, async (entityManager: EntityManager) => {
            await this.transactionService.authorizeParticipantWrite(
                entityManager,
                transactionId,
                req.auth!,
                namespacePath,
            );
            const loaded: OciUploadEntity = await this.ociRepository.transactionUpload(
                entityManager,
                id,
                transactionId,
                repositoryName,
            );
            return loaded;
        });
        const storedDigest: OciDigest = await this.ociRepository.storeUpload(pending, expectedDigest);
        const stagedBlob: TransactionOciBlobEntity = await this.transaction(
            res,
            async (entityManager: EntityManager): Promise<TransactionOciBlobEntity> => {
                await this.transactionService.authorizeParticipantWrite(
                    entityManager,
                    transactionId,
                    req.auth!,
                    namespacePath,
                );
                const current: OciUploadEntity = await this.ociRepository.transactionUpload(
                    entityManager,
                    id,
                    transactionId,
                    repositoryName,
                );
                const completed: TransactionOciBlobEntity = await this.ociRepository.completeTransactionUpload(
                    entityManager,
                    current,
                    storedDigest,
                );
                return completed;
            },
        );
        await this.ociRepository.removeUploadFile(id);
        res.set("Location", OciController.transactionBlobPath(transactionId, repositoryName, storedDigest.value));
        res.set("Docker-Content-Digest", storedDigest.value);
        res.status(201).set("Content-Length", "0").end();
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "OCI_BLOB_STAGED",
            resourceType: "oci_blob",
            resourceId: `${transactionId}:${repositoryName}@${stagedBlob.digest}`,
            statusCode: 201,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // report where a client may resume an upload within an open transaction.
    private async transactionUploadStatus(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const upload: OciUploadEntity = await this.transaction(res, async (entityManager: EntityManager) => {
            await this.transactionService.authorizeParticipantRead(
                entityManager,
                transactionId,
                req.auth!,
                namespacePath,
            );
            const loaded: OciUploadEntity = await this.ociRepository.transactionUpload(
                entityManager,
                OciController.transactionUploadId(req),
                transactionId,
                repositoryName,
            );
            return loaded;
        });
        OciController.setTransactionUploadHeaders(res, transactionId, upload);
        res.status(204).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // cancel only the resumable upload session inside an open transaction.
    private async cancelTransactionUpload(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const id: string = OciController.transactionUploadId(req);
        await this.transaction(res, async (entityManager: EntityManager) => {
            await this.transactionService.authorizeParticipantWrite(
                entityManager,
                transactionId,
                req.auth!,
                namespacePath,
            );
            const upload: OciUploadEntity = await this.ociRepository.transactionUpload(
                entityManager,
                id,
                transactionId,
                repositoryName,
            );
            upload.delete(entityManager);
        });
        await this.ociRepository.removeUploadFile(id);
        res.status(204).set("Content-Length", "0").end();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve HEAD/GET for blobs within an open transaction (seeing both staged and already-committed repository blobs,
    // without incrementing pull download counters).
    private async readTransactionBlob(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const digest: OciDigest = OciDigest.parse(OciController.transactionReference(req));
        const blob: {digest: string; size: number} | null = await this.transaction(
            res,
            async (entityManager: EntityManager) => {
                await this.transactionService.authorizeParticipantRead(
                    entityManager,
                    transactionId,
                    req.auth!,
                    namespacePath,
                );
                const found: {digest: string; size: number} | null = await this.ociRepository.stagedOrPublishedBlob(
                    entityManager,
                    transactionId,
                    repositoryName,
                    digest,
                );
                return found;
            },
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
        if (req.method === "HEAD" || contentLength === 0) {
            res.status(status).end();
        }
        else {
            await this.streamBlobBody(res, digest, range, status);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stage a manifest or multi-platform image index inside an open transaction after checking all descriptors.
    private async stageTransactionManifest(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const reference: string = OciController.transactionReference(req);
        const manifest: OciManifest = OciManifest.parse(OciController.body(req), req.get("Content-Type"));
        await this.ociRepository.storeManifest(manifest);
        const staged: TransactionOciManifestEntity = await this.transaction(
            res,
            async (entityManager: EntityManager): Promise<TransactionOciManifestEntity> => {
                await this.transactionService.authorizeParticipantWrite(
                    entityManager,
                    transactionId,
                    req.auth!,
                    namespacePath,
                );
                const saved: TransactionOciManifestEntity = await this.ociRepository.stageManifest(
                    entityManager,
                    transactionId,
                    repositoryName,
                    manifest,
                    reference,
                );
                return saved;
            },
        );
        res.set("Location", OciController.transactionManifestPath(transactionId, repositoryName, staged.digest));
        res.set("Docker-Content-Digest", staged.digest);
        if (manifest.subjectDescriptor !== null) {
            res.set("OCI-Subject", manifest.subjectDescriptor.digest.value);
        }
        res.status(201).set("Content-Length", "0").end();
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "OCI_MANIFEST_STAGED",
            resourceType: "oci_manifest",
            resourceId: `${transactionId}:${repositoryName}@${staged.digest}`,
            statusCode: 201,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve HEAD/GET for manifests within an open transaction (for Buildx multi-arch index & attestation verification).
    private async readTransactionManifest(req: Request, res: Response): Promise<void> {
        const transactionId: string = OciController.transactionId(req);
        const repositoryName: string = OciController.transactionRepositoryName(req);
        const namespacePath: string = OciModule.mount.resolve(repositoryName);
        const reference: string = OciController.transactionReference(req);
        const manifest: {digest: string; mediaType: string; size: number} | null = await this.transaction(
            res,
            async (entityManager: EntityManager) => {
                await this.transactionService.authorizeParticipantRead(
                    entityManager,
                    transactionId,
                    req.auth!,
                    namespacePath,
                );
                const found: {digest: string; mediaType: string; size: number} | null =
                    await this.ociRepository.stagedOrPublishedManifest(
                        entityManager,
                        transactionId,
                        repositoryName,
                        reference,
                    );
                return found;
            },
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
        }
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
        else if (contentLength === 0) {
            res.status(status).end();
            this.recordDownload(req, res, repositoryName, digest.value, blob.digest, "OCI_BLOB_DOWNLOADED");
        }
        else {
            const didFinish: boolean = await this.streamBlobBody(res, digest, range, status);
            if (didFinish) {
                this.recordDownload(req, res, repositoryName, digest.value, blob.digest, "OCI_BLOB_DOWNLOADED");
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // pipe a stored OCI blob (or byte range) straight from disk to the HTTP response without buffering it in memory.
    private async streamBlobBody(
        res: Response,
        digest: OciDigest,
        range: OciByteRange | null,
        status: number,
    ): Promise<boolean> {
        const stream: nodeFs.ReadStream = await this.ociRepository.openBlobStream(digest, range);
        res.status(status);
        let didComplete: boolean = false;
        try {
            await streamPromises.pipeline(stream, res);
            didComplete = true;
        }
        catch (error: unknown) {
            const code: unknown = typeof error === "object" && error !== null
                ? (error as {code?: unknown}).code
                : undefined;
            if (code !== "ERR_STREAM_PREMATURE_CLOSE") {
                throw error;
            }
        }
        return didComplete;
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
}
