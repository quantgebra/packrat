// this is the HTTP face of the Maven module. Deployment routes mount before the server's access gate; page and
// repository-read routes mount after the static file middleware.

import * as express from "express";
import type {EntityManager} from "@mikro-orm/sql";
import {MavenModule} from "@/modules/maven/maven-module";
import {MavenCatalog} from "@/http/modules/maven/ui/maven-catalog";
import type {MavenPackageListing, MavenRepositoryPackages} from "@/http/modules/maven/ui/maven-catalog";
import {MavenPageController} from "@/http/modules/maven/ui/maven-page-controller";
import {MavenBrowserController} from "@/http/modules/maven/ui/maven-browser-controller";
import {MavenRepositoryDispatcher} from "@/http/modules/maven/api/maven-repository-dispatcher";
import {MavenDeploymentController} from "@/http/modules/maven/api/maven-deployment-controller";
import type {PackRatModule} from "@/core/packrat-module";
import type {
    HttpModule,
    ModuleOverview,
    ModuleOverviewPackage,
    ModuleOverviewRepository,
    ModuleRoutes,
    ModuleServices,
} from "@/http/http-module";
import type {ModuleNavigation} from "@/http/pages/html-page";

// =====================================================================================================================
// build the Maven adapter for the module the registry built under the "maven" name.
export function createMavenHttpModule(module: PackRatModule): MavenHttpModule {
    if (!(module instanceof MavenModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the Maven module`);
    }
    const result: MavenHttpModule = new MavenHttpModule(module);
    return result;
}

// =====================================================================================================================
// the Maven routers and sidebar entry, built over the module's repositories.
export class MavenHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the Maven module whose repositories these routes serve.
    private readonly mavenModule: MavenModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(mavenModule: MavenModule) {
        this.mavenModule = mavenModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the served repositories as the Maven group in the browser sidebar; a repository created at runtime
    // appears on the next render.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: "maven",
            label: "Maven",
            icon: "maven",
            url: "/maven-ui/repositories",
            repositories: this.mavenModule.mavenRepositoryRegistry.names().map((name) => ({
                name,
                url: `/maven-ui?repository=${encodeURIComponent(name)}`,
            })),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize each Maven repository and the newest release of each artifact for the root overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const mavenCatalog: MavenCatalog = new MavenCatalog(this.mavenModule);
        const repositoryNames: string[] = mavenCatalog.repositoryNames();
        const repositories: ModuleOverviewRepository[] = [];
        const packages: ModuleOverviewPackage[] = [];
        for (const repositoryName of repositoryNames) {
            const listing: MavenRepositoryPackages | null = await mavenCatalog.packages(entityManager, repositoryName);
            const latestByCoordinate: Map<string, MavenPackageListing> = new Map();
            const entries: MavenPackageListing[] = listing?.packages ?? [];
            for (const entry of entries) {
                const key: string = `${entry.coordinates.groupId}:${entry.coordinates.artifactId}`;
                if (!latestByCoordinate.has(key)) {
                    latestByCoordinate.set(key, entry);
                }
            }
            repositories.push({
                moduleName: "maven",
                label: `Maven · ${repositoryName}`,
                browseUrl: `/maven-ui?repository=${encodeURIComponent(repositoryName)}`,
                endpointPath: `/maven/${repositoryName}`,
                packageCount: latestByCoordinate.size,
            });
            for (const [coordinate, entry] of latestByCoordinate.entries()) {
                const parsedDate: Date = new Date(entry.createdAt);
                const publishedAt: Date = Number.isNaN(parsedDate.getTime()) ? new Date(0) : parsedDate;
                const packageUrl: string = `/maven-ui/package/${encodeURIComponent(repositoryName)}`
                    + `/${encodeURIComponent(entry.coordinates.groupId)}`
                    + `/${encodeURIComponent(entry.coordinates.artifactId)}`;
                const versionUrl: string = `${packageUrl}/${encodeURIComponent(entry.coordinates.version)}`;
                packages.push({
                    moduleName: "maven",
                    mountLabel: `maven/${repositoryName}`,
                    name: coordinate,
                    version: entry.coordinates.version,
                    summary: entry.description,
                    url: packageUrl,
                    versionUrl,
                    publishedAt,
                    publishedBy: entry.createdBy || null,
                    commitSha: entry.githubCommit,
                    source: {
                        ...(entry.githubCommit ? {githubCommit: entry.githubCommit} : {}),
                        ...(entry.githubRepo ? {githubRepo: entry.githubRepo} : {}),
                        ...(entry.buildUrl ? {buildUrl: entry.buildUrl} : {}),
                        ...(entry.buildLabel ? {buildLabel: entry.buildLabel} : {}),
                    },
                });
            }
        }
        const result: ModuleOverview = {
            repositories,
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // deployment mounts before the access gate; pages and reads after the static files.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const result: ModuleRoutes = {
            mountPath: "/",
            preGate: this.deploymentRouter(runtime),
            main: this.createRouter(runtime),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // native Maven deploys into a transaction URL, so this router mounts before the server's access gate.
    private deploymentRouter(runtime: ModuleServices): express.Router {
        const result: express.Router = express.Router();
        const mavenDeploymentController: MavenDeploymentController = new MavenDeploymentController(
            runtime.entityManager,
            runtime.transactionService,
            this.mavenModule,
            runtime.authController,
            runtime.auditService,
        );
        result.use(mavenDeploymentController.createRouter());
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the Maven page, browser, and per-repository read controllers.
    private createRouter(runtime: ModuleServices): express.Router {
        const result: express.Router = express.Router();
        const mavenCatalog: MavenCatalog = new MavenCatalog(this.mavenModule);
        const mavenPageController: MavenPageController = new MavenPageController(
            runtime.entityManager,
            mavenCatalog,
            runtime.authController,
            runtime.authorizationPolicy,
            runtime.pageRenderer,
            runtime.auditService,
            runtime.docsRoot,
            runtime.downloadStats,
            this.mavenModule,
        );
        const requirePackageActor: express.RequestHandler = runtime.authController.requirePackageActor.bind(runtime.authController);
        result.use(mavenPageController.createRouter());
        result.use(new MavenBrowserController(runtime.entityManager, mavenCatalog, runtime.authController).createRouter());
        // repository content requires a package actor; scope the check so unrelated paths pass through untouched
        result.use("/maven", requirePackageActor);
        result.use(new MavenRepositoryDispatcher(runtime.entityManager, this.mavenModule, runtime.auditService, runtime.downloadStats).createRouter());
        return result;
    }
}
