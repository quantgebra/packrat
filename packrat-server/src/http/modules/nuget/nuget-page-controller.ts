// this lets people browse NuGet packages with normal pages, links, and a search form: the package list, the
// repositories page, a package's paginated versions overview (Level 2), and one version's detail page (Level 3).

import * as express from "express";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {DependencyDossierView} from "@/http/pages/dependency-view";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as paginationViewModule from "@/http/pages/pagination-view";
import type {PaginatedSlice, PaginationView} from "@/http/pages/pagination-view";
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
// one package row on the list: links to Level 2 package overview and Level 3 latest version detail.
type NugetPackageRowView = {
    id: string;
    url: string;
    latestVersionUrl: string;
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
// one row on the Level 2 Versions table and in the Level 3 version selector, newest first.
type NugetVersionRowView = {
    version: string;
    url: string;
    provenance: ProvenanceView;
    downloadCount: string;
    barWidth: number;
    published: string;
    publishedBy: string;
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
// what views/nuget/package-versions.html (Level 2) is filled from: all versions of one NuGet package, paginated.
type NugetPackageOverviewView = {
    id: string;
    description: string | null;
    latestVersion: string;
    latestVersionUrl: string;
    totalDownloads: string;
    versionCount: number;
    versionWord: string;
    versions: NugetVersionRowView[];
    pagination: PaginationView | null;
    install: string;
    authors: string | null;
    tags: string | null;
    license: string | null;
    projectUrl: string | null;
    provenance: ProvenanceView;
};

// =====================================================================================================================
// what views/nuget/package.html (Level 3) is filled from: one selected version, its archive, and dependencies.
type NugetPackageView = {
    id: string;
    packageOverviewUrl: string;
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
    dependencyTabCount: number;
    hasDependencies: boolean;
    dependencyDossier: DependencyDossierView;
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
// a package's registration and its download sums, which its pages show together.
type RegistrationAndDownloads = {
    registration: NugetRegistration | null;
    counts: PackageVersionDownloads[];
    publishedByVersionKey: Map<string, PublishedVersion>;
};

// =====================================================================================================================
// the NuGet browser pages: the package list, the repositories page, package versions overview, and version detail.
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
    // browser URL for Level 2 package overview (all versions).
    private static packageOverviewUrl(packageId: string): string {
        const result: string = `/nuget-ui/package/${encodeURIComponent(packageId)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // browser URL for Level 3 single version detail.
    private static versionDetailUrl(packageId: string, version: string): string {
        const result: string = `/nuget-ui/package/${encodeURIComponent(packageId)}/version/${encodeURIComponent(version)}`;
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
    // the Level 2 package overview (all versions) template.
    private readonly packageOverviewTemplate: PageTemplate<NugetPackageOverviewView>;
    // the Level 3 single version page template.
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
        this.packageOverviewTemplate = pageRenderer.template<NugetPackageOverviewView>("nuget/package-versions.html");
        this.packageTemplate = pageRenderer.template<NugetPackageView>("nuget/package.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const browser: express.RequestHandler = this.authController.requireBrowserUser.bind(this.authController);
        result.get("/nuget-ui", browser, this.index.bind(this));
        result.get("/nuget-ui/repositories", browser, this.repositoriesPage.bind(this));
        result.get("/nuget-ui/package/:name/version/:version", browser, this.packageVersion.bind(this));
        result.get("/nuget-ui/package/:name", browser, this.package.bind(this));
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
                    url: NugetPageController.packageOverviewUrl(latest.manifest.id),
                    latestVersionUrl: NugetPageController.versionDetailUrl(latest.manifest.id, latest.manifest.version),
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
    // serve Level 2 (/nuget-ui/package/:name), or delegate to Level 3 when ?version= is explicitly provided.
    private async package(req: express.Request, res: express.Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        if (!pathSegments.isSafeSegment(name)) {
            res.status(400).send("Invalid package name.");
        }
        else if (typeof req.query.version === "string") {
            await this.renderVersionPage(req, res, name, req.query.version.trim());
        }
        else {
            await this.renderPackageOverview(req, res, name);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve Level 3 (/nuget-ui/package/:name/version/:version) for one specific NuGet release.
    private async packageVersion(req: express.Request, res: express.Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        const version: string = routeParams.routeParam(req, "version").trim();
        if (!pathSegments.isSafeSegment(name)) {
            res.status(400).send("Invalid package name.");
        }
        else {
            await this.renderVersionPage(req, res, name, version);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 2 (/nuget-ui/package/:name): paginated table of all versions of a NuGet package.
    private async renderPackageOverview(req: express.Request, res: express.Response, name: string): Promise<void> {
        try {
            const found: RegistrationAndDownloads =
                await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                    (entityManager: EntityManager) => this.registrationWithCounts(entityManager, name),
                );
            const registration: NugetRegistration | null = found.registration;
            const versions: NugetPackage[] = registration ? registration.versions.slice().reverse() : [];
            const latest: NugetPackage | undefined = versions[0];
            if (!registration || latest === undefined) {
                res.status(404).send("Package version not found.");
            }
            else {
                const manifest: NugetPackage["manifest"] = latest.manifest;
                const totalDownloads: number = found.counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
                const serviceIndexUrl: string = `${requestOrigin.originOf(req)}${NugetModule.mount.path}/v3/index.json`;
                const latestPublished: PublishedVersion | undefined = found.publishedByVersionKey.get(latest.versionKey);
                const provenance: ProvenanceView = provenanceViewModule.formatProvenance(latestPublished?.source);
                const overviewUrl: string = NugetPageController.packageOverviewUrl(manifest.id);
                const allRows: NugetVersionRowView[] = this.versionRows(
                    manifest.id,
                    versions,
                    null,
                    found.counts,
                    found.publishedByVersionKey,
                );
                const paginated: PaginatedSlice<NugetVersionRowView> = paginationViewModule.paginateItems(
                    allRows,
                    req.query.page,
                    paginationViewModule.DEFAULT_VERSIONS_PAGE_SIZE,
                    "version",
                    "versions",
                    (page: number): string => (page > 1 ? `${overviewUrl}?page=${page}` : overviewUrl),
                );
                const content: string = this.packageOverviewTemplate.render({
                    id: manifest.id,
                    description: manifest.description || null,
                    latestVersion: manifest.version,
                    latestVersionUrl: NugetPageController.versionDetailUrl(manifest.id, manifest.version),
                    totalDownloads: totalDownloads.toLocaleString("en-US"),
                    versionCount: versions.length,
                    versionWord: versions.length === 1 ? "version" : "versions",
                    versions: paginated.items,
                    pagination: paginated.pagination,
                    install: `dotnet add package ${manifest.id} --version ${manifest.version} --source ${serviceIndexUrl}`,
                    authors: manifest.authors || null,
                    tags: manifest.tags || null,
                    license: manifest.license || null,
                    projectUrl: NugetPageController.safeUrl(manifest.projectUrl),
                    provenance,
                });
                res.type("html").send(
                    this.pageRenderer.page({
                        title: manifest.id,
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
                            {label: manifest.id},
                        ],
                    }),
                );
            }
        }
        catch {
            res.status(500).send("Unable to read this package.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 3 (/nuget-ui/package/:name/version/:version): single NuGet version detail page.
    private async renderVersionPage(
        req: express.Request,
        res: express.Response,
        name: string,
        wantedVersion: string,
    ): Promise<void> {
        try {
            const found: RegistrationAndDownloads & {dependencyDossier: DependencyDossierView} =
                await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                    async (entityManager: EntityManager) => {
                        const loaded: RegistrationAndDownloads = await this.registrationWithCounts(entityManager, name);
                        const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                            entityManager,
                            {
                                mountPath: NugetModule.mount.path,
                                format: "nuget",
                                packageName: name,
                                version: wantedVersion,
                            },
                        );
                        return {
                            ...loaded,
                            dependencyDossier: dossier,
                        };
                    },
                );
            const registration: NugetRegistration | null = found.registration;
            const versions: NugetPackage[] = registration ? registration.versions.slice().reverse() : [];
            const selected: NugetPackage | undefined = versions.find(
                (entry) => entry.manifest.version === wantedVersion,
            );
            if (!registration || selected === undefined) {
                res.status(404).send("Package version not found.");
            }
            else {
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
                const dependencyTabCount: number = found.dependencyDossier.hasResolvedDependencies
                    ? found.dependencyDossier.resolvedDependencyCount
                    : dependencyCount;
                const serviceIndexUrl: string = `${requestOrigin.originOf(req)}${NugetModule.mount.path}/v3/index.json`;
                const encodedArchivePath: string = selected.archivePath
                    .split("/")
                    .map((segment) => encodeURIComponent(segment))
                    .join("/");
                const selectedPublished: PublishedVersion | undefined = found.publishedByVersionKey.get(
                    selected.versionKey,
                );
                const provenance: ProvenanceView = provenanceViewModule.formatProvenance(selectedPublished?.source);
                const overviewUrl: string = NugetPageController.packageOverviewUrl(manifest.id);
                const content: string = this.packageTemplate.render({
                    id: manifest.id,
                    packageOverviewUrl: overviewUrl,
                    version: manifest.version,
                    isLatest: selected === versions[0],
                    description: manifest.description || null,
                    totalDownloads: totalDownloads.toLocaleString("en-US"),
                    versionDownloads: versionDownloads.toLocaleString("en-US"),
                    published: selected.publishedAt.slice(0, 10),
                    publishedBy: selectedPublished?.publishedBy || null,
                    provenance,
                    size: NugetPageController.formatSize(selected.size),
                    versions: this.versionRows(manifest.id, versions, selected, counts, found.publishedByVersionKey),
                    dependencyGroups,
                    dependencyCount,
                    dependencyTabCount,
                    hasDependencies: dependencyCount > 0,
                    dependencyDossier: found.dependencyDossier,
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
                        title: `${manifest.id} ${manifest.version}`,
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
                            {
                                label: manifest.id,
                                url: overviewUrl,
                            },
                            {label: manifest.version},
                        ],
                    }),
                );
            }
        }
        catch {
            res.status(500).send("Unable to read this package.");
        }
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
    // the package's versions newest first, with their provenance and downloads as numbers and as a bar.
    private versionRows(
        name: string,
        versions: NugetPackage[],
        selected: NugetPackage | null,
        counts: PackageVersionDownloads[],
        publishedByVersionKey: Map<string, PublishedVersion>,
    ): NugetVersionRowView[] {
        const countsByVersion: Map<string, number> = new Map(counts.map((entry) => [entry.version, entry.downloadCount]));
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        const result: NugetVersionRowView[] = versions.map((entry, index) => {
            const downloadCount: number = countsByVersion.get(entry.manifest.version) ?? 0;
            const published: PublishedVersion | undefined = publishedByVersionKey.get(entry.versionKey);
            const row: NugetVersionRowView = {
                version: entry.manifest.version,
                url: NugetPageController.versionDetailUrl(name, entry.manifest.version),
                provenance: provenanceViewModule.formatProvenance(published?.source),
                downloadCount: downloadCount.toLocaleString("en-US"),
                barWidth: maxDownloads > 0 ? Math.max(3, Math.round(downloadCount / maxDownloads * 100)) : 0,
                published: entry.publishedAt.slice(0, 10),
                publishedBy: published?.publishedBy || entry.manifest.authors || "—",
                isCurrent: selected !== null && entry === selected,
                isLatest: index === 0,
            };
            return row;
        });
        return result;
    }
}
