// this is the HTTP face of the Python module: one router, mounted before the shared access gate so PEP 503 simple-index
// and Twine upload routes return Basic-Auth challenges tailored to Python package clients.

import type {EntityManager} from "@mikro-orm/sql";
import {PypiModule} from "@/modules/pypi/pypi-module";
import {PypiCatalog} from "@/modules/pypi/pypi-catalog";
import type {PypiProject} from "@/modules/pypi/model/pypi-project";
import type {PypiRelease} from "@/modules/pypi/model/pypi-release";
import {PypiUploadService} from "@/modules/pypi/pypi-upload-service";
import {PypiController} from "@/http/modules/pypi/pypi-controller";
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
// build the Python adapter for the module the registry built under the "pypi" name.
export function createPypiHttpModule(module: PackRatModule): PypiHttpModule {
    if (!(module instanceof PypiModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the Python module`);
    }
    const result: PypiHttpModule = new PypiHttpModule(module);
    return result;
}

// =====================================================================================================================
// the Python router and sidebar entry, built over the module's single package repository.
export class PypiHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // pick the featured stable, non-withdrawn release for an overview summary row.
    private static featuredRelease(releases: readonly PypiRelease[]): PypiRelease | undefined {
        const stableRelease: PypiRelease | undefined = releases.find(
            (release) => !release.version.isPrerelease && release.withdrawal === null,
        );
        const openRelease: PypiRelease | undefined = releases.find((release) => release.withdrawal === null);
        const result: PypiRelease | undefined = stableRelease ?? openRelease ?? releases[0];
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the Python module whose repository these routes serve.
    private readonly pypiModule: PypiModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(pypiModule: PypiModule) {
        this.pypiModule = pypiModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the single Python repository as the PyPI group in the browser sidebar.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: "pypi",
            label: "PyPI",
            icon: "pypi",
            url: "/pypi-ui/repositories",
            repositories: [
                {
                    name: PypiModule.mount.repositoryName,
                    url: "/pypi-ui",
                },
            ],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the Python package index and each project's featured release for the root overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const pypiCatalog: PypiCatalog = new PypiCatalog(this.pypiModule.pypiRepository);
        const projects: PypiProject[] = await this.pypiModule.pypiRepository.projects(entityManager);
        const releasesByProject: Map<string, PypiRelease[]> = await pypiCatalog.releasesByProject(entityManager, projects);
        const packages: ModuleOverviewPackage[] = [];
        for (const project of projects) {
            const releases: PypiRelease[] = releasesByProject.get(project.normalizedName) ?? [];
            const featured: PypiRelease | undefined = PypiHttpModule.featuredRelease(releases);
            if (featured !== undefined) {
                const firstFile = featured.files[0];
                const parsedDate: Date = new Date(firstFile.uploadedAt);
                const publishedAt: Date = Number.isNaN(parsedDate.getTime()) ? new Date(0) : parsedDate;
                packages.push({
                    moduleName: PypiModule.mount.moduleName,
                    mountLabel: `pypi/${PypiModule.mount.repositoryName}`,
                    name: firstFile.metadata.project.name,
                    version: featured.version.value,
                    summary: firstFile.metadata.summary || null,
                    url: `/pypi-ui/project/${project.normalizedName}`,
                    versionUrl: `/pypi-ui/project/${project.normalizedName}/version/${encodeURIComponent(featured.version.value)}`,
                    publishedAt,
                    publishedBy: firstFile.uploadedBy || null,
                    commitSha: null,
                });
            }
        }
        const result: ModuleOverview = {
            repositories: [
                {
                    moduleName: PypiModule.mount.moduleName,
                    label: "PyPI",
                    browseUrl: "/pypi-ui",
                    endpointPath: `${PypiModule.mount.path}/simple/`,
                    packageCount: projects.length,
                },
            ],
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the whole Python router mounts before the access gate.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const pypiCatalog: PypiCatalog = new PypiCatalog(this.pypiModule.pypiRepository);
        const pypiUploadService: PypiUploadService = new PypiUploadService(this.pypiModule.pypiRepository, PypiModule.mount);
        const pypiController: PypiController = new PypiController(
            runtime.entityManager,
            this.pypiModule.pypiRepository,
            pypiCatalog,
            pypiUploadService,
            runtime.authController,
            runtime.auditService,
            runtime.transactionService,
            runtime.pageRenderer,
            runtime.downloadStats,
        );
        const result: ModuleRoutes = {
            mountPath: "/",
            preGate: pypiController.createRouter(),
        };
        return result;
    }
}
