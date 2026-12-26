// this renders the root overview page (/): global search across every enabled package module, the active repository
// directory with copyable client endpoints, and the cross-ecosystem recently published feed.

import * as express from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {DownloadStats} from "@/core/stats/download-stats";
import type {HttpModule, ModuleOverview, ModuleOverviewPackage, ModuleOverviewRepository} from "@/http/http-module";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";

// maximum number of recent publications shown on the overview feed.
const MAXIMUM_RECENT_PACKAGE_COUNT: number = 12;

// =====================================================================================================================
// one repository row rendered in views/overview.html.
type OverviewRepositoryView = {
    label: string;
    browseUrl: string;
    endpointPath: string;
    fullEndpointUrl: string;
    packageCount: string;
};

// =====================================================================================================================
// one format filter chip in the Recently Published toolbar on views/overview.html.
type OverviewModuleChipView = {
    moduleName: string;
    label: string;
};

// =====================================================================================================================
// one package row rendered in the search results or the recent-publishes table of views/overview.html.
type OverviewPackageView = {
    moduleName: string;
    name: string;
    version: string;
    summary: string | null;
    url: string;
    mountLabel: string;
    publishedDate: string;
    publishedBy: string | null;
    shortCommit: string | null;
    hasCommitAndActor: boolean;
    provenance: ProvenanceView;
};

// =====================================================================================================================
// module overviews paired with total recorded downloads read inside one database transaction.
type OverviewSnapshot = {
    overviews: ModuleOverview[];
    totalDownloads: number;
};

// =====================================================================================================================
// what views/overview.html is filled from.
type OverviewPageView = {
    query: string;
    hasQuery: boolean;
    isAdmin: boolean;
    moduleCount: number;
    moduleWord: string;
    totalPackages: string;
    packageWord: string;
    totalDownloads: string;
    provenanceCoverage: string;
    provenanceFoot: string;
    repositoryCount: number;
    repositoryWord: string;
    repositories: OverviewRepositoryView[];
    hasRepositories: boolean;
    moduleChips: OverviewModuleChipView[];
    recentPackages: OverviewPackageView[];
    hasRecentPackages: boolean;
    matches: OverviewPackageView[];
    matchCount: number;
    matchWord: string;
    hasMatches: boolean;
};

// =====================================================================================================================
// serves the root overview and cross-ecosystem search page inside the shared shell.
export class OverviewController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // human-readable chip labels for each module registry key.
    private static readonly moduleChipLabels: ReadonlyMap<string, string> = new Map([
        ["oci", "OCI"],
        ["maven", "Maven"],
        ["npm", "npm"],
        ["nuget", "NuGet"],
        ["pypi", "PyPI"],
        ["artifacts", "Artifacts"],
    ]);

    // -----------------------------------------------------------------------------------------------------------------
    // format a package summary for either the recent feed or the global search table.
    private static packageView(item: ModuleOverviewPackage): OverviewPackageView {
        const provenance: ProvenanceView = provenanceViewModule.formatProvenance(
            item.source ?? (item.commitSha ? {githubCommit: item.commitSha} : null),
        );
        const shortCommit: string | null = provenance.shortCommitSha ?? (item.commitSha ? item.commitSha.slice(0, 8) : null);
        const publishedBy: string | null = item.publishedBy && item.publishedBy.length > 0 ? item.publishedBy : null;
        const isKnownDate: boolean = item.publishedAt.getTime() > 0;
        const publishedDate: string = isKnownDate ? item.publishedAt.toISOString().slice(0, 10) : "—";
        const result: OverviewPackageView = {
            moduleName: item.moduleName,
            name: item.name,
            version: item.version,
            summary: item.summary,
            url: item.url,
            mountLabel: item.mountLabel,
            publishedDate,
            publishedBy,
            shortCommit,
            hasCommitAndActor: shortCommit !== null && publishedBy !== null,
            provenance,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a package matches every search word across its name, version, mount, commit, or summary.
    private static doesPackageMatch(item: ModuleOverviewPackage, query: string): boolean {
        const words: string[] = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
        const haystack: string = [
            item.name,
            item.version,
            item.mountLabel,
            item.commitSha ?? "",
            item.summary ?? "",
        ].join(" ").toLowerCase();
        const result: boolean = words.every((word) => haystack.includes(word));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build distinct format filter chips in enabled-repository order.
    private static buildModuleChips(repositories: readonly ModuleOverviewRepository[]): OverviewModuleChipView[] {
        const seen: Set<string> = new Set();
        const result: OverviewModuleChipView[] = [];
        for (const repository of repositories) {
            if (!seen.has(repository.moduleName)) {
                seen.add(repository.moduleName);
                const label: string = OverviewController.moduleChipLabels.get(repository.moduleName) ?? repository.moduleName;
                result.push({
                    moduleName: repository.moduleName,
                    label,
                });
            }
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // enabled module HTTP adapters contributing repositories and packages.
    private readonly modules: readonly HttpModule[];
    // renders views/overview.html inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // counts package-file downloads across all enabled repositories.
    private readonly downloadStats: DownloadStats;
    // the overview page template.
    private readonly template: PageTemplate<OverviewPageView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(modules: readonly HttpModule[], pageRenderer: PageRenderer, downloadStats: DownloadStats) {
        this.modules = modules;
        this.pageRenderer = pageRenderer;
        this.downloadStats = downloadStats;
        this.template = pageRenderer.template<OverviewPageView>("overview.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the Express router handling the root overview route.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/", this.showOverview.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read every enabled module's overview inside one request transaction, then render the page outside it.
    private async showOverview(request: express.Request, response: express.Response): Promise<void> {
        try {
            const rawQuery: string = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 200) : "";
            const snapshot: OverviewSnapshot = await requestEntityManagers.entityManagerOf<EntityManager>(response).transactional(
                (entityManager: EntityManager) => this.collectSnapshot(entityManager),
            );
            const origin: string = requestOrigin.originOf(request);
            const allRepositories: ModuleOverviewRepository[] = snapshot.overviews.flatMap((overview) => overview.repositories);
            const allPackages: ModuleOverviewPackage[] = snapshot.overviews.flatMap((overview) => overview.packages);
            const totalPackageCount: number = allRepositories.reduce((sum, repository) => sum + repository.packageCount, 0);
            const moduleChips: OverviewModuleChipView[] = OverviewController.buildModuleChips(allRepositories);
            const repositories: OverviewRepositoryView[] = allRepositories.map((repository) => ({
                label: repository.label,
                browseUrl: repository.browseUrl,
                endpointPath: repository.endpointPath,
                fullEndpointUrl: `${origin}${repository.endpointPath}`,
                packageCount: repository.packageCount.toLocaleString("en-US"),
            }));
            const sortedByRecent: ModuleOverviewPackage[] = allPackages
                .slice()
                .sort((left, right) => right.publishedAt.getTime() - left.publishedAt.getTime() || left.name.localeCompare(right.name));
            const allPackageViews: OverviewPackageView[] = sortedByRecent.map((item) => OverviewController.packageView(item));
            const recentPackages: OverviewPackageView[] = allPackageViews.slice(0, MAXIMUM_RECENT_PACKAGE_COUNT);
            const linkedCount: number = allPackageViews.filter(
                (pkg) => pkg.provenance.hasProvenance || pkg.shortCommit !== null,
            ).length;
            let provenanceCoverage: string = "0";
            let provenanceFoot: string = "Attach GitHub & CI run links via packrat CLI";
            if (allPackageViews.length > 0) {
                const percent: number = Math.round((linkedCount / allPackageViews.length) * 100);
                provenanceCoverage = `${percent}%`;
                provenanceFoot = `${linkedCount.toLocaleString("en-US")} of ${allPackageViews.length.toLocaleString("en-US")} latest releases linked to source/CI`;
            }
            const hasQuery: boolean = rawQuery.length > 0;
            let matches: OverviewPackageView[] = [];
            if (hasQuery) {
                const matchingItems: ModuleOverviewPackage[] = sortedByRecent.filter(
                    (item) => OverviewController.doesPackageMatch(item, rawQuery),
                );
                matches = matchingItems.map((item) => OverviewController.packageView(item));
            }
            const content: string = this.template.render({
                query: rawQuery,
                hasQuery,
                isAdmin: request.auth?.isAdmin === true,
                moduleCount: moduleChips.length,
                moduleWord: moduleChips.length === 1 ? "format" : "formats",
                totalPackages: totalPackageCount.toLocaleString("en-US"),
                packageWord: totalPackageCount === 1 ? "package" : "packages",
                totalDownloads: snapshot.totalDownloads.toLocaleString("en-US"),
                provenanceCoverage,
                provenanceFoot,
                repositoryCount: repositories.length,
                repositoryWord: repositories.length === 1 ? "repository" : "repositories",
                repositories,
                hasRepositories: repositories.length > 0,
                moduleChips,
                recentPackages,
                hasRecentPackages: recentPackages.length > 0,
                matches,
                matchCount: matches.length,
                matchWord: matches.length === 1 ? "package" : "packages",
                hasMatches: matches.length > 0,
            });
            response.type("html").send(
                this.pageRenderer.page({
                    title: "Overview",
                    content,
                    actor: request.auth,
                    current: {moduleName: "overview"},
                }),
            );
        }
        catch {
            response.status(500).send("Unable to load repository overview.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // collect overview reports from each enabled module plus total recorded downloads inside one transaction.
    private async collectSnapshot(entityManager: EntityManager): Promise<OverviewSnapshot> {
        const overviews: ModuleOverview[] = [];
        for (const module of this.modules) {
            if (module.browserOverview !== undefined) {
                overviews.push(await module.browserOverview(entityManager));
            }
        }
        let totalDownloads: number = 0;
        try {
            totalDownloads = await this.downloadStats.totalDownloads(entityManager);
        }
        catch {
            totalDownloads = 0;
        }
        const result: OverviewSnapshot = {
            overviews,
            totalDownloads,
        };
        return result;
    }
}
