// REST endpoint (PUT /api/provenance) allowing CI pipelines and administrators to attach write-once build provenance
// (GitHub source repository, commit SHA, and CI build run URL/label) to any published package version or OCI manifest.

import * as express from "express";
import type {NextFunction, Request, Response, Router} from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as z from "zod";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {AuditService} from "@/core/audit/audit-service";
import type {Actor} from "@/core/auth/actor";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {AuthController} from "@/http/auth/auth-controller";
import * as provenanceServiceModule from "@/server/provenance-service";
import {ProvenanceError, ProvenanceService} from "@/server/provenance-service";
import type {ProvenanceUpdateReport} from "@/server/provenance-service";

// =====================================================================================================================
// JSON body accepted by PUT /api/provenance.
const ProvenanceUpdateBodySchema = z.object({
    format: z.enum(provenanceServiceModule.PROVENANCE_FORMATS),
    repository: z.string().optional(),
    packageName: z.string().min(1),
    version: z.string().min(1),
    githubRepo: z.unknown().optional(),
    githubCommit: z.unknown().optional(),
    buildUrl: z.unknown().optional(),
    buildLabel: z.unknown().optional(),
});

// =====================================================================================================================
// serves PUT /api/provenance for API keys with publish permissions and Origin-checked browser administrators.
export class ProvenanceController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly provenanceService: ProvenanceService;
    private readonly authController: AuthController;
    private readonly auditService: AuditService;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        provenanceService: ProvenanceService,
        authController: AuthController,
        auditService: AuditService,
    ) {
        this.provenanceService = provenanceService;
        this.authController = authController;
        this.auditService = auditService;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the Express router mounted before the generic fallthrough gate.
    public createRouter(): Router {
        const result: Router = express.Router();
        const machineOrBrowser: express.RequestHandler =
            this.authController.requirePackageActor.bind(this.authController);
        result.put("/api/provenance", machineOrBrowser, this.putProvenance.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // validates Origin for session cookies, parses the target coordinates, and persists provenance atomically.
    private async putProvenance(req: Request, res: Response, next: NextFunction): Promise<void> {
        res.set("Cache-Control", "private, no-store");
        const actor: Actor = req.auth!;
        const isSessionUser: boolean = actor.kind === "session_user";
        const doesOriginMatch: boolean = req.get("Origin") === requestOrigin.originOf(req);
        if (isSessionUser && !doesOriginMatch) {
            this.recordFailure(req, res, 403, "page_origin_required");
            res.status(403).json({error: "page_origin_required"});
        }
        else {
            const parsedBody: z.ZodSafeParseResult<z.infer<typeof ProvenanceUpdateBodySchema>> =
                ProvenanceUpdateBodySchema.safeParse(req.body);
            if (!parsedBody.success) {
                this.recordFailure(req, res, 400, "invalid_request");
                res.status(400).json({
                    error: "invalid_request",
                    problems: parsedBody.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
                });
            }
            else {
                try {
                    const report: ProvenanceUpdateReport = await requestEntityManagers
                        .entityManagerOf<EntityManager>(res)
                        .transactional((entityManager: EntityManager) =>
                            this.provenanceService.recordProvenance(entityManager, actor, parsedBody.data),
                        );
                    const targetRef: string = report.digest ?? report.version;
                    const resourceId: string = `${report.mountPath}:${report.packageName}@${targetRef}`;
                    this.auditService.record(
                        new ExpressRequestFacts(req, res),
                        {
                            action: "PROVENANCE_UPDATED",
                            resourceType: report.format,
                            resourceId,
                            statusCode: 200,
                            details: {
                                packageName: report.packageName,
                                version: report.version,
                                digest: report.digest,
                                source: report.source,
                            },
                        },
                    );
                    res.status(200).json(report);
                }
                catch (error: unknown) {
                    if (error instanceof ProvenanceError) {
                        this.recordFailure(req, res, error.status, error.code);
                        res.status(error.status).json({error: error.code});
                    }
                    else {
                        next(error);
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // records a PROVENANCE_REQUEST_FAILED audit event for rejected provenance mutations.
    private recordFailure(req: Request, res: Response, statusCode: number, errorCode: string): void {
        this.auditService.record(
            new ExpressRequestFacts(req, res),
            {
                action: "PROVENANCE_REQUEST_FAILED",
                resourceType: "provenance",
                statusCode,
                errorCode,
            },
        );
    }
}
