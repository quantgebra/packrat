// the HTTP adapter for the OCI module: browser pages and the standard /v2 router, which protects itself before the gate.

import type {EntityManager} from "@mikro-orm/sql";
import {OciModule} from "@/modules/oci/oci-module";
import type {OciCatalogTag, OciManifestMetadata, OciRepositoryDetails} from "@/modules/oci/persistence/oci-repository";
import type {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import type {PackRatModule} from "@/core/packrat-module";
import type {
    HttpModule,
    ModuleOverview,
    ModuleOverviewPackage,
    ModuleRoutes,
    ModuleServices,
} from "@/http/http-module";
import type {ModuleNavigation} from "@/http/pages/html-page";
import {OciController} from "@/http/modules/oci/oci-controller";
import {OciPageController} from "@/http/modules/oci/oci-page-controller";

// =====================================================================================================================
// build the OCI adapter for the module the registry built under the "oci" name.
export function createOciHttpModule(module: PackRatModule): OciHttpModule {
    if (!(module instanceof OciModule)) {
        throw new Error(`module_mismatch: ${module.name} is not the OCI module`);
    }
    const result: OciHttpModule = new OciHttpModule(module);
    return result;
}

// =====================================================================================================================
export class OciHttpModule implements HttpModule {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly ociModule: OciModule;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(ociModule: OciModule) {
        this.ociModule = ociModule;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the single OCI registry as the OCI group in the browser sidebar.
    browserNavigation(): ModuleNavigation {
        const result: ModuleNavigation = {
            moduleName: "oci",
            label: "OCI",
            icon: "oci",
            url: "/oci-ui/repositories",
            repositories: [
                {
                    name: OciModule.mount.repositoryName,
                    url: "/oci-ui",
                },
            ],
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize the OCI registry and each OCI repository's latest tag or manifest for the root overview page.
    async browserOverview(entityManager: EntityManager): Promise<ModuleOverview> {
        const catalog: OciRepositoryDetails[] = await this.ociModule.ociRepository.catalog(entityManager);
        const packages: ModuleOverviewPackage[] = await Promise.all(
            catalog.map(async (repository): Promise<ModuleOverviewPackage> => {
                const tagsByRecency: OciCatalogTag[] = repository.tags
                    .slice()
                    .sort((left, right) =>
                        right.updatedAt.getTime() - left.updatedAt.getTime() || left.name.localeCompare(right.name),
                    );
                const latestTag: OciCatalogTag | undefined = tagsByRecency[0];
                const latestManifest: OciManifestEntity | undefined =
                    repository.manifests[repository.manifests.length - 1];
                const chosenManifest: OciManifestEntity | undefined = latestTag?.manifest ?? latestManifest;
                let description: string | null = null;
                let commitOrDigest: string | null = chosenManifest?.digest ?? null;
                let provenanceSource: OciManifestMetadata["source"] | null = null;
                if (chosenManifest !== undefined) {
                    const metadata: OciManifestMetadata =
                        await this.ociModule.ociRepository.manifestMetadata(chosenManifest);
                    description = metadata.description;
                    commitOrDigest = metadata.source.githubCommit ?? chosenManifest.digest;
                    provenanceSource = metadata.source;
                }
                const publishedAt: Date = latestTag?.updatedAt ?? latestManifest?.createdAt ?? new Date(0);
                const encodedRepo: string = encodeURIComponent(repository.repositoryName);
                let versionText: string = "untagged";
                let versionUrl: string | null = null;
                if (latestTag !== undefined) {
                    versionText = latestTag.name;
                    versionUrl = `/oci-ui/repository/${encodedRepo}/version/${encodeURIComponent(latestTag.name)}`;
                }
                else if (latestManifest !== undefined) {
                    versionText = `${latestManifest.digest.slice(0, 16)}…`;
                    versionUrl = `/oci-ui/repository/${encodedRepo}/version/${encodeURIComponent(latestManifest.digest)}`;
                }
                const item: ModuleOverviewPackage = {
                    moduleName: OciModule.mount.moduleName,
                    mountLabel: `oci/${OciModule.mount.repositoryName}`,
                    name: repository.repositoryName,
                    version: versionText,
                    summary: description,
                    url: `/oci-ui/repository/${encodedRepo}`,
                    versionUrl,
                    publishedAt,
                    publishedBy: null,
                    commitSha: commitOrDigest,
                    source: provenanceSource,
                };
                return item;
            }),
        );
        const result: ModuleOverview = {
            repositories: [
                {
                    moduleName: OciModule.mount.moduleName,
                    label: "OCI Registry",
                    browseUrl: "/oci-ui",
                    endpointPath: "/v2/",
                    packageCount: catalog.length,
                },
            ],
            packages,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    createModuleRoutes(runtime: ModuleServices): ModuleRoutes {
        const controller: OciController = new OciController(
            this.ociModule.ociRepository,
            runtime.transactionService,
            runtime.authController,
            runtime.auditService,
            runtime.downloadStats,
        );
        const pageController: OciPageController = new OciPageController(
            this.ociModule.ociRepository,
            runtime.authController,
            runtime.authorizationPolicy,
            runtime.auditService,
            runtime.pageRenderer,
            runtime.downloadStats,
        );
        const result: ModuleRoutes = {
            mountPath: "/",
            preGate: controller.createRouter(),
            preStatic: pageController.createRouter(),
        };
        return result;
    }
}
