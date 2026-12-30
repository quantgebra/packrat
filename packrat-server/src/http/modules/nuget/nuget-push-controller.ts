// this accepts NuGet package pushes into an open transaction (/transactions/:id/nuget/main/api/v2/package) and
// refuses direct bare pushes to /nuget/main/api/v2/package so every NuGet publish enters through an explicit
// transaction.

import * as express from "express";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import * as routeParams from "@/http/route-params";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import multer from "multer";
import {NextFunction, Request, RequestHandler, Response} from "express";
import type {AuditService} from "@/core/audit/audit-service";
import type {AuthController} from "@/http/auth/auth-controller";
import {NugetModule} from "@/modules/nuget/nuget-module";
import type {TransactionService} from "@/core/transactions/transaction-service";
import type {IncomingFile} from "@/core/transactions/transaction-publisher";
import {TransactionError} from "@/core/transactions/transaction";
import type {Actor} from "@/core/auth/actor";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";

// =====================================================================================================================
// this stages NuGet package pushes from authenticated package clients into an open transaction.
export class NugetPushController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // largest accepted package upload; bigger pushes are rejected before parsing.
    private static readonly MAXIMUM_PACKAGE_BYTES: number = 100 * 1024 * 1024;

    // -----------------------------------------------------------------------------------------------------------------
    // the message NuGet clients show for a refused push.
    private static refusal(code: string, nugetPackage: NugetPackage): string {
        let result: string = "The package was not staged";
        if (code === "version_exists") {
            result = `A package with id ${nugetPackage.manifest.id} and version ${nugetPackage.manifest.version} already exists`;
        }
        else if (code === "upload_forbidden") {
            result = "This key may not publish this package";
        }
        else if (code === "invalid_package" || code === "invalid_file_name") {
            result = "The package id or version is not allowed";
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // service used to record the action and its result.
    private readonly auditService: AuditService;
    // the shared upload lifecycle each push goes through.
    private readonly transactionService: TransactionService;
    // controller that requires an authenticated package actor for push requests.
    private readonly authController: AuthController;
    // parse one package part per push request and keep the archive in memory with a size bound.
    private readonly multipart: RequestHandler = multer({
        storage: multer.memoryStorage(),
        limits: {
            fileSize: NugetPushController.MAXIMUM_PACKAGE_BYTES,
            files: 1,
        },
    }).single("package");

    // -----------------------------------------------------------------------------------------------------------------
    // keep the supplied audit service, transaction service and auth controller together for this nuget push controller.
    constructor(
        entityManager: EntityManager,
        auditService: AuditService,
        transactionService: TransactionService,
        authController: AuthController,
    ) {
        this.entityManager = entityManager;
        this.auditService = auditService;
        this.transactionService = transactionService;
        this.authController = authController;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // refuse direct bare pushes on the canonical read-only /nuget/main mount.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.put(
            "/api/v2/package",
            this.authController.requirePackageActor.bind(this.authController),
            this.refuseDirectPush.bind(this),
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the transactional NuGet package-staging endpoint (/transactions/:id/nuget/main/api/v2/package).
    transactionRouter(): express.Router {
        const result: express.Router = express.Router();
        result.put(
            `/transactions/:id${NugetModule.mount.path}/api/v2/package`,
            this.authController.requirePackageActor.bind(this.authController),
            express.raw({
                type: "application/octet-stream",
                limit: NugetPushController.MAXIMUM_PACKAGE_BYTES,
            }),
            this.multipart,
            this.endpoint(this.stagePackage),
            this.pushError.bind(this),
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // forward asynchronous handler failures to Express instead of leaving the request unanswered.
    private endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
        return (req: Request, res: Response, next: NextFunction): void => {
            void handler.call(this, req, res).catch((error: unknown) => next(error));
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // reject direct bare pushes to /nuget/main/api/v2/package with a clear instruction to use a transaction URL.
    private refuseDirectPush(req: Request, res: Response): void {
        this.recordPublish(req, res, null, 405, "transaction_required");
        res.status(405).json({
            message: "Direct NuGet push is disabled; push to /transactions/<id>/nuget/main/v3/index.json.",
            error: "transaction_required",
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // take the archive bytes from either the multipart package part or a raw request body.
    private pushBytes(req: Request): Buffer | null {
        let result: Buffer | null = null;
        if (req.file) {
            result = req.file.buffer;
        }
        else if (Buffer.isBuffer(req.body)) {
            const rawBody: Buffer = req.body;
            const hasBytes: boolean = rawBody.length > 0;
            result = hasBytes ? rawBody : null;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record one package push with its outcome in the audit log.
    private recordPublish(
        req: Request,
        res: Response,
        resourceId: string | null,
        statusCode: number,
        failureReason?: string,
    ): void {
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "NUGET_PACKAGE_PUBLISHED",
            resourceType: "nuget_package_version",
            resourceId,
            statusCode,
            errorCode: failureReason || null,
            details: failureReason ? {failureReason} : {},
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stage one pushed archive into the caller-opened transaction without auto-committing it.
    private async stagePushed(
        req: Request,
        res: Response,
        transactionId: string,
        nugetPackage: NugetPackage,
        bytes: Buffer,
    ): Promise<void> {
        const resourceId: string = `${nugetPackage.manifest.id}:${nugetPackage.manifest.version}`;
        const actor: Actor = req.auth!;
        try {
            const file: IncomingFile = {
                path: nugetPackage.archivePath,
                buffer: bytes,
            };
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) =>
                    this.transactionService.stage(entityManager, transactionId, actor, NugetModule.mount, [file]),
            );
            this.recordPublish(req, res, resourceId, 201);
            res.status(201).json({
                message: "The package was staged in the transaction",
                id: nugetPackage.manifest.id,
                version: nugetPackage.manifest.version,
            });
        }
        catch (thrown: unknown) {
            const error: unknown = TransactionError.ofDatabase(thrown);
            if (error instanceof TransactionError) {
                this.recordPublish(req, res, resourceId, error.status, error.message);
                res.status(error.status).json({
                    message: NugetPushController.refusal(error.message, nugetPackage),
                    error: error.message,
                });
            }
            else {
                throw error;
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept one NuGet package archive from an authenticated package client and stage it into the transaction.
    private async stagePackage(req: Request, res: Response): Promise<void> {
        const canPushHere: boolean = req.auth?.canWriteWithin(NugetModule.mount.path) === true;
        const transactionId: string = routeParams.routeParam(req, "id");
        const bytes: Buffer | null = this.pushBytes(req);
        const pkg: NugetPackage | null = bytes ? NugetPackage.fromBuffer(bytes) : null;
        if (!canPushHere) {
            this.recordPublish(req, res, null, 403, "upload_forbidden");
            res.status(403).json({error: "upload_forbidden"});
        }
        else if (pkg === null || bytes === null) {
            this.recordPublish(req, res, null, 400, "invalid_package");
            res.status(400).json({
                message: "The uploaded file is not a valid NuGet package",
                error: "invalid_package",
            });
        }
        else {
            await this.stagePushed(req, res, transactionId, pkg, bytes);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // report push body-parsing failures as a clear JSON error instead of the default HTML error page.
    private pushError(error: unknown, _req: Request, res: Response, next: NextFunction): void {
        if (error instanceof multer.MulterError) {
            const status: number = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
            res.status(status).json({
                message: "The package upload was rejected",
                error: "upload_limit_exceeded",
            });
        }
        else {
            const bodyError: {type?: string} = error as {type?: string};
            if (bodyError.type === "entity.too.large") {
                res.status(413).json({
                    message: "The package upload was rejected",
                    error: "upload_limit_exceeded",
                });
            }
            else {
                next(error);
            }
        }
    }
}
