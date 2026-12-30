// this exposes one lifecycle for every upload. Authentication runs before multipart file parsing.
// native package upload routes live with their formats and call the same service.
import express, { Request, Response, Router, RequestHandler } from "express";
import multer from "multer";
import * as z from "zod";
import type {TransactionService} from "@/core/transactions/transaction-service";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import {TransactionError, Transaction} from "@/core/transactions/transaction";
import type {AuthController} from "@/http/auth/auth-controller";
import type {AuditService} from "@/core/audit/audit-service";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
// a status response adds the upload address to the saved transaction report.
type TransactionStatusJsonType = ReturnType<Transaction["toJSON"]> & {uploadUrl: string};


// =====================================================================================================================
export class TransactionController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // return a safe shared error shape; format validation failures remain fixable while the transaction is open.
    static failure(req: Request, res: Response, thrown: unknown, auditService: AuditService): void {
        // a commit that lost a race to another one is refused when its database transaction commits.
        const error: unknown = TransactionError.ofDatabase(thrown);
        if (error instanceof TransactionError) {
            res.status(error.status).json({
                error: error.message,
                problems: error.problems,
            });
        }
        else if (error instanceof z.ZodError) {
            res.status(400).json({
                error: "invalid_request",
                problems: error.issues.map((issue) => issue.message),
            });
        }
        else if (error instanceof multer.MulterError) {
            res.status(413).json({ error: "upload_limit_exceeded" });
        }
        else {
            const message: string = error instanceof Error ? error.message : "";
            const expected: string[] = ["invalid_github_commit", "invalid_github_repo", "invalid_build_url", "invalid_build_label", "invalid_dependencies", "unmatched_dependency_bundle", "invalid_pom", "invalid_file_name", "invalid_checksum", "package_identity_mismatch", "distribution_type_mismatch", "checksum_mismatch", "invalid_project_name", "invalid_python_version", "invalid_distribution_filename", "invalid_upload_form", "unsupported_upload_action", "unsupported_distribution_type", "attestations_not_supported", "invalid_package_archive_or_metadata"];
            if (expected.includes(message)) {
                res.status(400).json({ error: message });
            }
            else if (["version_exists", "file_already_exists"].includes(message)) {
                res.status(409).json({ error: message });
            }
            else if (message === "project_publish_forbidden") {
                res.status(403).json({ error: message });
            }
            else {
                console.error("transaction operation failed", error);
                res.status(500).json({ error: "transaction_operation_failed" });
            }
        }
        auditService.record(new ExpressRequestFacts(req, res), {
            action: "TRANSACTION_REQUEST_FAILED",
            resourceType: "transaction",
            resourceId: routeParams.routeParam(req, "id") || null,
            statusCode: res.statusCode,
            errorCode: error instanceof TransactionError ? error.message : "transaction_request_failed",
        });
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // upload lifecycle service behind every transaction route.
    private readonly transactionService: TransactionService;
    // authentication and permission checks for transaction routes.
    private readonly authController: AuthController;
    // audit log writer shared by all transaction endpoints.
    private readonly auditService: AuditService;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        entityManager: EntityManager,
        transactionService: TransactionService,
        authController: AuthController,
        auditService: AuditService,
    ) {
        this.entityManager = entityManager;
        this.transactionService = transactionService;
        this.authController = authController;
        this.auditService = auditService;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // express 4 needs promise errors forwarded explicitly.
    private endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
        return (req, res): void => {
            void handler.call(this, req, res)
                .catch((error: unknown) => TransactionController.failure(req, res, error, this.auditService));
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the upload URL is the transaction's root; a native client appends the path of the repository it uploads into.
    private report(req: Request, transaction: Transaction): TransactionStatusJsonType {
        const base: string = requestOrigin.originOf(req);
        return { ...transaction.toJSON(), uploadUrl: `${base}/transactions/${transaction.id}` };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction opens with no files and optional initial provenance metadata.
    private async begin(req: Request, res: Response): Promise<void> {
        const transaction: Transaction = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            async (entityManager: EntityManager) => this.transactionService.begin(entityManager, req.auth!, req.body),
        );
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "TRANSACTION_STARTED",
            resourceType: "transaction",
            resourceId: transaction.id,
            statusCode: 201,
        });
        res.status(201).json(this.report(req, transaction));
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async inspect(req: Request, res: Response): Promise<void> {
        res.json(this.report(req, await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.inspect(entityManager, routeParams.routeParam(req, "id"), req.auth!),
        )));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep optional source updates on the same owned transaction record.
    private async updateMetadata(req: Request, res: Response): Promise<void> {
        res.json(this.report(req, await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.updateSource(entityManager, routeParams.routeParam(req, "id"), req.auth!, req.body),
        )));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // generic files for one package version arrive in the multipart artifacts field, with its buildinfo.json.
    private async upload(req: Request, res: Response): Promise<void> {
        const files: Express.Multer.File[] = Array.isArray(req.files) ? req.files : [];
        const version: string = `${routeParams.routeParam(req, "package")}/${routeParams.routeParam(req, "version")}`;
        const transaction: Transaction = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.stage(entityManager, routeParams.routeParam(req, "id"), req.auth!, ArtifactsModule.mount, files.map((file) => ({
                path: `${version}/${file.originalname}`,
                buffer: file.buffer,
            }))),
        );
        res.json({
            id: transaction.id,
            status: transaction.status,
            uploaded: files.map((file) => file.originalname),
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the shared audit event covers every format without duplicating lifecycle controllers.
    private async commit(req: Request, res: Response): Promise<void> {
        const transaction: Transaction = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.commit(entityManager, routeParams.routeParam(req, "id"), req.auth!),
        );
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "TRANSACTION_COMMITTED",
            resourceType: "transaction",
            resourceId: transaction.id,
            statusCode: 200,
        });
        res.json(this.report(req, transaction));
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async cancel(req: Request, res: Response): Promise<void> {
        const transaction: Transaction = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.cancel(entityManager, routeParams.routeParam(req, "id"), req.auth!),
        );
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "TRANSACTION_CANCELLED",
            resourceType: "transaction",
            resourceId: transaction.id,
            statusCode: 200,
        });
        res.json(this.report(req, transaction));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // authentication is mandatory even when the optional global authentication switch is off.
    createRouter(): Router {
        const result: Router = express.Router();
        result.use(["/transactions", "/api/maven/transactions"], this.authController.requirePackageActor.bind(this.authController));
        result.post(["/transactions", "/api/maven/transactions"], this.endpoint(this.begin));
        result.patch(["/transactions/:id/metadata", "/api/maven/transactions/:id/traceability"], this.endpoint(this.updateMetadata));
        result.get(["/transactions/:id", "/api/maven/transactions/:id"], this.endpoint(this.inspect));
        result.post(["/transactions/:id/commit", "/api/maven/transactions/:id/commit"], this.endpoint(this.commit));
        result.post(["/transactions/:id/cancel", "/api/maven/transactions/:id/cancel"], this.endpoint(this.cancel));
        const upload: multer.Multer = multer({
            storage: multer.memoryStorage(),
            limits: {
                files: 20,
                fileSize: 128 * 1024 * 1024,
            },
        });
        result.post(`/transactions/:id${ArtifactsModule.mount.path}/:package/:version`, upload.array("artifacts"), this.endpoint(this.upload));
        result.use((error: unknown, req: Request, res: Response, _next: express.NextFunction): void => {
            TransactionController.failure(req, res, error, this.auditService);
        });
        return result;
    }
}
