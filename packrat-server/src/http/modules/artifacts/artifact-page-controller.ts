// this lets people browse generic artifact packages with normal pages, links, and a search form.
// the repository owns the files, and the catalog owns version ordering; the browser needs no duplicate model.

import * as path from "node:path";
import * as express from "express";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {RepositoryIndexView} from "@/http/pages/repository-index-page";
import type {AuthController} from "@/http/auth/auth-controller";
import type {ArtifactRepository} from "@/modules/artifacts/artifact-repository";
import type {ArtifactCatalog, VersionListing} from "@/modules/artifacts/artifact-catalog";
import type {PublishedFile, PublishedVersion} from "@/core/catalog/catalog-reader";
import * as pathSegments from "@/core/namespace/path-segments";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
type ArtifactSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one package row on the list: the package's newest version and its total downloads.
type ArtifactPackageRowView = {
    name: string;
    url: string;
    downloadCount: string;
    updated: string;
    publishedBy: string;
    latest: string;
    zipUrl: string | null;
};

// =====================================================================================================================
// what views/artifacts/index.html is filled from.
type ArtifactIndexView = {
    endpointUrl: string;
    curlSetupSnippet: string;
    query: string;
    hasQuery: boolean;
    packageCount: number;
    packageWord: string;
    sortOptions: ArtifactSortOptionView[];
    packages: ArtifactPackageRowView[];
};

// =====================================================================================================================
// one version row on the detail page's selector and Versions tab.
type ArtifactVersionRowView = {
    version: string;
    url: string;
    downloadCount: string;
    barWidth: number;
    published: string;
    publishedBy: string;
    isCurrent: boolean;
    isLatest: boolean;
};

// =====================================================================================================================
// one downloadable file of the selected version.
type ArtifactFileView = {
    name: string;
    url: string;
    sizeText: string;
    sha256: string;
    shortSha256: string;
    downloadCount: string;
};

// =====================================================================================================================
// the versions of a package, the one shown, its files, its build declaration, and its download counts.
type SelectedVersionData = {
    listing: VersionListing;
    publishedVersions: PublishedVersion[];
    version: string;
    files: PublishedFile[];
    buildInfoJson: string | null;
    counts: PackageVersionDownloads[];
};

// =====================================================================================================================
// what views/artifacts/package.html is filled from.
type ArtifactPackageView = {
    name: string;
    version: string;
    isLatest: boolean;
    published: string;
    publishedBy: string | null;
    githubRepo: string | null;
    shortCommit: string | null;
    provenance: ProvenanceView;
    totalDownloads: string;
    versionDownloads: string;
    totalSizeText: string;
    curlCommand: string;
    versions: ArtifactVersionRowView[];
    versionCount: number;
    files: ArtifactFileView[];
    fileCount: number;
    zipUrl: string;
    buildInfoUrl: string;
    buildInfoPretty: string | null;
};

// =====================================================================================================================
type ArtifactSortablePackage = {
    name: string;
    latest: PublishedVersion | undefined;
    totalDownloads: number;
};

// =====================================================================================================================
// the generic-artifact browser pages: the package list, the repositories page, and one package's files.
export class ArtifactPageController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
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
    private static sortOptions(query: string, activeSort: string): ArtifactSortOptionView[] {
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
        const result: ArtifactSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const queryString: string = params.toString();
            const option: ArtifactSortOptionView = {
                label: definition.label,
                url: queryString.length > 0 ? `/artifacts-ui?${queryString}` : "/artifacts-ui",
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static prettyBuildInfo(rawJson: string | null): string | null {
        let result: string | null = null;
        if (rawJson !== null) {
            try {
                result = JSON.stringify(JSON.parse(rawJson), null, 2);
            }
            catch {
                result = rawJson;
            }
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // service that prepares package lists and version reports.
    private readonly artifactCatalog: ArtifactCatalog;
    // repository that owns the published package files.
    private readonly artifactRepository: ArtifactRepository;
    // controller used to authenticate browser requests.
    private readonly authController: AuthController;
    // renders the pages inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // shared counter supplying the download sums shown on the package list.
    private readonly downloadStats: DownloadStats;
    // the package list template.
    private readonly indexTemplate: PageTemplate<ArtifactIndexView>;
    // the package page template.
    private readonly packageTemplate: PageTemplate<ArtifactPackageView>;
    // the repositories page template.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        entityManager: EntityManager,
        artifactCatalog: ArtifactCatalog,
        artifactRepository: ArtifactRepository,
        authController: AuthController,
        pageRenderer: PageRenderer,
        downloadStats: DownloadStats,
    ) {
        this.entityManager = entityManager;
        this.artifactCatalog = artifactCatalog;
        this.artifactRepository = artifactRepository;
        this.authController = authController;
        this.pageRenderer = pageRenderer;
        this.downloadStats = downloadStats;
        this.indexTemplate = pageRenderer.template<ArtifactIndexView>("artifacts/index.html");
        this.packageTemplate = pageRenderer.template<ArtifactPackageView>("artifacts/package.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/artifacts-ui", this.authController.requireBrowserUser.bind(this.authController), this.index.bind(this));
        result.get("/artifacts-ui/repositories", this.authController.requireBrowserUser.bind(this.authController), this.repositoriesPage.bind(this));
        result.get("/artifacts-ui/package/:name", this.authController.requireBrowserUser.bind(this.authController), this.package.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the repository's download sums, leaving every count at zero when the counter store is unavailable.
    private async repositoryCounts(entityManager: EntityManager): Promise<RepositoryVersionDownloads[]> {
        let result: RepositoryVersionDownloads[];
        try {
            result = await this.downloadStats.countsForRepository(entityManager, ArtifactsModule.mount);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one package's download sums, leaving every count at zero when the counter store is unavailable.
    private async packageCounts(entityManager: EntityManager, name: string): Promise<PackageVersionDownloads[]> {
        let result: PackageVersionDownloads[];
        try {
            result = await this.downloadStats.countsForPackage(entityManager, ArtifactsModule.mount, name);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the rows of the published packages whose names contain the search text, read in the request's transaction.
    private async packageRows(entityManager: EntityManager, query: string, activeSort: string): Promise<ArtifactPackageRowView[]> {
        const packageNames: string[] = await this.artifactRepository.packageNames(entityManager);
        const counts: RepositoryVersionDownloads[] = await this.repositoryCounts(entityManager);
        const downloadsByPackage: Map<string, number> = new Map();
        for (const count of counts) {
            downloadsByPackage.set(count.packageName, (downloadsByPackage.get(count.packageName) ?? 0) + count.downloadCount);
        }
        const names: string[] = packageNames.filter((name) => name.toLowerCase().includes(query.toLowerCase()));
        const versionsByPackage: Map<string, PublishedVersion[]> = await this.artifactRepository.versionsByPackage(entityManager, names);
        const sortable: ArtifactSortablePackage[] = names.map((name) => {
            const versions: PublishedVersion[] = versionsByPackage.get(name) ?? [];
            return {
                name,
                latest: versions[versions.length - 1],
                totalDownloads: downloadsByPackage.get(name) ?? 0,
            };
        });
        if (activeSort === "name") {
            sortable.sort((left, right) => left.name.localeCompare(right.name));
        }
        else if (activeSort === "downloads") {
            sortable.sort((left, right) => right.totalDownloads - left.totalDownloads || left.name.localeCompare(right.name));
        }
        else {
            sortable.sort((left, right) => {
                const leftTime: number = left.latest?.publishedAt.getTime() ?? 0;
                const rightTime: number = right.latest?.publishedAt.getTime() ?? 0;
                return rightTime - leftTime || left.name.localeCompare(right.name);
            });
        }
        const result: ArtifactPackageRowView[] = sortable.map((entry) => {
            const latest: PublishedVersion | undefined = entry.latest;
            const latestVersion: string = latest !== undefined ? latest.version : "";
            const updated: string = latest !== undefined ? latest.publishedAt.toISOString().slice(0, 10) : "unknown";
            const publishedBy: string = latest?.publishedBy || "—";
            const zipUrl: string | null = latest !== undefined
                ? `${ArtifactsModule.mount.path}/packages/${encodeURIComponent(entry.name)}/versions/${encodeURIComponent(latest.version)}/artifacts.zip`
                : null;
            const row: ArtifactPackageRowView = {
                name: entry.name,
                url: `/artifacts-ui/package/${encodeURIComponent(entry.name)}`,
                downloadCount: entry.totalDownloads.toLocaleString("en-US"),
                updated,
                publishedBy,
                latest: latestVersion,
                zipUrl,
            };
            return row;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the published generic packages and filter them using the search form.
    private async index(req: express.Request, res: express.Response): Promise<void> {
        try {
            const query: string = typeof req.query.q === "string" ? req.query.q.trim() : "";
            const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
            const activeSort: string = requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
            const packages: ArtifactPackageRowView[] = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.packageRows(entityManager, query, activeSort),
            );
            const endpointUrl: string = `${requestOrigin.originOf(req)}${ArtifactsModule.mount.path}`;
            const curlSetupSnippet: string = `curl -fLO --user token:YOUR_PERSONAL_API_KEY "${endpointUrl}/packages/<name>/versions/<version>/artifacts.zip"`;
            const content: string = this.indexTemplate.render({
                endpointUrl,
                curlSetupSnippet,
                query,
                hasQuery: query.length > 0,
                packageCount: packages.length,
                packageWord: packages.length === 1 ? "package" : "packages",
                sortOptions: ArtifactPageController.sortOptions(query, activeSort),
                packages,
            });
            res.type("html").send(
                this.pageRenderer.page({
                    title: "Artifact packages",
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: ArtifactsModule.mount.moduleName,
                        repositoryName: ArtifactsModule.mount.repositoryName,
                    },
                    breadcrumbs: [
                        {label: "Artifacts"},
                    ],
                }),
            );
        }
        catch {
            res.status(500).send("Unable to read packages.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the module's single repository; artifact repositories are fixed by the module configuration.
    private repositoriesPage(req: express.Request, res: express.Response): void {
        const content: string = this.repositoriesTemplate.render({
            icon: "artifacts",
            label: "Artifacts",
            entries: [
                {
                    name: "artifacts",
                    kind: "generic",
                    url: "/artifacts-ui",
                },
            ],
            createForm: null,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "Artifact repositories",
                content,
                actor: req.auth,
                current: {moduleName: "artifacts"},
                breadcrumbs: [{label: "Artifacts"}],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the package's versions and the files of the one asked for, or of the first when none is asked for; null when that
    // version is not published. It reads in the request's transaction.
    private async selectedVersion(entityManager: EntityManager, name: string, wanted: string | null): Promise<SelectedVersionData | null> {
        let result: SelectedVersionData | null = null;
        const listing: VersionListing = await this.artifactCatalog.listVersions(entityManager, name);
        const version: string | undefined = wanted ?? listing.versions[0];
        const isPublished: boolean = version !== undefined && listing.versions.includes(version);
        if (isPublished) {
            const versionsByPackage: Map<string, PublishedVersion[]> = await this.artifactRepository.versionsByPackage(
                entityManager,
                [name],
            );
            result = {
                listing,
                publishedVersions: versionsByPackage.get(name) ?? [],
                version: version!,
                files: await this.artifactRepository.listArtifactFiles(entityManager, name, version!),
                buildInfoJson: await this.artifactRepository.readBuildInfoJson(entityManager, name, version!),
                counts: await this.packageCounts(entityManager, name),
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show server-ordered versions, files with sizes and hashes, and build provenance in the Smart Workbench layout.
    private async package(req: express.Request, res: express.Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        if (pathSegments.isSafeSegment(name)) {
            try {
                const wanted: string | null = typeof req.query.version === "string" ? req.query.version : null;
                const selected: SelectedVersionData | null = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                    (entityManager: EntityManager) => this.selectedVersion(entityManager, name, wanted),
                );
                if (selected !== null) {
                    const listing: VersionListing = selected.listing;
                    const version: string = selected.version;
                    const base: string = `${ArtifactsModule.mount.path}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
                    const zipUrl: string = `${base}/artifacts.zip`;
                    const buildInfoUrl: string = `${base}/buildinfo`;
                    const publishedByVersion: Map<string, PublishedVersion> = new Map(
                        selected.publishedVersions.map((entry) => [entry.version, entry]),
                    );
                    const countsByVersion: Map<string, PackageVersionDownloads> = new Map(
                        selected.counts.map((entry) => [entry.version, entry]),
                    );
                    const selectedPublished: PublishedVersion | undefined = publishedByVersion.get(version);
                    const selectedCounts: PackageVersionDownloads | undefined = countsByVersion.get(version);
                    const countsByFile: Map<string, number> = new Map(
                        (selectedCounts?.files ?? []).map((file) => [file.fileName, file.downloadCount]),
                    );
                    const totalDownloads: number = selected.counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
                    const maxDownloads: number = Math.max(0, ...selected.counts.map((entry) => entry.downloadCount));
                    const totalBytes: number = selected.files.reduce((sum, file) => sum + file.size, 0);
                    const versions: ArtifactVersionRowView[] = listing.versions.map((entry, index) => {
                        const meta: PublishedVersion | undefined = publishedByVersion.get(entry);
                        const entryDownloads: number = countsByVersion.get(entry)?.downloadCount ?? 0;
                        const row: ArtifactVersionRowView = {
                            version: entry,
                            url: `/artifacts-ui/package/${encodeURIComponent(name)}?version=${encodeURIComponent(entry)}`,
                            downloadCount: entryDownloads.toLocaleString("en-US"),
                            barWidth: maxDownloads > 0 ? Math.max(3, Math.round(entryDownloads / maxDownloads * 100)) : 0,
                            published: meta !== undefined ? meta.publishedAt.toISOString().slice(0, 10) : "—",
                            publishedBy: meta?.publishedBy || "—",
                            isCurrent: entry === version,
                            isLatest: index === 0,
                        };
                        return row;
                    });
                    const files: ArtifactFileView[] = selected.files.map((file) => {
                        const fileName: string = path.posix.basename(file.path);
                        const item: ArtifactFileView = {
                            name: fileName,
                            url: `${base}/artifacts/${encodeURIComponent(fileName)}`,
                            sizeText: ArtifactPageController.formatSize(file.size),
                            sha256: file.sha256,
                            shortSha256: `${file.sha256.slice(0, 12)}…${file.sha256.slice(-4)}`,
                            downloadCount: (countsByFile.get(fileName) ?? 0).toLocaleString("en-US"),
                        };
                        return item;
                    });
                    const provenance: ProvenanceView = provenanceViewModule.formatProvenance(selectedPublished?.source);
                    const fullZipUrl: string = `${requestOrigin.originOf(req)}${zipUrl}`;
                    const content: string = this.packageTemplate.render({
                        name,
                        version,
                        isLatest: listing.versions[0] === version,
                        published: selectedPublished !== undefined ? selectedPublished.publishedAt.toISOString().slice(0, 10) : "—",
                        publishedBy: selectedPublished?.publishedBy || null,
                        githubRepo: provenance.repoUrl,
                        shortCommit: provenance.shortCommitSha,
                        provenance,
                        totalDownloads: totalDownloads.toLocaleString("en-US"),
                        versionDownloads: (selectedCounts?.downloadCount ?? 0).toLocaleString("en-US"),
                        totalSizeText: ArtifactPageController.formatSize(totalBytes),
                        curlCommand: `curl -fLO --user token:YOUR_PERSONAL_API_KEY "${fullZipUrl}"`,
                        versions,
                        versionCount: versions.length,
                        files,
                        fileCount: files.length,
                        zipUrl,
                        buildInfoUrl,
                        buildInfoPretty: ArtifactPageController.prettyBuildInfo(selected.buildInfoJson),
                    });
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: name,
                            content,
                            actor: req.auth,
                            current: {
                                moduleName: ArtifactsModule.mount.moduleName,
                                repositoryName: ArtifactsModule.mount.repositoryName,
                            },
                            breadcrumbs: [
                                {
                                    label: "Artifacts",
                                    url: "/artifacts-ui",
                                },
                                {label: name},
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
