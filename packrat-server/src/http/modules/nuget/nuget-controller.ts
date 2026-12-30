// this composes the NuGet protocol controllers into one router. Discovery, content, and push controllers each own
// their part of the NuGet URL surface; this class keeps the shared constructor shape used by the app and tests.

import express from "express";
import type {AuditService} from "@/core/audit/audit-service";
import type {AuthController} from "@/http/auth/auth-controller";
import type {NugetCatalog} from "@/modules/nuget/nuget-catalog";
import {NugetContentController} from "@/http/modules/nuget/nuget-content-controller";
import {NugetDiscoveryController} from "@/http/modules/nuget/nuget-discovery-controller";
import type {NugetRepository} from "@/modules/nuget/persistence/nuget-repository";
import type {TransactionService} from "@/core/transactions/transaction-service";
import {NugetPushController} from "@/http/modules/nuget/nuget-push-controller";
import type {DownloadStats} from "@/core/stats/download-stats";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// this composes the NuGet protocol controllers into one router.
export class NugetController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // controller serving the discovery, search, autocomplete, and registration routes.
    private readonly nugetDiscoveryController: NugetDiscoveryController;
    // controller serving the flat-container version-list and download routes.
    private readonly nugetContentController: NugetContentController;
    // controller accepting package pushes from authenticated package clients.
    private readonly nugetPushController: NugetPushController;
    // authentication controller supplying the package-actor guard for transactional routes.
    private readonly authController: AuthController;

    // -----------------------------------------------------------------------------------------------------------------
    // build the discovery, content, and push controllers from the shared NuGet services.
    constructor(
        entityManager: EntityManager,
        auditService: AuditService,
        nugetRepository: NugetRepository,
        nugetCatalog: NugetCatalog,
        authController: AuthController,
        downloadStats: DownloadStats,
        transactionService: TransactionService,
    ) {
        this.authController = authController;
        this.nugetDiscoveryController = new NugetDiscoveryController(entityManager, nugetCatalog, nugetRepository, downloadStats);
        this.nugetContentController = new NugetContentController(entityManager, auditService, nugetRepository, nugetCatalog, downloadStats);
        this.nugetPushController = new NugetPushController(entityManager, auditService, transactionService, authController);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the canonical read-only discovery, content, and bare-push-refusal URL paths under /nuget/main.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.use("/", this.nugetPushController.createRouter());
        result.use("/v3", this.nugetDiscoveryController.createRouter());
        result.use("/v3-flatcontainer", this.nugetContentController.createRouter());
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the transactional NuGet v3 service index and v2 staging push route under /transactions/:id/nuget/main.
    transactionRouter(): express.Router {
        const result: express.Router = express.Router();
        const requireActor: express.RequestHandler =
            this.authController.requirePackageActor.bind(this.authController);
        result.use(this.nugetDiscoveryController.transactionRouter(requireActor));
        result.use(this.nugetPushController.transactionRouter());
        return result;
    }
}
