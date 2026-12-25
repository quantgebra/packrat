// this lets people browse NuGet packages with normal pages, links, and a search form.
// the repository owns the archives, and the catalog owns search and version ordering; the browser needs no
// duplicate model.

import * as express from "express";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {RepositoryIndexView} from "@/http/pages/repository-index-page";
import type {AuthController} from "@/http/auth/auth-controller";
import type {NugetCatalog, NugetPackageSummary, NugetRegistration, NugetSearch, NugetSearchPage} from "@/modules/nuget/nuget-catalog";
import * as pathSegments from "@/core/namespace/path-segments";
import type {NugetPackage} from "@/modules/nuget/nuget-package";
import {NugetModule} from "@/modules/nuget/nuget-module";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
// one sort link in the NuGet index toolbar.
type NugetSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one package row on the list: the package's latest version, its tags, and its total downloads.
type NugetPackageRowView = {
    id: string;
    url: string;
    description: string | null;
    tags: string[];
    hasTags: boolean;
    authors: string | null;
    downloadCount: string;
    updated: string;
    latest: string;
    installCommand: string;
};

// =====================================================================================================================
// what views/nuget/index.html is filled from.
type NugetIndexView = {
    serviceIndexUrl: string;
    sourceSetupCommand: string;
    query: string;
    hasQuery: boolean;
    packageCount: number;
    packageWord: string;
    sortOptions: NugetSortOptionView[];
    packages: NugetPackageRowView[];
};

// =====================================================================================================================
// one row on the Versions tab, newest first.
type NugetVersionRowView = {
    version: string;
    url: string;
    downloadCount: string;
    barWidth: number;
    published: string;
    isCurrent: boolean;
    isLatest: boolean;
};

// =====================================================================================================================
// one dependency on the Dependencies tab: the package id and the version range it accepts.
type NugetDependencyView = {
    id: string;
    range: string;
};

// =====================================================================================================================
// the dependencies declared for one target framework.
type NugetDependencyGroupView = {
    title: string;
    dependencies: NugetDependencyView[];
};

// =====================================================================================================================
// what views/nuget/package.html is filled from: the selected version, its archive, and the package's other versions.
type NugetPackageView = {
    id: string;
    version: string;
    isLatest: boolean;
    description: string | null;
    totalDownloads: string;
    versionDownloads: string;
    published: string;
    publishedBy: string | null;
    provenance: ProvenanceView;
    size: string | null;
    versions: NugetVersionRowView[];
    dependencyGroups: NugetDependencyGroupView[];
    dependencyCount: number;
    hasDependencies: boolean;
    fileName: string;
    fileUrl: string;
    fileDownloads: string;
    install: string;
    authors: string | null;
    tags: string | null;
    license: string | null;
    projectUrl: string | null;
    versionCount: number;
};

// =====================================================================================================================
// a package's registration and its download sums, which its page shows together.
type RegistrationAndDownloads = {
    registration: NugetRegistration | null;
    counts: PackageVersionDownloads[];
    publishedByVersionKey: Map<string, PublishedVersion>;
};

// =====================================================================================================================
// the NuGet browser pages: the package list, the repositories page, and one package's details.
export class NugetPageController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // format a byte size for display, such as "850 bytes", "412.0 KB", or "3.4 MB".
    private static formatSize(size: number): string {
        let result: string;
        if (size < 1024) {
            result = `${size} bytes`;
        }
        else if (size < 1024 * 1024) {
            result = `${(size / 1024).toFixed(1)} KB`;
        }
        else {
            result = `${(size / (1024 * 1024)).toFixed(1)} MB`;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // link only web addresses from package manifests; anything else stays plain text.
    private static safeUrl(value: string | undefined): string | null {
        let result: string | null = null;
        if (value) {
            try {
                const url: URL = new URL(value);
                const isWebUrl: boolean = url.protocol === "https:" || url.protocol === "http:";
                result = isWebUrl ? url.toString() : null;
            }
            catch {
                result = null;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build sort switcher options for the NuGet index toolbar.
    private static sortOptions(query: string, activeSort: string): NugetSortOptionView[] {
        const definitions: Array<{key: string; label: string}> = [
            {
                key: "updated",
                label: "Updated",
            },
            {
                key: "name",
                label: "Name",
            },
            {
                key: "downloads",
                label: "Downloads",
            },
        ];
        const result: NugetSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const queryString: string = params.toString();
            const option: NugetSortOptionView = {
                label: definition.label,
                url: queryString.length > 0 ? `/nuget-ui?${queryString}` : "/nuget-ui",
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the dependency groups the package declares, each titled by its target framework.
    private static dependencyGroups(manifest: NugetPackage["manifest"]): NugetDependencyGroupView[] {
        const result: NugetDependencyGroupView[] = manifest.dependencyGroups.map((group) => ({
            title: group.targetFramework ?? "Dependencies",
            dependencies: group.dependencies.map((dependency) => ({
                id: dependency.id,
                range: dependency.version ?? "",
            })),
        }));
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // service that searches and groups stored NuGet package versions.
    private readonly nugetCatalog: NugetCatalog;
    // controller used to authenticate browser requests.
    private readonly authController: AuthController;
    // renders the pages inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // shared counter supplying the download sums shown on the package page.
    private readonly downloadStats: DownloadStats;
    // the package list template.
    private readonly indexTemplate: PageTemplate<NugetIndexView>;
    // the package page template.
    private readonly packageTemplate: PageTemplate<NugetPackageView>;
    // the repositories page template.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        entityManager: EntityManager,
        nugetCatalog: NugetCatalog,
        authController: AuthController,
        pageRenderer: PageRenderer,
        downloadStats: DownloadStats,
    ) {
        this.entityManager = entityManager;
        this.nugetCatalog = nugetCatalog;
        this.authController = authController;
        this.pageRenderer = pageRenderer;
        this.downloadStats = downloadStats;
        this.indexTemplate = pageRenderer.template<NugetIndexView>("nuget/index.html");
        this.packageTemplate = pageRenderer.template<NugetPackageView>("nuget/package.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/nuget-ui", this.authController.requireBrowserUser.bind(this.authController), this.index.bind(this));
        result.get("/nuget-ui/repositories", this.authController.requireBrowserUser.bind(this.authController), this.repositoriesPage.bind(this));
        result.get("/nuget-ui/package/:name", this.authController.requireBrowserUser.bind(this.authController), this.package.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a page of the search with each package's downloads, read in the request's transaction; an unavailable counter
    // store leaves the download sums at zero instead of failing the search.
    private async searchPage(entityManager: EntityManager, search: NugetSearch): Promise<NugetSearchPage> {
        let counts: RepositoryVersionDownloads[] | undefined;
        try {
            counts = await this.downloadStats.countsForRepository(entityManager, NugetModule.mount);
        }
        catch {
            counts = undefined;
        }
        const result: NugetSearchPage = await this.nugetCatalog.search(entityManager, search, counts);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the stored packages in a scannable table, filtered and sorted via URL parameters.
    private async index(req: express.Request, res: express.Response): Promise<void> {
        try {
            const query: string = typeof req.query.q === "string" ? req.query.q.trim() : "";
            const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
            const activeSort: string = requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
            const search: NugetSearch = {
                query,
                skip: 0,
                take: 200,
            };
            const page: NugetSearchPage = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.searchPage(entityManager, search),
            );
            const sortedSummaries: NugetPackageSummary[] = page.packages.slice();
            if (activeSort === "name") {
                sortedSummaries.sort((left, right) => left.latest.manifest.id.localeCompare(right.latest.manifest.id));
            }
            else if (activeSort === "downloads") {
                sortedSummaries.sort((left, right) => right.totalDownloads - left.totalDownloads
                    || left.latest.manifest.id.localeCompare(right.latest.manifest.id));
            }
            else {
                sortedSummaries.sort((left, right) => right.latest.publishedAt.localeCompare(left.latest.publishedAt)
                    || left.latest.manifest.id.localeCompare(right.latest.manifest.id));
            }
            const serviceIndexUrl: string = `${requestOrigin.originOf(req)}${NugetModule.mount.path}/v3/index.json`;
            const packages: NugetPackageRowView[] = sortedSummaries.map((summary) => {
                const latest: NugetPackage = summary.latest;
                const tags: string[] = latest.manifest.tags?.split(/\s+/).filter((tag) => tag.length > 0) ?? [];
                const row: NugetPackageRowView = {
                    id: latest.manifest.id,
                    url: `/nuget-ui/package/${encodeURIComponent(latest.manifest.id)}`,
                    description: latest.manifest.description || null,
                    tags,
                    hasTags: tags.length > 0,
                    authors: latest.manifest.authors || null,
                    downloadCount: summary.totalDownloads.toLocaleString("en-US"),
                    updated: latest.publishedAt.slice(0, 10),
                    latest: latest.manifest.version,
                    installCommand: `dotnet add package ${latest.manifest.id} --version ${latest.manifest.version} --source ${serviceIndexUrl}`,
                };
                return row;
            });
            const sourceSetupCommand: string = `dotnet nuget add source "${serviceIndexUrl}" --name packrat --username token --password YOUR_PERSONAL_API_KEY --store-password-in-clear-text`;
            const content: string = this.indexTemplate.render({
                serviceIndexUrl,
                sourceSetupCommand,
                query,
                hasQuery: query.length > 0,
                packageCount: packages.length,
                packageWord: packages.length === 1 ? "package" : "packages",
                sortOptions: NugetPageController.sortOptions(query, activeSort),
                packages,
            });
            res.type("html").send(
                this.pageRenderer.page({
                    title: "NuGet packages",
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: NugetModule.mount.moduleName,
                        repositoryName: NugetModule.mount.repositoryName,
                    },
                    breadcrumbs: [
                        {label: "NuGet"},
                    ],
                }),
            );
        }
        catch {
            res.status(500).send("Unable to read packages.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the module's single repository; NuGet repositories are fixed by the module configuration.
    private repositoriesPage(req: express.Request, res: express.Response): void {
        const content: string = this.repositoriesTemplate.render({
            icon: "nuget",
            label: "NuGet",
            entries: [
                {
                    name: "nuget",
                    kind: "nuget",
                    url: "/nuget-ui",
                },
            ],
            createForm: null,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "NuGet repositories",
                content,
                actor: req.auth,
                current: {moduleName: "nuget"},
                breadcrumbs: [{label: "NuGet"}],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one package's download sums, leaving every count at zero when the counter store is unavailable.
    private async packageCounts(entityManager: EntityManager, name: string): Promise<PackageVersionDownloads[]> {
        let result: PackageVersionDownloads[];
        try {
            result = await this.downloadStats.countsForPackage(entityManager, NugetModule.mount, name);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the package's versions newest first, with their downloads as numbers and as a bar against the busiest version.
    private versionRows(name: string, versions: NugetPackage[], selected: NugetPackage, counts: PackageVersionDownloads[]): NugetVersionRowView[] {
        const countsByVersion: Map<string, number> = new Map(counts.map((entry) => [entry.version, entry.downloadCount]));
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        const result: NugetVersionRowView[] = versions.map((entry, index) => {
            const downloadCount: number = countsByVersion.get(entry.manifest.version) ?? 0;
            const row: NugetVersionRowView = {
                version: entry.manifest.version,
                url: `/nuget-ui/package/${encodeURIComponent(name)}?version=${encodeURIComponent(entry.manifest.version)}`,
                downloadCount: downloadCount.toLocaleString("en-US"),
                barWidth: maxDownloads > 0 ? Math.max(3, Math.round(downloadCount / maxDownloads * 100)) : 0,
                published: entry.publishedAt.slice(0, 10),
                isCurrent: entry === selected,
                isLatest: index === 0,
            };
            return row;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the package's registration and its download sums, read in the request's transaction.
    private async registrationWithCounts(entityManager: EntityManager, name: string): Promise<RegistrationAndDownloads> {
        const registration: NugetRegistration | null = await this.nugetCatalog.registration(entityManager, name);
        const packageId: string | undefined = registration?.versions[0]?.manifest.id;
        const publishedByVersionKey: Map<string, PublishedVersion> = new Map();
        if (registration !== null) {
            for (const pkg of registration.versions) {
                const published: PublishedVersion | null = await this.nugetCatalog.publishedVersion(
                    entityManager,
                    pkg.manifest.id,
                    pkg.manifest.version,
                );
                if (published !== null) {
                    publishedByVersionKey.set(pkg.versionKey, published);
                }
            }
        }
        const result: RegistrationAndDownloads = {
            registration,
            counts: packageId !== undefined ? await this.packageCounts(entityManager, packageId) : [],
            publishedByVersionKey,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show the package's versions newest first and the archive in the selected version.
    private async package(req: express.Request, res: express.Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        if (pathSegments.isSafeSegment(name)) {
            try {
                const found: RegistrationAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                    (entityManager: EntityManager) => this.registrationWithCounts(entityManager, name),
                );
                const registration: NugetRegistration | null = found.registration;
                const versions: NugetPackage[] = registration ? registration.versions.slice().reverse() : [];
                const version: string = typeof req.query.version === "string" ? req.query.version : versions[0]?.manifest.version;
                const selected: NugetPackage | undefined = versions.find((entry) => entry.manifest.version === version);
                if (registration && selected) {
                    const counts: PackageVersionDownloads[] = found.counts;
                    const selectedVersionCounts: PackageVersionDownloads | undefined = counts.find(
                        (entry) => entry.version === selected.manifest.version,
                    );
                    const countsByFile: Map<string, number> = new Map(
                        (selectedVersionCounts?.files ?? []).map((file) => [file.fileName, file.downloadCount]),
                    );
                    const totalDownloads: number = counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
                    const versionDownloads: number = selectedVersionCounts?.downloadCount ?? 0;
                    const manifest: NugetPackage["manifest"] = selected.manifest;
                    const dependencyGroups: NugetDependencyGroupView[] = NugetPageController.dependencyGroups(manifest);
                    const dependencyCount: number = dependencyGroups.reduce((sum, group) => sum + group.dependencies.length, 0);
                    const serviceIndexUrl: string = `${requestOrigin.originOf(req)}${NugetModule.mount.path}/v3/index.json`;
                    const encodedArchivePath: string = selected.archivePath
                        .split("/")
                        .map((segment) => encodeURIComponent(segment))
                        .join("/");
                    const selectedPublished: PublishedVersion | undefined = found.publishedByVersionKey.get(
                        selected.versionKey,
                    );
                    const provenance: ProvenanceView = provenanceViewModule.formatProvenance(
                        selectedPublished?.source,
                    );
                    const content: string = this.packageTemplate.render({
                        id: manifest.id,
                        version: manifest.version,
                        isLatest: selected === versions[0],
                        description: manifest.description || null,
                        totalDownloads: totalDownloads.toLocaleString("en-US"),
                        versionDownloads: versionDownloads.toLocaleString("en-US"),
                        published: selected.publishedAt.slice(0, 10),
                        publishedBy: selectedPublished?.publishedBy || null,
                        provenance,
                        size: NugetPageController.formatSize(selected.size),
                        versions: this.versionRows(manifest.id, versions, selected, counts),
                        dependencyGroups,
                        dependencyCount,
                        hasDependencies: dependencyCount > 0,
                        fileName: selected.fileName,
                        fileUrl: `${NugetModule.mount.path}/v3-flatcontainer/${encodedArchivePath}`,
                        fileDownloads: (countsByFile.get(selected.fileName) ?? 0).toLocaleString("en-US"),
                        install: `dotnet add package ${manifest.id} --version ${manifest.version} --source ${serviceIndexUrl}`,
                        authors: manifest.authors || null,
                        tags: manifest.tags || null,
                        license: manifest.license || null,
                        projectUrl: NugetPageController.safeUrl(manifest.projectUrl),
                        versionCount: versions.length,
                    });
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: selected.manifest.id,
                            content,
                            actor: req.auth,
                            current: {
                                moduleName: NugetModule.mount.moduleName,
                                repositoryName: NugetModule.mount.repositoryName,
                            },
                            breadcrumbs: [
                                {
                                    label: "NuGet",
                                    url: "/nuget-ui",
                                },
                                {label: selected.manifest.id},
                            ],
                        }),
                    );
                }
                else {
                    res.status(404).send("Package version not found.");
                }
            }
            catch {
                res.status(500).send("Unable to read this package.");
            }
        }
        else {
            res.status(400).send("Invalid package name.");
        }
    }
}
