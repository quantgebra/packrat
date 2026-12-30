// this lets people browse npm packages with normal pages, links and a search form: the package list, the
// repositories page, a package's paginated versions overview (Level 2), and one version's detail page (Level 3).
// Everything shown is read from the catalog and the manifest kept for each tarball; nothing is stored for the pages.

import * as express from "express";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {DependencyDossierView} from "@/http/pages/dependency-view";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as paginationViewModule from "@/http/pages/pagination-view";
import type {PaginatedSlice, PaginationView} from "@/http/pages/pagination-view";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {RepositoryIndexView} from "@/http/pages/repository-index-page";
import type {AuthController} from "@/http/auth/auth-controller";
import {NpmModule} from "@/modules/npm/npm-module";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import {NpmPackageDetails} from "@/modules/npm/npm-package-details";
import type {NpmDependencyGroup} from "@/modules/npm/npm-package-details";
import {NpmVersion} from "@/modules/npm/npm-version";
import type {NpmRelease} from "@/modules/npm/npm-release";
import type {NpmRepository} from "@/modules/npm/persistence/npm-repository";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
// one sort link in the npm index toolbar.
type NpmSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one package row on the list: links to Level 2 package overview and Level 3 latest version detail.
type NpmPackageRowView = {
    name: string;
    url: string;
    latestVersionUrl: string;
    description: string | null;
    keywords: string[];
    hasKeywords: boolean;
    downloadCount: string;
    updated: string;
    publishedBy: string;
    latest: string;
    installCommand: string;
};

// =====================================================================================================================
// what views/npm/index.html is filled from.
type NpmIndexView = {
    registryUrl: string;
    npmrcSnippet: string;
    query: string;
    hasQuery: boolean;
    packageCount: number;
    packageWord: string;
    sortOptions: NpmSortOptionView[];
    packages: NpmPackageRowView[];
};

// =====================================================================================================================
// one row on the Level 2 Versions table and in the Level 3 version selector, newest first.
type NpmVersionRowView = {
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
// what views/npm/package-versions.html (Level 2) is filled from: all versions of one package, paginated.
type NpmPackageOverviewView = {
    name: string;
    description: string | null;
    latestVersion: string;
    latestVersionUrl: string;
    totalDownloads: string;
    versionCount: number;
    versionWord: string;
    versions: NpmVersionRowView[];
    pagination: PaginationView | null;
    npmrc: string;
    install: string;
    author: string | null;
    license: string | null;
    homepage: string | null;
    repositoryUrl: string | null;
    keywords: string | null;
    shortCommit: string | null;
    provenance: ProvenanceView;
};

// =====================================================================================================================
// what views/npm/package.html (Level 3) is filled from: one selected version, its tarball, and dependencies.
type NpmPackageView = {
    name: string;
    packageOverviewUrl: string;
    version: string;
    isLatest: boolean;
    description: string | null;
    totalDownloads: string;
    versionDownloads: string;
    published: string;
    publishedBy: string;
    size: string;
    versions: NpmVersionRowView[];
    dependencyGroups: NpmDependencyGroup[];
    dependencyCount: number;
    dependencyTabCount: number;
    hasDependencies: boolean;
    dependencyDossier: DependencyDossierView;
    fileName: string;
    fileUrl: string;
    fileDownloads: string;
    integrity: string;
    shortIntegrity: string;
    npmrc: string;
    install: string;
    author: string | null;
    license: string | null;
    homepage: string | null;
    repositoryUrl: string | null;
    keywords: string | null;
    githubCommit: string | null;
    shortCommit: string | null;
    githubRepo: string | null;
    provenance: ProvenanceView;
    versionCount: number;
};

// =====================================================================================================================
// what the package list shows: the latest version of every package, and the registry's download sums.
type LatestReleasesAndDownloads = {
    latest: NpmRelease[];
    counts: RepositoryVersionDownloads[];
};

// =====================================================================================================================
// what a package's pages show: its versions and their download sums.
type ReleasesAndDownloads = {
    releases: NpmRelease[];
    counts: PackageVersionDownloads[];
};

// =====================================================================================================================
// one sortable npm package entry before rendering to Mustache.
type NpmSortableRelease = {
    release: NpmRelease;
    totalDownloads: number;
};

// =====================================================================================================================
// the npm browser pages: the package list, the repositories page, package versions overview, and version detail.
export class NpmPageController {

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
    // the browser address of a package's Level 2 overview page (all versions).
    private static packageOverviewUrl(packageName: NpmPackageName): string {
        const result: string = `/npm-ui/package/${packageName.fullName}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the browser address of a package version's Level 3 detail page.
    private static versionDetailUrl(packageName: NpmPackageName, version: string): string {
        const result: string = `/npm-ui/package/${packageName.fullName}/version/${encodeURIComponent(version)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse a scoped or unscoped package name from Express route parameters.
    private static parsedRouteName(req: express.Request): NpmPackageName | null {
        const scope: string = routeParams.routeParam(req, "scope");
        const nameParam: string = routeParams.routeParam(req, "name");
        const written: string = scope !== "" ? `${scope}/${nameParam}` : nameParam;
        const result: NpmPackageName | null = NpmPackageName.parse(written);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a package's latest version matches the search words, by name, description or keyword.
    private static isMatch(release: NpmRelease, query: string): boolean {
        const words: string[] = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
        const keywords: string[] = NpmPackageDetails.from(release.manifest).keywords;
        const text: string = [release.packageName.fullName, release.manifest.description ?? "", ...keywords].join(" ").toLowerCase();
        const result: boolean = words.every((word) => text.includes(word));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build sort switcher options for the npm index toolbar.
    private static sortOptions(query: string, activeSort: string): NpmSortOptionView[] {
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
        const result: NpmSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const queryString: string = params.toString();
            const option: NpmSortOptionView = {
                label: definition.label,
                url: queryString.length > 0 ? `/npm-ui?${queryString}` : "/npm-ui",
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the package's versions newest first, with their provenance and downloads as numbers and as a bar.
    private static versionRows(
        newestFirst: NpmRelease[],
        selected: NpmRelease | null,
        latest: NpmRelease,
        counts: PackageVersionDownloads[],
    ): NpmVersionRowView[] {
        const countsByVersion: Map<string, number> = new Map(counts.map((entry) => [entry.version, entry.downloadCount]));
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        const result: NpmVersionRowView[] = newestFirst.map((release) => {
            const downloadCount: number = countsByVersion.get(release.version.text) ?? 0;
            const row: NpmVersionRowView = {
                version: release.version.text,
                url: NpmPageController.versionDetailUrl(release.packageName, release.version.text),
                provenance: provenanceViewModule.formatProvenance(release.effectiveSource()),
                downloadCount: downloadCount.toLocaleString("en-US"),
                barWidth: maxDownloads > 0 ? Math.max(3, Math.round(downloadCount / maxDownloads * 100)) : 0,
                published: release.published.publishedAt.toISOString().slice(0, 10),
                publishedBy: release.published.publishedBy,
                isCurrent: selected !== null && release === selected,
                isLatest: release === latest,
            };
            return row;
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // the published packages.
    private readonly npmRepository: NpmRepository;
    // controller used to authenticate browser requests.
    private readonly authController: AuthController;
    // renders the pages inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // shared counter supplying the download sums.
    private readonly downloadStats: DownloadStats;
    // the package list template.
    private readonly indexTemplate: PageTemplate<NpmIndexView>;
    // the Level 2 package overview (all versions) template.
    private readonly packageOverviewTemplate: PageTemplate<NpmPackageOverviewView>;
    // the Level 3 single version page template.
    private readonly packageTemplate: PageTemplate<NpmPackageView>;
    // the repositories page template.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        entityManager: EntityManager,
        npmRepository: NpmRepository,
        authController: AuthController,
        pageRenderer: PageRenderer,
        downloadStats: DownloadStats,
    ) {
        this.entityManager = entityManager;
        this.npmRepository = npmRepository;
        this.authController = authController;
        this.pageRenderer = pageRenderer;
        this.downloadStats = downloadStats;
        this.indexTemplate = pageRenderer.template<NpmIndexView>("npm/index.html");
        this.packageOverviewTemplate = pageRenderer.template<NpmPackageOverviewView>("npm/package-versions.html");
        this.packageTemplate = pageRenderer.template<NpmPackageView>("npm/package.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the browser pages, each for a signed-in browser user.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const browser: express.RequestHandler = this.authController.requireBrowserUser.bind(this.authController);
        result.get("/npm-ui", browser, this.endpoint(this.index));
        result.get("/npm-ui/repositories", browser, this.repositoriesPage.bind(this));
        result.get(
            ["/npm-ui/package/:name/version/:version", "/npm-ui/package/:scope/:name/version/:version"],
            browser,
            this.endpoint(this.packageVersion),
        );
        result.get(["/npm-ui/package/:name", "/npm-ui/package/:scope/:name"], browser, this.endpoint(this.package));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // forward asynchronous handler failures to Express instead of leaving the request unanswered.
    private endpoint(handler: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler {
        const result: express.RequestHandler = (req: express.Request, res: express.Response, next: express.NextFunction): void => {
            void handler.call(this, req, res).catch((error: unknown) => next(error));
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the published packages in a scannable table, filtered and sorted via URL parameters.
    private async index(req: express.Request, res: express.Response): Promise<void> {
        const query: string = typeof req.query.q === "string" ? req.query.q.trim() : "";
        const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
        const activeSort: string = requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
        const read: LatestReleasesAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.indexPage(entityManager),
        );
        const downloadsByPackage: Map<string, number> = new Map();
        for (const entry of read.counts) {
            downloadsByPackage.set(entry.packageName, (downloadsByPackage.get(entry.packageName) ?? 0) + entry.downloadCount);
        }
        const matchingReleases: NpmRelease[] = read.latest.filter((release) => NpmPageController.isMatch(release, query));
        const sortable: NpmSortableRelease[] = matchingReleases.map((release) => ({
            release,
            totalDownloads: downloadsByPackage.get(release.packageName.fullName) ?? 0,
        }));
        if (activeSort === "name") {
            sortable.sort((left, right) => left.release.packageName.fullName.localeCompare(right.release.packageName.fullName));
        }
        else if (activeSort === "downloads") {
            sortable.sort((left, right) => right.totalDownloads - left.totalDownloads
                || left.release.packageName.fullName.localeCompare(right.release.packageName.fullName));
        }
        else {
            sortable.sort((left, right) => right.release.published.publishedAt.getTime() - left.release.published.publishedAt.getTime()
                || left.release.packageName.fullName.localeCompare(right.release.packageName.fullName));
        }
        const packages: NpmPackageRowView[] = sortable.map((entry) => {
            const release: NpmRelease = entry.release;
            const keywords: string[] = NpmPackageDetails.from(release.manifest).keywords;
            const row: NpmPackageRowView = {
                name: release.packageName.fullName,
                url: NpmPageController.packageOverviewUrl(release.packageName),
                latestVersionUrl: NpmPageController.versionDetailUrl(release.packageName, release.version.text),
                description: release.manifest.description ?? null,
                keywords,
                hasKeywords: keywords.length > 0,
                downloadCount: entry.totalDownloads.toLocaleString("en-US"),
                updated: release.published.publishedAt.toISOString().slice(0, 10),
                publishedBy: release.published.publishedBy,
                latest: release.version.text,
                installCommand: `npm install ${release.packageName.fullName}@${release.version.text}`,
            };
            return row;
        });
        const registryUrl: string = `${requestOrigin.originOf(req)}${NpmModule.mount.path}/`;
        const npmrcSnippet: string = `registry=${registryUrl}\n${registryUrl.replace(/^https?:/, "")}:_authToken=YOUR_API_KEY`;
        const content: string = this.indexTemplate.render({
            registryUrl,
            npmrcSnippet,
            query,
            hasQuery: query.length > 0,
            packageCount: packages.length,
            packageWord: packages.length === 1 ? "package" : "packages",
            sortOptions: NpmPageController.sortOptions(query, activeSort),
            packages,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "npm packages",
                content,
                actor: req.auth,
                current: {
                    moduleName: NpmModule.mount.moduleName,
                    repositoryName: NpmModule.mount.repositoryName,
                },
                breadcrumbs: [
                    {label: "npm"},
                ],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the latest version of every published package and the registry's download sums, read in the request's
    // transaction.
    private async indexPage(entityManager: EntityManager): Promise<LatestReleasesAndDownloads> {
        const result: LatestReleasesAndDownloads = {
            latest: await this.latestReleases(entityManager),
            counts: await this.repositoryCounts(entityManager),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the latest version of every published package, by name.
    private async latestReleases(entityManager: EntityManager): Promise<NpmRelease[]> {
        const result: NpmRelease[] = [];
        const packageNames: string[] = await this.npmRepository.packageNames(entityManager);
        const parsedNames: NpmPackageName[] = packageNames
            .map((packageName) => NpmPackageName.parse(packageName))
            .filter((name): name is NpmPackageName => name !== null);
        const releasesByPackage: Map<string, NpmRelease[]> = await this.npmRepository.releasesByPackage(entityManager, parsedNames);
        for (const releases of releasesByPackage.values()) {
            const latest: NpmVersion | null = NpmVersion.latest(releases.map((release) => release.version));
            const release: NpmRelease | undefined = releases.find((candidate) => candidate.version.text === latest?.text);
            if (release !== undefined) {
                result.push(release);
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the registry's download sums, none when the counter store is unavailable.
    private async repositoryCounts(entityManager: EntityManager): Promise<RepositoryVersionDownloads[]> {
        let result: RepositoryVersionDownloads[];
        try {
            result = await this.downloadStats.countsForRepository(entityManager, NpmModule.mount);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the module's single registry.
    private repositoriesPage(req: express.Request, res: express.Response): void {
        const content: string = this.repositoriesTemplate.render({
            icon: "npm",
            label: "npm",
            entries: [
                {
                    name: NpmModule.mount.repositoryName,
                    kind: "npm",
                    url: "/npm-ui",
                },
            ],
            createForm: null,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "npm repositories",
                content,
                actor: req.auth,
                current: {moduleName: NpmModule.mount.moduleName},
                breadcrumbs: [{label: "npm"}],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve Level 2 (/npm-ui/package/...) or delegate to Level 3 when ?version= is explicitly provided.
    private async package(req: express.Request, res: express.Response): Promise<void> {
        const name: NpmPackageName | null = NpmPageController.parsedRouteName(req);
        if (name === null) {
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
    // serve Level 3 (/npm-ui/package/.../version/:version) for one specific npm release.
    private async packageVersion(req: express.Request, res: express.Response): Promise<void> {
        const name: NpmPackageName | null = NpmPageController.parsedRouteName(req);
        if (name === null) {
            res.status(400).send("Invalid package name.");
        }
        else {
            const version: string = routeParams.routeParam(req, "version").trim();
            await this.renderVersionPage(req, res, name, version);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 2 (/npm-ui/package/...): paginated table of all versions of an npm package.
    private async renderPackageOverview(
        req: express.Request,
        res: express.Response,
        name: NpmPackageName,
    ): Promise<void> {
        const read: ReleasesAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.packagePage(entityManager, name),
        );
        const releases: NpmRelease[] = read.releases;
        const newestFirst: NpmRelease[] = releases.slice().reverse();
        const latestVersion: NpmVersion | null = NpmVersion.latest(releases.map((release) => release.version));
        const latest: NpmRelease | undefined = releases.find((release) => release.version.text === latestVersion?.text);
        if (latest === undefined) {
            res.status(404).send("Package version not found.");
        }
        else {
            const details: NpmPackageDetails = NpmPackageDetails.from(latest.manifest);
            const totalDownloads: number = read.counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
            const registry: string = `${requestOrigin.originOf(req)}${NpmModule.mount.path}/`;
            const registryKey: string = latest.packageName.scope !== null ? `@${latest.packageName.scope}:registry` : "registry";
            const provenance: ProvenanceView = provenanceViewModule.formatProvenance(latest.effectiveSource());
            const githubCommit: string | null =
                provenance.commitSha ?? details.gitHead ?? NpmPackageDetails.commitFromVersion(latest.version.text);
            const shortCommit: string | null =
                provenance.shortCommitSha ?? (githubCommit !== null ? githubCommit.slice(0, 7) : null);
            const overviewUrl: string = NpmPageController.packageOverviewUrl(name);
            const allRows: NpmVersionRowView[] = NpmPageController.versionRows(newestFirst, null, latest, read.counts);
            const paginated: PaginatedSlice<NpmVersionRowView> = paginationViewModule.paginateItems(
                allRows,
                req.query.page,
                paginationViewModule.DEFAULT_VERSIONS_PAGE_SIZE,
                "version",
                "versions",
                (page: number): string => (page > 1 ? `${overviewUrl}?page=${page}` : overviewUrl),
            );
            const content: string = this.packageOverviewTemplate.render({
                name: latest.packageName.fullName,
                description: latest.manifest.description ?? null,
                latestVersion: latest.version.text,
                latestVersionUrl: NpmPageController.versionDetailUrl(name, latest.version.text),
                totalDownloads: totalDownloads.toLocaleString("en-US"),
                versionCount: newestFirst.length,
                versionWord: newestFirst.length === 1 ? "version" : "versions",
                versions: paginated.items,
                pagination: paginated.pagination,
                npmrc: `${registryKey}=${registry}\n${registry.replace(/^https?:/, "")}:_authToken=YOUR_API_KEY`,
                install: `npm install ${latest.packageName.fullName}@${latest.version.text}`,
                author: details.author,
                license: details.license,
                homepage: details.homepage,
                repositoryUrl: details.repositoryUrl,
                keywords: details.keywords.length > 0 ? details.keywords.join(", ") : null,
                shortCommit,
                provenance,
            });
            res.type("html").send(
                this.pageRenderer.page({
                    title: name.fullName,
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: NpmModule.mount.moduleName,
                        repositoryName: NpmModule.mount.repositoryName,
                    },
                    breadcrumbs: [
                        {
                            label: "npm",
                            url: "/npm-ui",
                        },
                        {label: name.fullName},
                    ],
                }),
            );
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 3 (/npm-ui/package/.../version/:version): single npm package version detail page.
    private async renderVersionPage(
        req: express.Request,
        res: express.Response,
        name: NpmPackageName,
        wantedVersion: string,
    ): Promise<void> {
        const read: ReleasesAndDownloads & {dependencyDossier: DependencyDossierView} =
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                async (entityManager: EntityManager) => {
                    const page: ReleasesAndDownloads = await this.packagePage(entityManager, name);
                    const dossier: DependencyDossierView = await dependencyViewModule.loadDependencyDossier(
                        entityManager,
                        {
                            mountPath: NpmModule.mount.path,
                            format: "npm",
                            packageName: name.fullName,
                            version: wantedVersion,
                        },
                    );
                    return {
                        ...page,
                        dependencyDossier: dossier,
                    };
                },
            );
        const releases: NpmRelease[] = read.releases;
        const newestFirst: NpmRelease[] = releases.slice().reverse();
        const latestVersion: NpmVersion | null = NpmVersion.latest(releases.map((release) => release.version));
        const latest: NpmRelease | undefined = releases.find((release) => release.version.text === latestVersion?.text);
        const selected: NpmRelease | undefined = releases.find((release) => release.version.text === wantedVersion);
        if (selected === undefined || latest === undefined) {
            res.status(404).send("Package version not found.");
        }
        else {
            const view: NpmPackageView = this.packageView(
                req,
                newestFirst,
                selected,
                latest,
                read.counts,
                read.dependencyDossier,
            );
            const content: string = this.packageTemplate.render(view);
            res.type("html").send(
                this.pageRenderer.page({
                    title: `${name.fullName}@${selected.version.text}`,
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: NpmModule.mount.moduleName,
                        repositoryName: NpmModule.mount.repositoryName,
                    },
                    breadcrumbs: [
                        {
                            label: "npm",
                            url: "/npm-ui",
                        },
                        {
                            label: name.fullName,
                            url: view.packageOverviewUrl,
                        },
                        {label: selected.version.text},
                    ],
                }),
            );
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a package's published versions and download sums, read in the request's transaction.
    private async packagePage(entityManager: EntityManager, name: NpmPackageName): Promise<ReleasesAndDownloads> {
        const result: ReleasesAndDownloads = {
            releases: await this.npmRepository.releases(entityManager, name),
            counts: await this.packageCounts(entityManager, name),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one package's download sums by version, none when the counter store is unavailable.
    private async packageCounts(entityManager: EntityManager, packageName: NpmPackageName): Promise<PackageVersionDownloads[]> {
        let result: PackageVersionDownloads[];
        try {
            result = await this.downloadStats.countsForPackage(entityManager, NpmModule.mount, packageName.fullName);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the filled Level 3 package page for the selected version.
    private packageView(
        req: express.Request,
        newestFirst: NpmRelease[],
        selected: NpmRelease,
        latest: NpmRelease,
        counts: PackageVersionDownloads[],
        dependencyDossier: DependencyDossierView,
    ): NpmPackageView {
        const details: NpmPackageDetails = NpmPackageDetails.from(selected.manifest);
        const versionCounts: PackageVersionDownloads | undefined = counts.find((entry) => entry.version === selected.version.text);
        const fileDownloads: number = versionCounts?.files.find((file) => file.fileName === selected.tarballName)?.downloadCount ?? 0;
        const totalDownloads: number = counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
        const registry: string = `${requestOrigin.originOf(req)}${NpmModule.mount.path}/`;
        const registryKey: string = selected.packageName.scope !== null ? `@${selected.packageName.scope}:registry` : "registry";
        const dependencyCount: number = details.dependencyGroups.reduce((sum, group) => sum + group.dependencies.length, 0);
        const dependencyTabCount: number = dependencyDossier.hasResolvedDependencies
            ? dependencyDossier.resolvedDependencyCount
            : dependencyCount;
        const provenance: ProvenanceView = provenanceViewModule.formatProvenance(selected.effectiveSource());
        const githubCommit: string | null =
            provenance.commitSha ?? details.gitHead ?? NpmPackageDetails.commitFromVersion(selected.version.text);
        const shortCommit: string | null =
            provenance.shortCommitSha ?? (githubCommit !== null ? githubCommit.slice(0, 7) : null);
        const shortIntegrity: string = selected.integrity.length > 26
            ? `${selected.integrity.slice(0, 22)}…`
            : selected.integrity;
        const result: NpmPackageView = {
            name: selected.packageName.fullName,
            packageOverviewUrl: NpmPageController.packageOverviewUrl(selected.packageName),
            version: selected.version.text,
            isLatest: selected === latest,
            description: selected.manifest.description ?? null,
            totalDownloads: totalDownloads.toLocaleString("en-US"),
            versionDownloads: (versionCounts?.downloadCount ?? 0).toLocaleString("en-US"),
            published: selected.published.publishedAt.toISOString().slice(0, 10),
            publishedBy: selected.published.publishedBy,
            size: NpmPageController.formatSize(selected.tarball.size),
            versions: NpmPageController.versionRows(newestFirst, selected, latest, counts),
            dependencyGroups: details.dependencyGroups,
            dependencyCount,
            dependencyTabCount,
            hasDependencies: dependencyCount > 0,
            dependencyDossier,
            fileName: selected.tarballName,
            fileUrl: `${NpmModule.mount.path}/${selected.packageName.tarballPath(selected.version.text)}`,
            fileDownloads: fileDownloads.toLocaleString("en-US"),
            integrity: selected.integrity,
            shortIntegrity,
            npmrc: `${registryKey}=${registry}\n${registry.replace(/^https?:/, "")}:_authToken=YOUR_API_KEY`,
            install: `npm install ${selected.packageName.fullName}@${selected.version.text}`,
            author: details.author,
            license: details.license,
            homepage: details.homepage,
            repositoryUrl: details.repositoryUrl,
            keywords: details.keywords.length > 0 ? details.keywords.join(", ") : null,
            githubCommit,
            shortCommit,
            githubRepo: provenance.repoUrl,
            provenance,
            versionCount: newestFirst.length,
        };
        return result;
    }
}
