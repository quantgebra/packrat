// this is the HTTP face of the generic-artifact module: package pages between the access gate and the static file
// middleware, and the artifact API with the main routers.

import type {EntityManager} from "@mikro-orm/sql";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import {ArtifactPageController} from "@/http/modules/artifacts/artifact-page-controller";
import {ArtifactController} from "@/http/modules/artifacts/artifact-controller";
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
// build the artifacts adapter for the module the registry built under the "artifacts" name.
export function createArtifactsHttpModule(module: PackRatModule): ArtifactsHttpModule {
    if (!(module instanceof ArtifactsModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the artifacts module`);
    }
    const result: ArtifactsHttpModule = new ArtifactsHttpModule(module);
    return result;
}

// =====================================================================================================================
// the generic-artifact routers and sidebar entry, built over the module's single repository.
export class ArtifactsHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the artifacts module whose repository and catalog these routes serve.
    private readonly artifactsModule: ArtifactsModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(artifactsModule: ArtifactsModule) {
        this.artifactsModule = artifactsModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the single generic-artifact repository as the Artifacts group in the browser sidebar.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: "artifacts",
            label: "Artifacts",
            icon: "artifacts",
            url: "/artifacts-ui/repositories",
            repositories: [
                {
                    name: ArtifactsModule.mount.repositoryName,
                    url: "/artifacts-ui",
                },
            ],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the generic artifacts repository and each package's newest published version for the overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const packageNames: string[] = await this.artifactsModule.artifactRepository.packageNames(entityManager);
        const versionsByPackage: Map<string, PublishedVersion[]> = await this.artifactsModule.artifactRepository.versionsByPackage(
            entityManager,
            packageNames,
        );
        const packages: ModuleOverviewPackage[] = [];
        for (const packageName of packageNames) {
            const versions: PublishedVersion[] = versionsByPackage.get(packageName) ?? [];
            const latest: PublishedVersion | undefined = versions[versions.length - 1];
            if (latest !== undefined) {
                packages.push({
                    moduleName: ArtifactsModule.mount.moduleName,
                    mountLabel: `artifacts/${ArtifactsModule.mount.repositoryName}`,
                    name: packageName,
                    version: latest.version,
                    summary: null,
                    url: `/artifacts-ui/package/${encodeURIComponent(packageName)}`,
                    versionUrl: `/artifacts-ui/package/${encodeURIComponent(packageName)}/version/${encodeURIComponent(latest.version)}`,
                    publishedAt: latest.publishedAt,
                    publishedBy: latest.publishedBy || null,
                    commitSha: latest.source.githubCommit ?? null,
                    source: latest.source,
                });
            }
        }
        const result: ModuleOverview = {
            repositories: [
                {
                    moduleName: ArtifactsModule.mount.moduleName,
                    label: "Generic Artifacts",
                    browseUrl: "/artifacts-ui",
                    endpointPath: ArtifactsModule.mount.path,
                    packageCount: packageNames.length,
                },
            ],
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // package pages mount before the static files, the API controller after them.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const artifactPageController: ArtifactPageController = new ArtifactPageController(
            runtime.entityManager,
            this.artifactsModule.artifactCatalog,
            this.artifactsModule.artifactRepository,
            runtime.authController,
            runtime.pageRenderer,
            runtime.downloadStats,
        );
        const artifactController: ArtifactController = new ArtifactController(
            runtime.entityManager,
            runtime.auditService,
            this.artifactsModule.artifactRepository,
            this.artifactsModule.artifactCatalog,
            runtime.downloadStats,
        );
        const result: ModuleRoutes = {
            mountPath: "/",
            preStatic: artifactPageController.createRouter(),
            main: artifactController.createRouter(),
        };
        return result;
    }
}
