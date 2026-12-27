// this is the contract every module's HTTP adapter fulfills. The HTTP server builds one adapter per enabled module,
// hands it the core services through a ModuleServices, and mounts the routers it returns at the phases they name.

import type * as express from "express";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {TransactionService} from "@/core/transactions/transaction-service";
import type {EntityManager} from "@mikro-orm/sql";
import type {AuthController} from "@/http/auth/auth-controller";
import type {AuthorizationPolicy} from "@/core/auth/authorization-policy";
import type {AuditService} from "@/core/audit/audit-service";
import type {DownloadStats} from "@/core/stats/download-stats";
import type {ModuleNavigation} from "@/http/pages/html-page";
import type {PageRenderer} from "@/http/pages/page-renderer";

// =====================================================================================================================
// the core services and settings handed to a module adapter when it builds its routers.
export type ModuleServices = {
    // server entity manager; HTTP transactions use the request's fork through RequestEntityManagers.
    readonly entityManager: EntityManager;
    // shared upload transaction lifecycle; module routes stage and commit through it.
    readonly transactionService: TransactionService;
    // controller that handles sign-in routes and HTTP access checks.
    readonly authController: AuthController;
    // policy that decides which actions an actor may perform.
    readonly authorizationPolicy: AuthorizationPolicy;
    // service that records audit events without blocking the main operation.
    readonly auditService: AuditService;
    // counts package-file downloads without blocking the transfer.
    readonly downloadStats: DownloadStats;
    // directory containing the Markdown guides served to browsers.
    readonly docsRoot: string;
    // renders the server-rendered pages from views/ inside the shared shell, with the live sidebar.
    readonly pageRenderer: PageRenderer;
};

// =====================================================================================================================
// the routers one module hands to the HTTP server, each mounted at the phase its field names.
export type ModuleRoutes = {
    // URL prefix where the main router mounts; "/" for most modules.
    mountPath: string;
    // router mounted before the server's access gate, when the module has one.
    preGate?: express.Router;
    // router mounted between the access gate and the static file middleware, when the module has one.
    preStatic?: express.Router;
    // router mounted after the static file middleware, when the module has one.
    main?: express.Router;
};

// =====================================================================================================================
// one repository row contributed by an enabled module to the root overview page.
export type ModuleOverviewRepository = {
    // module registry key, such as "maven" or "oci".
    moduleName: string;
    // human-readable repository label, such as "Maven · releases" or "npm".
    label: string;
    // browser URL opening the repository's package listing.
    browseUrl: string;
    // client protocol endpoint path relative to the server origin, such as "/maven/releases" or "/v2/".
    endpointPath: string;
    // number of distinct packages or repositories currently published in this mount.
    packageCount: number;
};

// =====================================================================================================================
// one published package summary contributed by a module to global search and the recent-publishes feed.
export type ModuleOverviewPackage = {
    // module registry key, such as "maven" or "npm".
    moduleName: string;
    // short mount label, such as "maven/releases" or "npm/main".
    mountLabel: string;
    // display coordinate or package name.
    name: string;
    // newest or featured version or tag text.
    version: string;
    // optional one-line summary for global search matching and display.
    summary: string | null;
    // browser URL opening the Level 2 package overview (all versions) page.
    url: string;
    // optional browser URL opening the Level 3 detail page for this specific version.
    versionUrl?: string | null;
    // publication timestamp of the shown version, used to sort recent activity.
    publishedAt: Date;
    // actor or upload key label that published the version, when recorded.
    publishedBy: string | null;
    // shortened or full source commit hash, when recorded.
    commitSha: string | null;
    // structured GitHub and CI build provenance, when recorded.
    source?: TransactionSource | null;
};

// =====================================================================================================================
// a module's repositories and published packages for the root overview and cross-ecosystem search page.
export type ModuleOverview = {
    repositories: ModuleOverviewRepository[];
    packages: ModuleOverviewPackage[];
};

// =====================================================================================================================
// the HTTP face of one pluggable module: its routers, sidebar entry, and overview summary.
export interface HttpModule {

    // -----------------------------------------------------------------------------------------------------------------
    // describe the module's browser sidebar entry; modules without browser pages omit it.
    browserNavigation?(): ModuleNavigation;

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the module's repositories and packages for the root overview page, in the caller's transaction.
    browserOverview?(entityManager: EntityManager): Promise<ModuleOverview>;

    // -----------------------------------------------------------------------------------------------------------------
    // build the module's routers against the core runtime.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes;
}
