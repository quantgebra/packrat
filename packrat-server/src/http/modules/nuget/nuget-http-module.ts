// this is the HTTP face of the NuGet module: the browser pages before the static files, and the composed protocol
// router under its mount, /nuget/main.

import type {EntityManager} from "@mikro-orm/sql";
import {NugetModule} from "@/modules/nuget/nuget-module";
import type {NugetSearchPage} from "@/modules/nuget/nuget-catalog";
import {NugetController} from "@/http/modules/nuget/nuget-controller";
import {NugetPageController} from "@/http/modules/nuget/nuget-page-controller";
import type {PackRatModule} from "@/core/packrat-module";
import type {
    HttpModule,
    ModuleOverview,
    ModuleOverviewPackage,
    ModuleRoutes,
    ModuleServices,
} from "@/http/http-module";
import type {ModuleNavigation} from "@/http/pages/html-page";

// =====================================================================================================================
// build the NuGet adapter for the module the registry built under the "nuget" name.
export function createNugetHttpModule(module: PackRatModule): NugetHttpModule {
    if (!(module instanceof NugetModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the NuGet module`);
    }
    const result: NugetHttpModule = new NugetHttpModule(module);
    return result;
}

// =====================================================================================================================
// the NuGet routers and sidebar entry, built over the module's single package repository.
export class NugetHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the NuGet module whose repository and catalog these routes serve.
    private readonly nugetModule: NugetModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(nugetModule: NugetModule) {
        this.nugetModule = nugetModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the single NuGet repository as the NuGet group in the browser sidebar.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: "nuget",
            label: "NuGet",
            icon: "nuget",
            url: "/nuget-ui/repositories",
            repositories: [
                {
                    name: NugetModule.mount.repositoryName,
                    url: "/nuget-ui",
                },
            ],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the NuGet v3 feed and each package's newest release for the root overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const page: NugetSearchPage = await this.nugetModule.nugetCatalog.search(
            entityManager,
            {
                query: "",
                skip: 0,
                take: 500,
            },
        );
        const packages: ModuleOverviewPackage[] = page.packages.map((summary) => {
            const parsedDate: Date = new Date(summary.latest.publishedAt);
            const publishedAt: Date = Number.isNaN(parsedDate.getTime()) ? new Date(0) : parsedDate;
            const item: ModuleOverviewPackage = {
                moduleName: NugetModule.mount.moduleName,
                mountLabel: `nuget/${NugetModule.mount.repositoryName}`,
                name: summary.latest.manifest.id,
                version: summary.latest.manifest.version,
                summary: summary.latest.manifest.description || null,
                url: `/nuget-ui/package/${encodeURIComponent(summary.latest.manifest.id)}`,
                versionUrl: `/nuget-ui/package/${encodeURIComponent(summary.latest.manifest.id)}/version/${encodeURIComponent(summary.latest.manifest.version)}`,
                publishedAt,
                publishedBy: summary.latest.manifest.authors || null,
                commitSha: null,
            };
            return item;
        });
        const result: ModuleOverview = {
            repositories: [
                {
                    moduleName: NugetModule.mount.moduleName,
                    label: "NuGet v3",
                    browseUrl: "/nuget-ui",
                    endpointPath: `${NugetModule.mount.path}/v3/index.json`,
                    packageCount: page.totalHits,
                },
            ],
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the browser pages mount before the static files; the protocol router mounts under /nuget/main.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const nugetPageController: NugetPageController = new NugetPageController(
            runtime.entityManager,
            this.nugetModule.nugetCatalog,
            runtime.authController,
            runtime.pageRenderer,
            runtime.downloadStats,
        );
        const nugetController: NugetController = new NugetController(
            runtime.entityManager,
            runtime.auditService,
            this.nugetModule.nugetRepository,
            this.nugetModule.nugetCatalog,
            runtime.authController,
            runtime.downloadStats,
            runtime.transactionService,
        );
        const result: ModuleRoutes = {
            mountPath: NugetModule.mount.path,
            preGate: nugetController.transactionRouter(),
            preStatic: nugetPageController.createRouter(),
            main: nugetController.createRouter(),
        };
        return result;
    }
}
