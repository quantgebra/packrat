// this is the HTTP face of the npm module: the browser pages under /npm-ui, the registry protocol under its mount,
// /npm/main, and the same registry under each transaction's upload URL, where a publish is staged.

import type {EntityManager} from "@mikro-orm/sql";
import type {TransactionSource} from "@/core/transactions/transaction";
import {NpmModule} from "@/modules/npm/npm-module";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import {NpmVersion} from "@/modules/npm/npm-version";
import type {NpmRelease} from "@/modules/npm/npm-release";
import {NpmRegistryController} from "@/http/modules/npm/npm-registry-controller";
import type {PackRatModule} from "@/core/packrat-module";
import {NpmPageController} from "@/http/modules/npm/npm-page-controller";
import type {
    HttpModule,
    ModuleOverview,
    ModuleOverviewPackage,
    ModuleRoutes,
    ModuleServices,
} from "@/http/http-module";
import type {ModuleNavigation} from "@/http/pages/html-page";

// =====================================================================================================================
// build the npm adapter for the module the registry built under the "npm" name.
export function createNpmHttpModule(module: PackRatModule): NpmHttpModule {
    if (!(module instanceof NpmModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the npm module`);
    }
    const result: NpmHttpModule = new NpmHttpModule(module);
    return result;
}

// =====================================================================================================================
// the npm registry router, built over the module's single registry.
export class NpmHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the npm module whose registry these routes serve.
    private readonly npmModule: NpmModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(npmModule: NpmModule) {
        this.npmModule = npmModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the single npm registry as the npm group in the browser sidebar.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: NpmModule.mount.moduleName,
            label: "npm",
            icon: "npm",
            url: "/npm-ui/repositories",
            repositories: [
                {
                    name: NpmModule.mount.repositoryName,
                    url: "/npm-ui",
                },
            ],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the npm registry and each published package's latest release for the root overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const packageNames: string[] = await this.npmModule.npmRepository.packageNames(entityManager);
        const parsedNames: NpmPackageName[] = packageNames
            .map((packageName) => NpmPackageName.parse(packageName))
            .filter((name): name is NpmPackageName => name !== null);
        const releasesByPackage: Map<string, NpmRelease[]> = await this.npmModule.npmRepository.releasesByPackage(
            entityManager,
            parsedNames,
        );
        const packages: ModuleOverviewPackage[] = [];
        for (const releases of releasesByPackage.values()) {
            const latestVersion: NpmVersion | null = NpmVersion.latest(releases.map((release) => release.version));
            const latestRelease: NpmRelease | undefined = releases.find(
                (candidate) => candidate.version.text === latestVersion?.text,
            );
            if (latestRelease !== undefined) {
                const effectiveSource: TransactionSource = latestRelease.effectiveSource();
                packages.push({
                    moduleName: NpmModule.mount.moduleName,
                    mountLabel: `npm/${NpmModule.mount.repositoryName}`,
                    name: latestRelease.packageName.fullName,
                    version: latestRelease.version.text,
                    summary: latestRelease.manifest.description ?? null,
                    url: `/npm-ui/package/${latestRelease.packageName.fullName}`,
                    versionUrl: `/npm-ui/package/${latestRelease.packageName.fullName}/version/${encodeURIComponent(latestRelease.version.text)}`,
                    publishedAt: latestRelease.published.publishedAt,
                    publishedBy: latestRelease.published.publishedBy || null,
                    commitSha: effectiveSource.githubCommit ?? null,
                    source: effectiveSource,
                });
            }
        }
        const result: ModuleOverview = {
            repositories: [
                {
                    moduleName: NpmModule.mount.moduleName,
                    label: "npm",
                    browseUrl: "/npm-ui",
                    endpointPath: `${NpmModule.mount.path}/`,
                    packageCount: packages.length,
                },
            ],
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the browser pages mount before the static files; the registry router mounts under /npm/main; the transaction
    // router, which names its full paths, comes before the access gate, like every module's transaction uploads.
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const npmRegistryController: NpmRegistryController = new NpmRegistryController(
            runtime.entityManager,
            this.npmModule.npmRepository,
            runtime.transactionService,
            runtime.auditService,
            runtime.downloadStats,
        );
        const npmPageController: NpmPageController = new NpmPageController(
            runtime.entityManager,
            this.npmModule.npmRepository,
            runtime.authController,
            runtime.pageRenderer,
            runtime.downloadStats,
        );
        const result: ModuleRoutes = {
            mountPath: NpmModule.mount.path,
            preGate: npmRegistryController.transactionRouter(runtime.authController.requirePackageActor.bind(runtime.authController)),
            preStatic: npmPageController.createRouter(),
            main: npmRegistryController.createRouter(),
        };
        return result;
    }
}
