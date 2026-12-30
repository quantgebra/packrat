// this fills the Python pages from the templates in views/pypi: simple file links for pip, and readable package pages
// for people (searchable index, paginated Level 2 project versions overview, and Level 3 single release detail).
// Templates escape every value; PackageMarkdown renders package READMEs while escaping raw HTML and unsafe URLs.

import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {DependencyDossierView} from "@/http/pages/dependency-view";
import type {HtmlPageBreadcrumb, HtmlPageLocation} from "@/http/pages/html-page";
import {PackageMarkdown} from "@/http/pages/package-markdown";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as paginationViewModule from "@/http/pages/pagination-view";
import type {PaginatedSlice, PaginationView} from "@/http/pages/pagination-view";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {RepositoryIndexView} from "@/http/pages/repository-index-page";
import type {Actor} from "@/core/auth/actor";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {PypiProject} from "@/modules/pypi/model/pypi-project";
import type {PypiRelease} from "@/modules/pypi/model/pypi-release";
import type {PypiDistribution} from "@/modules/pypi/model/pypi-distribution";
import {PypiModule} from "@/modules/pypi/pypi-module";
import type {PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";

// =====================================================================================================================
// one row on the human package list, already grouped and sorted by the catalog.
export type PypiProjectListing = {
    project: PypiProject;
    releases: PypiRelease[];
};

// =====================================================================================================================
// one file link in pip's simple index, with the attributes pip reads; a yanked file may have an empty reason.
type PypiSimpleLinkView = {
    url: string;
    text: string;
    requiresPython: string | null;
    isYanked: boolean;
    yankedReason: string;
    hasSeparator: boolean;
};

// =====================================================================================================================
// what views/pypi/simple.html is filled from.
type PypiSimpleView = {
    title: string;
    links: PypiSimpleLinkView[];
};

// =====================================================================================================================
// one sort link in the PyPI index toolbar.
type PypiSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one package row on the list: links to Level 2 project overview and Level 3 featured version detail.
type PypiPackageRowView = {
    name: string;
    url: string;
    latestVersionUrl: string;
    summary: string | null;
    downloadCount: string;
    updated: string;
    uploadedBy: string;
    latest: string;
    installCommand: string;
};

// =====================================================================================================================
// what views/pypi/index.html is filled from.
type PypiIndexView = {
    simpleIndexUrl: string;
    pipSetupSnippet: string;
    query: string;
    hasQuery: boolean;
    packageCount: number;
    packageWord: string;
    sortOptions: PypiSortOptionView[];
    packages: PypiPackageRowView[];
};

// =====================================================================================================================
// one row on the Level 2 Versions table and in the Level 3 version selector, newest first.
type PypiVersionRowView = {
    version: string;
    url: string;
    provenance: ProvenanceView;
    downloadCount: string;
    barWidth: number;
    published: string;
    uploadedBy: string;
    isWithdrawn: boolean;
    isPrerelease: boolean;
    isCurrent: boolean;
    isLatest: boolean;
};

// =====================================================================================================================
// a withdrawn release and the reason given for withdrawing it.
type PypiWithdrawalView = {
    version: string;
    reason: string;
};

// =====================================================================================================================
// the form that withdraws one open release.
type PypiWithdrawFormView = {
    version: string;
    action: string;
    csrfToken: string;
};

// =====================================================================================================================
// one distribution file of the selected release.
type PypiFileView = {
    name: string;
    url: string;
    sizeText: string;
    downloadCount: string;
    requiresPython: string;
    uploadedBy: string;
    uploadedDate: string;
    sha256: string;
    shortSha256: string;
};

// =====================================================================================================================
// what views/pypi/project-versions.html (Level 2) is filled from: all releases of one project, paginated.
type PypiProjectOverviewView = {
    name: string;
    summary: string | null;
    aboutHtml: string;
    latestVersion: string;
    latestVersionUrl: string;
    areAllWithdrawn: boolean;
    totalDownloads: string;
    requiresPython: string;
    versionCount: number;
    versionWord: string;
    versions: PypiVersionRowView[];
    pagination: PaginationView | null;
    withdrawals: PypiWithdrawalView[];
    withdrawForms: PypiWithdrawFormView[];
    hasWithdrawForms: boolean;
    install: string;
    projectUrl: string | null;
    license: string | null;
    provenance: ProvenanceView;
};

// =====================================================================================================================
// what views/pypi/project.html (Level 3) is filled from: one selected release, its files, dependencies, and README.
type PypiProjectView = {
    name: string;
    projectOverviewUrl: string;
    version: string;
    isLatest: boolean;
    isPrerelease: boolean;
    isWithdrawn: boolean;
    areAllWithdrawn: boolean;
    selectedWithdrawalReason: string | null;
    summary: string | null;
    totalDownloads: string;
    versionDownloads: string;
    published: string;
    uploadedBy: string;
    requiresPython: string;
    aboutHtml: string;
    isAboutDefault: boolean;
    isFilesDefault: boolean;
    versions: PypiVersionRowView[];
    versionCount: number;
    withdrawForms: PypiWithdrawFormView[];
    hasWithdrawForms: boolean;
    dependencies: readonly string[];
    dependencyCount: number;
    dependencyTabCount: number;
    hasDependencies: boolean;
    dependencyDossier: DependencyDossierView;
    files: PypiFileView[];
    fileCount: number;
    install: string;
    projectUrl: string | null;
    license: string | null;
    provenance: ProvenanceView;
};

// =====================================================================================================================
// what views/pypi/help.html is filled from: the upload commands, written with this server's address.
type PypiHelpView = {
    uploadCommand: string;
};

// =====================================================================================================================
// one sortable project listing before rendering to Mustache.
type PypiSortableProject = {
    listing: PypiProjectListing;
    featured: PypiRelease;
    totalDownloads: number;
};

// =====================================================================================================================
// the Python pages: pip's simple index and the browser pages, each filled from its template.
export class PypiView {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // keep download URLs identical in the browser and the pip index.
    static fileUrl(distribution: PypiDistribution): string {
        const result: string = `${PypiModule.mount.path}/files/${distribution.metadata.project.normalizedName}/${encodeURIComponent(distribution.metadata.version.key)}/${encodeURIComponent(distribution.fileName)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // browser URL for Level 2 project overview (all versions).
    static projectOverviewUrl(project: PypiProject): string {
        const result: string = `/pypi-ui/project/${project.normalizedName}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // browser URL for Level 3 single version detail.
    static versionDetailUrl(project: PypiProject, versionValue: string): string {
        const result: string = `/pypi-ui/project/${project.normalizedName}/version/${encodeURIComponent(versionValue)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show a stable, available version first, while keeping development-only projects visible too.
    static featured(releases: readonly PypiRelease[]): PypiRelease {
        const stableRelease: PypiRelease | undefined = releases.find(
            (release) => !release.version.isPrerelease && !release.withdrawal,
        );
        const availableRelease: PypiRelease | undefined = releases.find((release) => !release.withdrawal);
        const result: PypiRelease = stableRelease || availableRelease || releases[0];
        return result;
    }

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
    // build sort switcher options for the Python index toolbar.
    private static sortOptions(query: string, activeSort: string): PypiSortOptionView[] {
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
        const result: PypiSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const queryString: string = params.toString();
            const option: PypiSortOptionView = {
                label: definition.label,
                url: queryString.length > 0 ? `/pypi-ui?${queryString}` : "/pypi-ui",
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // look up one release's download sum; counters are keyed by the spelling the download URL carried.
    private static releaseDownloads(
        countsByVersion: Map<string, PackageVersionDownloads>,
        release: PypiRelease,
    ): PackageVersionDownloads | undefined {
        const result: PackageVersionDownloads | undefined =
            countsByVersion.get(release.version.key) ?? countsByVersion.get(release.version.value);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // every release newest first, with its provenance, downloads as a number, and bar against the busiest release.
    private static versionRows(
        project: PypiProject,
        releases: readonly PypiRelease[],
        selected: PypiRelease | null,
        featured: PypiRelease,
        countsByVersion: Map<string, PackageVersionDownloads>,
        maxDownloads: number,
        publishedVersions: Map<string, PublishedVersion>,
    ): PypiVersionRowView[] {
        const result: PypiVersionRowView[] = releases.map((release) => {
            const downloadCount: number = PypiView.releaseDownloads(countsByVersion, release)?.downloadCount ?? 0;
            const published: PublishedVersion | undefined = publishedVersions.get(release.version.key);
            const row: PypiVersionRowView = {
                version: release.version.value,
                url: PypiView.versionDetailUrl(project, release.version.value),
                provenance: provenanceViewModule.formatProvenance(published?.source),
                downloadCount: downloadCount.toLocaleString("en-US"),
                barWidth: maxDownloads > 0 ? Math.max(3, Math.round(downloadCount / maxDownloads * 100)) : 0,
                published: release.files[0].uploadedAt.slice(0, 10),
                uploadedBy: release.files[0].uploadedBy,
                isWithdrawn: release.withdrawal !== null,
                isPrerelease: release.version.isPrerelease,
                isCurrent: selected !== null && release === selected,
                isLatest: release === featured && release.withdrawal === null,
            };
            return row;
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one release's files with their human sizes, hashes, and download counts.
    private static fileViews(files: readonly PypiDistribution[], countsByFile: Map<string, number>): PypiFileView[] {
        const result: PypiFileView[] = files.map((file) => ({
            name: file.fileName,
            url: PypiView.fileUrl(file),
            sizeText: PypiView.formatSize(file.size),
            downloadCount: (countsByFile.get(file.fileName) ?? 0).toLocaleString("en-US"),
            requiresPython: file.metadata.requiresPython || "any",
            uploadedBy: file.uploadedBy,
            uploadedDate: file.uploadedAt.slice(0, 10),
            sha256: file.sha256,
            shortSha256: `${file.sha256.slice(0, 12)}…${file.sha256.slice(-4)}`,
        }));
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // renders the browser pages inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // pip's simple index document, used for both the project list and one project's files.
    private readonly simpleTemplate: PageTemplate<PypiSimpleView>;
    // the package list template.
    private readonly indexTemplate: PageTemplate<PypiIndexView>;
    // the Level 2 project overview (all versions) template.
    private readonly projectOverviewTemplate: PageTemplate<PypiProjectOverviewView>;
    // the Level 3 single release page template.
    private readonly projectTemplate: PageTemplate<PypiProjectView>;
    // the publish and install guide template.
    private readonly helpTemplate: PageTemplate<PypiHelpView>;
    // the repositories page template.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(pageRenderer: PageRenderer) {
        this.pageRenderer = pageRenderer;
        this.simpleTemplate = pageRenderer.template<PypiSimpleView>("pypi/simple.html");
        this.indexTemplate = pageRenderer.template<PypiIndexView>("pypi/index.html");
        this.projectOverviewTemplate = pageRenderer.template<PypiProjectOverviewView>("pypi/project-versions.html");
        this.projectTemplate = pageRenderer.template<PypiProjectView>("pypi/project.html");
        this.helpTemplate = pageRenderer.template<PypiHelpView>("pypi/help.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // pip starts here to discover the normalized names hosted by this private repository.
    simpleIndex(projects: readonly PypiProject[]): string {
        const links: PypiSimpleLinkView[] = projects.map((project, index) => ({
            url: `${PypiModule.mount.path}/simple/${project.normalizedName}/`,
            text: project.normalizedName,
            requiresPython: null,
            isYanked: false,
            yankedReason: "",
            hasSeparator: index > 0,
        }));
        const result: string = this.simpleTemplate.render({
            title: "PackRat Python packages",
            links,
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // pip reads one link per file, including the checksum, Python requirement, and optional withdrawal reason.
    simpleProject(project: PypiProject, releases: readonly PypiRelease[]): string {
        const links: PypiSimpleLinkView[] = releases.flatMap((release) => release.files.map((file) => ({
            url: `${PypiView.fileUrl(file)}#sha256=${file.sha256}`,
            text: file.fileName,
            requiresPython: file.metadata.requiresPython || null,
            isYanked: release.withdrawal !== null,
            yankedReason: release.withdrawal?.reason ?? "",
            hasSeparator: false,
        })));
        links.forEach((link, index) => {
            link.hasSeparator = index > 0;
        });
        const result: string = this.simpleTemplate.render({
            title: project.name,
            links,
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render a searchable table with endpoint and setup information even before the first package is published.
    browserIndex(
        listings: readonly PypiProjectListing[],
        query: string,
        activeSort: string,
        actor: Actor,
        baseUrl: string,
        counts: RepositoryVersionDownloads[],
    ): string {
        const downloadsByProject: Map<string, number> = new Map();
        for (const count of counts) {
            downloadsByProject.set(count.packageName, (downloadsByProject.get(count.packageName) ?? 0) + count.downloadCount);
        }
        const simpleIndexUrl: string = `${baseUrl}${PypiModule.mount.path}/simple/`;
        const authenticatedUrl: URL = new URL(simpleIndexUrl);
        authenticatedUrl.username = "__token__";
        const sortable: PypiSortableProject[] = listings.map((listing) => ({
            listing,
            featured: PypiView.featured(listing.releases),
            totalDownloads: downloadsByProject.get(listing.project.normalizedName) ?? 0,
        }));
        if (activeSort === "name") {
            sortable.sort((left, right) => left.listing.project.normalizedName.localeCompare(right.listing.project.normalizedName));
        }
        else if (activeSort === "downloads") {
            sortable.sort((left, right) => right.totalDownloads - left.totalDownloads
                || left.listing.project.normalizedName.localeCompare(right.listing.project.normalizedName));
        }
        else {
            sortable.sort((left, right) => right.featured.files[0].uploadedAt.localeCompare(left.featured.files[0].uploadedAt)
                || left.listing.project.normalizedName.localeCompare(right.listing.project.normalizedName));
        }
        const packages: PypiPackageRowView[] = sortable.map((entry) => {
            const release: PypiRelease = entry.featured;
            const distribution: PypiDistribution = release.files[0];
            const row: PypiPackageRowView = {
                name: distribution.metadata.project.name,
                url: PypiView.projectOverviewUrl(entry.listing.project),
                latestVersionUrl: PypiView.versionDetailUrl(entry.listing.project, release.version.value),
                summary: distribution.metadata.summary || null,
                downloadCount: entry.totalDownloads.toLocaleString("en-US"),
                updated: distribution.uploadedAt.slice(0, 10),
                uploadedBy: distribution.uploadedBy,
                latest: release.version.value,
                installCommand: `python -m pip install --index-url ${authenticatedUrl.href} '${entry.listing.project.normalizedName}==${release.version.value}'`,
            };
            return row;
        });
        const pipSetupSnippet: string = `python -m pip install --index-url ${authenticatedUrl.href} <package-name>`;
        const content: string = this.indexTemplate.render({
            simpleIndexUrl,
            pipSetupSnippet,
            query,
            hasQuery: query.length > 0,
            packageCount: packages.length,
            packageWord: packages.length === 1 ? "package" : "packages",
            sortOptions: PypiView.sortOptions(query, activeSort),
            packages,
        });
        const result: string = this.page("Python packages", content, actor, [{label: "PyPI"}]);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the module's single repository; Python repositories are fixed by the module configuration.
    repositoriesIndex(actor: Actor): string {
        const content: string = this.repositoriesTemplate.render({
            icon: "pypi",
            label: "PyPI",
            entries: [
                {
                    name: "pypi",
                    kind: "pypi",
                    url: "/pypi-ui",
                },
            ],
            createForm: null,
        });
        const result: string = this.page("Python repositories", content, actor, [{label: "PyPI"}], {moduleName: "pypi"});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 2 (/pypi-ui/project/:project): paginated table of all releases of a Python project.
    browserProjectOverview(
        project: PypiProject,
        releases: readonly PypiRelease[],
        actor: Actor,
        baseUrl: string,
        canWithdraw: boolean,
        counts: PackageVersionDownloads[],
        csrfToken: string,
        publishedVersions: Map<string, PublishedVersion>,
        rawPage: unknown,
    ): string {
        const featured: PypiRelease = PypiView.featured(releases);
        const metadata: PypiDistribution["metadata"] = featured.files[0].metadata;
        const url: URL = new URL(`${PypiModule.mount.path}/simple/`, baseUrl);
        url.username = "__token__";
        const countsByVersion: Map<string, PackageVersionDownloads> = new Map(counts.map((entry) => [entry.version, entry]));
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        const totalDownloads: number = counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
        const overviewUrl: string = PypiView.projectOverviewUrl(project);
        const allRows: PypiVersionRowView[] = PypiView.versionRows(
            project,
            releases,
            null,
            featured,
            countsByVersion,
            maxDownloads,
            publishedVersions,
        );
        const paginated: PaginatedSlice<PypiVersionRowView> = paginationViewModule.paginateItems(
            allRows,
            rawPage,
            paginationViewModule.DEFAULT_VERSIONS_PAGE_SIZE,
            "version",
            "versions",
            (page: number): string => (page > 1 ? `${overviewUrl}?page=${page}` : overviewUrl),
        );
        const withdrawForms: PypiWithdrawFormView[] = releases
            .filter((release) => canWithdraw && !release.withdrawal)
            .map((release) => ({
                version: release.version.value,
                action: `/pypi-ui/project/${project.normalizedName}/${encodeURIComponent(release.version.key)}/withdraw`,
                csrfToken,
            }));
        const featuredPublished: PublishedVersion | undefined = publishedVersions.get(featured.version.key);
        const hasReadme: boolean = Boolean(metadata.description && metadata.description.trim().length > 0);
        let aboutHtml: string;
        if (hasReadme) {
            aboutHtml = PackageMarkdown.render(metadata.description!);
        }
        else {
            aboutHtml = '<p class="package-muted">No README supplied.</p>';
        }
        const content: string = this.projectOverviewTemplate.render({
            name: metadata.project.name,
            summary: metadata.summary || null,
            aboutHtml,
            latestVersion: featured.version.value,
            latestVersionUrl: PypiView.versionDetailUrl(project, featured.version.value),
            areAllWithdrawn: releases.every((release) => release.withdrawal !== null),
            totalDownloads: totalDownloads.toLocaleString("en-US"),
            requiresPython: metadata.requiresPython || "Not specified",
            versionCount: releases.length,
            versionWord: releases.length === 1 ? "version" : "versions",
            versions: paginated.items,
            pagination: paginated.pagination,
            withdrawals: releases
                .filter((release) => release.withdrawal !== null)
                .map((release) => ({
                    version: release.version.value,
                    reason: release.withdrawal!.reason,
                })),
            withdrawForms,
            hasWithdrawForms: withdrawForms.length > 0,
            install: `python -m pip install --index-url ${url.href} '${project.normalizedName}==${featured.version.value}'`,
            projectUrl: metadata.projectUrl(),
            license: metadata.license || null,
            provenance: provenanceViewModule.formatProvenance(featuredPublished?.source),
        });
        const result: string = this.page(metadata.project.name, content, actor, [
            {
                label: "PyPI",
                url: "/pypi-ui",
            },
            {label: metadata.project.name},
        ]);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 3 (/pypi-ui/project/:project/version/:version): single Python release detail page.
    browserProject(
        project: PypiProject,
        releases: readonly PypiRelease[],
        selected: PypiRelease,
        actor: Actor,
        baseUrl: string,
        canWithdraw: boolean,
        counts: PackageVersionDownloads[],
        csrfToken: string,
        publishedVersions: Map<string, PublishedVersion>,
        source?: TransactionSource,
        dependencyDossier: DependencyDossierView = dependencyViewModule.emptyDependencyDossier(),
    ): string {
        const featured: PypiRelease = PypiView.featured(releases);
        const metadata: PypiDistribution["metadata"] = selected.files[0].metadata;
        const url: URL = new URL(`${PypiModule.mount.path}/simple/`, baseUrl);
        url.username = "__token__";
        const countsByVersion: Map<string, PackageVersionDownloads> = new Map(counts.map((entry) => [entry.version, entry]));
        const selectedCounts: PackageVersionDownloads | undefined = PypiView.releaseDownloads(countsByVersion, selected);
        const countsByFile: Map<string, number> = new Map((selectedCounts?.files ?? []).map((file) => [file.fileName, file.downloadCount]));
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        const withdrawForms: PypiWithdrawFormView[] = [];
        if (canWithdraw && selected.withdrawal === null) {
            withdrawForms.push({
                version: selected.version.value,
                action: `/pypi-ui/project/${project.normalizedName}/${encodeURIComponent(selected.version.key)}/withdraw`,
                csrfToken,
            });
        }
        const hasReadme: boolean = Boolean(metadata.description && metadata.description.trim().length > 0);
        let aboutHtml: string;
        if (hasReadme) {
            aboutHtml = PackageMarkdown.render(metadata.description!);
        }
        else {
            aboutHtml = '<p class="package-muted">No README supplied.</p>';
        }
        const overviewUrl: string = PypiView.projectOverviewUrl(project);
        const content: string = this.projectTemplate.render({
            name: metadata.project.name,
            projectOverviewUrl: overviewUrl,
            version: selected.version.value,
            isLatest: selected === featured && selected.withdrawal === null,
            isPrerelease: selected.version.isPrerelease,
            isWithdrawn: selected.withdrawal !== null,
            areAllWithdrawn: releases.every((release) => release.withdrawal !== null),
            selectedWithdrawalReason: selected.withdrawal?.reason ?? null,
            summary: metadata.summary || null,
            totalDownloads: counts.reduce((sum, entry) => sum + entry.downloadCount, 0).toLocaleString("en-US"),
            versionDownloads: (selectedCounts?.downloadCount ?? 0).toLocaleString("en-US"),
            published: selected.files[0].uploadedAt.slice(0, 10),
            uploadedBy: selected.files[0].uploadedBy,
            requiresPython: metadata.requiresPython || "Not specified",
            aboutHtml,
            isAboutDefault: hasReadme,
            isFilesDefault: !hasReadme,
            versions: PypiView.versionRows(
                project,
                releases,
                selected,
                featured,
                countsByVersion,
                maxDownloads,
                publishedVersions,
            ),
            versionCount: releases.length,
            withdrawForms,
            hasWithdrawForms: withdrawForms.length > 0,
            dependencies: metadata.dependencies,
            dependencyCount: metadata.dependencies.length,
            dependencyTabCount: dependencyDossier.hasResolvedDependencies
                ? dependencyDossier.resolvedDependencyCount
                : metadata.dependencies.length,
            hasDependencies: metadata.dependencies.length > 0,
            dependencyDossier,
            files: PypiView.fileViews(selected.files, countsByFile),
            fileCount: selected.files.length,
            install: `python -m pip install --index-url ${url.href} '${project.normalizedName}==${selected.version.value}'`,
            projectUrl: metadata.projectUrl(),
            license: metadata.license || null,
            provenance: provenanceViewModule.formatProvenance(source),
        });
        const result: string = this.page(`${metadata.project.name} ${selected.version.value}`, content, actor, [
            {
                label: "PyPI",
                url: "/pypi-ui",
            },
            {
                label: metadata.project.name,
                url: overviewUrl,
            },
            {label: selected.version.value},
        ]);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep setup instructions next to the feature, using the actual application address for copied commands.
    help(actor: Actor, baseUrl: string): string {
        const uploadCommand: string = `python -m build
curl --fail-with-body --user token -X POST ${baseUrl}/transactions
# replace TRANSACTION_ID with the id returned above
python -m twine upload --repository-url ${baseUrl}/transactions/TRANSACTION_ID${PypiModule.mount.path}/ --username __token__ dist/*
curl --fail-with-body --user token -X POST ${baseUrl}/transactions/TRANSACTION_ID/commit`;
        const content: string = this.helpTemplate.render({uploadCommand});
        const result: string = this.page("Python package guide", content, actor, [
            {
                label: "PyPI",
                url: "/pypi-ui",
            },
            {label: "Guide"},
        ]);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // place Python page content in the shared shell; most pages belong to the single "pypi" repository.
    private page(
        title: string,
        content: string,
        actor: Actor,
        breadcrumbs: HtmlPageBreadcrumb[],
        current: HtmlPageLocation = {
            moduleName: PypiModule.mount.moduleName,
            repositoryName: PypiModule.mount.repositoryName,
        },
    ): string {
        const result: string = this.pageRenderer.page({
            title,
            content,
            actor,
            current,
            breadcrumbs,
        });
        return result;
    }
}
