// this serves the Maven package list and version pages. Ordinary links and forms keep page state in the URL.
// there is no browser cache, history dialog, or second package database to keep in sync.

import * as express from "express";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {marked} from "marked";
import * as z from "zod";
import {PackageMarkdown} from "@/http/pages/package-markdown";
import {GeneratedRoles} from "@/core/auth/generated-roles";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import type {RepositoryIndexEntry, RepositoryIndexView} from "@/http/pages/repository-index-page";
import type {MavenCatalog, MavenPackageListing, MavenRepoFileMetadata, MavenRepositoryPackages} from "@/http/modules/maven/ui/maven-catalog";
import type {AuthController} from "@/http/auth/auth-controller";
import {MavenVersion, ReleaseBuildVersion} from "@/modules/maven/maven-version";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {DependencyDossierView} from "@/http/pages/dependency-view";
import * as paginationViewModule from "@/http/pages/pagination-view";
import type {PaginatedSlice} from "@/http/pages/pagination-view";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {
    MavenBuildView,
    MavenGuideView,
    MavenIndexPackageView,
    MavenIndexView,
    MavenPackageDeletionView,
    MavenPackageOverviewView,
    MavenPackageView,
    MavenRepositoryFormView,
    MavenRepositoryTabView,
    MavenSortOptionView,
    MavenVersionRowView,
} from "@/http/modules/maven/ui/maven-page-views";
import {MavenCoordinates} from "@/modules/maven/maven-coordinates";
import type {MavenModule} from "@/modules/maven/maven-module";
import type {MavenReleaseRepository} from "@/modules/maven/persistence/maven-release-repository";
import {MavenDeletionService} from "@/modules/maven/maven-deletion-service";
import type {MavenDeletionReport} from "@/modules/maven/maven-deletion-service";
import type {AuditService} from "@/core/audit/audit-service";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {AuthorizationPolicy} from "@/core/auth/authorization-policy";
import {Mount} from "@/core/namespace/mount";

// =====================================================================================================================
// one repository's releases and their download sums, which its page shows together.
type RepositoryPackagesAndDownloads = {
    listing: MavenRepositoryPackages | null;
    counts: RepositoryVersionDownloads[];
};

// =====================================================================================================================
// what one package's Level 2 overview page shows: all published versions and their download sums.
type PackageOverviewDetails = {
    entries: MavenPackageListing[];
    counts: PackageVersionDownloads[];
};

// =====================================================================================================================
// what one release's page shows: the artifact's versions, the one shown, its download sums, README, and resolved dependencies.
type ReleaseDetails = {
    entries: MavenPackageListing[];
    selected: MavenPackageListing;
    counts: PackageVersionDownloads[];
    aboutHtml: string | null;
    dependencyDossier: DependencyDossierView;
};

// =====================================================================================================================
// one candidate row on the Maven index before formatting for Mustache.
type MavenSortableArtifact = {
    item: MavenPackageListing;
    coordinate: string;
    totalDownloads: number;
};

// =====================================================================================================================
export class MavenPageController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // the accepted create-repository form field; the registry checks the name.
    private static readonly createRepositorySchema = z.object({
        name: z.string(),
    });

    // the create form's explanation for each failure code the registry can raise.
    private static readonly repositoryErrorMessages: ReadonlyMap<string, string> = new Map([
        ["invalid_maven_repository_name", "Repository names start with a lowercase letter or digit and use only lowercase letters, digits, and dashes."],
        ["duplicate_maven_repository", "A repository with this name already exists."],
        ["invalid_input", "The submitted form was incomplete."],
    ]);

    // the safe, user-readable explanation of each deletion refusal.
    private static readonly deletionErrorMessages: ReadonlyMap<string, string> = new Map([
        ["maven_release_has_downloads", "A release with recorded downloads cannot be deleted."],
        ["maven_release_has_dependents", "Another published release in this repository declares a dependency on it."],
        ["maven_release_not_found", "The Maven release or package is no longer published."],
    ]);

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
    // link only web addresses from a POM; anything else stays plain text.
    private static safeUrl(value: string | null): string | null {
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
    // turn a creation failure code into the explanation the form's error banner shows.
    private static repositoryErrorMessage(code: string): string {
        let result: string = "The repository could not be created.";
        for (const [prefix, message] of MavenPageController.repositoryErrorMessages) {
            if (code.startsWith(prefix)) {
                result = message;
                break;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the Maven <dependency> XML block for a release.
    private static dependencyXml(coordinates: MavenCoordinates, packaging: string): string {
        const typeLine: string = packaging === "pom" ? "\n  <type>pom</type>" : "";
        const result: string = `<dependency>\n  <groupId>${coordinates.groupId}</groupId>\n  <artifactId>${coordinates.artifactId}</artifactId>\n  <version>${coordinates.version}</version>${typeLine}\n</dependency>`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the Gradle Kotlin DSL dependency declaration for a release.
    private static dependencyGradleKotlin(coordinates: MavenCoordinates, packaging: string): string {
        const notation: string = `${coordinates.groupId}:${coordinates.artifactId}:${coordinates.version}`;
        let result: string;
        if (packaging === "pom") {
            result = `implementation(platform("${notation}"))`;
        }
        else {
            result = `implementation("${notation}")`;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the client repository and credentials snippet shown in the index connection drawer.
    private static clientSetupSnippet(repositoryName: string, endpointUrl: string): string {
        const serverId: string = `packrat-${repositoryName}`;
        const result: string = `<!-- pom.xml -->\n<repository>\n  <id>${serverId}</id>\n  <url>${endpointUrl}</url>\n</repository>\n\n<!-- ~/.m2/settings.xml -->\n<server>\n  <id>${serverId}</id>\n  <username>token</username>\n  <password>YOUR_PERSONAL_API_KEY</password>\n</server>`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the sort options for the Maven index toolbar, preserving repository and filter query parameters.
    private static sortOptions(repositoryName: string, query: string, activeSort: string): MavenSortOptionView[] {
        const definitions: Array<{key: string; label: string}> = [
            {
                key: "updated",
                label: "Updated",
            },
            {
                key: "name",
                label: "Coordinate",
            },
            {
                key: "downloads",
                label: "Downloads",
            },
        ];
        const result: MavenSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            params.set("repository", repositoryName);
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const option: MavenSortOptionView = {
                label: definition.label,
                url: `/maven-ui?${params.toString()}`,
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // published package listing read from storage for the index and package pages.
    private readonly mavenCatalog: MavenCatalog;
    // browser authentication guard mounted in front of every page route.
    private readonly authController: AuthController;
    // decides who may create a repository: administrators.
    private readonly authorizationPolicy: AuthorizationPolicy;
    // renders the pages inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // the package list template.
    private readonly indexTemplate: PageTemplate<MavenIndexView>;
    // the Level 2 package overview (all versions) template.
    private readonly packageOverviewTemplate: PageTemplate<MavenPackageOverviewView>;
    // the Level 3 single release page template.
    private readonly packageTemplate: PageTemplate<MavenPackageView>;
    // the repositories page template.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;
    // the administrator's create-repository form, placed on the repositories page.
    private readonly repositoryFormTemplate: PageTemplate<MavenRepositoryFormView>;
    // the guide page template.
    private readonly guideTemplate: PageTemplate<MavenGuideView>;
    // records successful deletions in the audit log.
    private readonly auditService: AuditService;
    // filesystem directory holding the checked-in Markdown guides.
    private readonly docsRoot: string;
    // shared counter supplying the download sums shown on the package page.
    private readonly downloadStats: DownloadStats;
    // the Maven module, whose repositories and releases administrators manage.
    private readonly mavenModule: MavenModule;
    // applies the download and dependency safety rules to deletion.
    private readonly mavenDeletionService: MavenDeletionService;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        entityManager: EntityManager,
        mavenCatalog: MavenCatalog,
        authController: AuthController,
        authorizationPolicy: AuthorizationPolicy,
        pageRenderer: PageRenderer,
        auditService: AuditService,
        docsRoot: string,
        downloadStats: DownloadStats,
        mavenModule: MavenModule,
    ) {
        this.entityManager = entityManager;
        this.mavenCatalog = mavenCatalog;
        this.authController = authController;
        this.authorizationPolicy = authorizationPolicy;
        this.pageRenderer = pageRenderer;
        this.indexTemplate = pageRenderer.template<MavenIndexView>("maven/index.html");
        this.packageOverviewTemplate = pageRenderer.template<MavenPackageOverviewView>("maven/package-versions.html");
        this.packageTemplate = pageRenderer.template<MavenPackageView>("maven/package.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
        this.repositoryFormTemplate = pageRenderer.template<MavenRepositoryFormView>("maven/repository-form.html");
        this.guideTemplate = pageRenderer.template<MavenGuideView>("maven/guide.html");
        this.auditService = auditService;
        this.docsRoot = docsRoot;
        this.downloadStats = downloadStats;
        this.mavenModule = mavenModule;
        this.mavenDeletionService = new MavenDeletionService();
    }

    // -----------------------------------------------------------------------------------------------------------------
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.use(["/maven-ui", "/maven.html"], this.authController.requireBrowserUser.bind(this.authController));
        result.get(["/maven-ui", "/maven.html"], this.index.bind(this));
        result.get("/maven-ui/repositories", this.repositoriesPage.bind(this));
        result.post("/maven-ui/repositories", express.urlencoded({extended: false, limit: "4kb"}), this.createRepository.bind(this));
        const administrator: express.RequestHandler = this.authController.requireAdminBrowserUser.bind(this.authController);
        const deletionForm: express.RequestHandler = express.urlencoded({extended: false, limit: "4kb"});
        result.post("/maven-ui/package/:repository/:groupId/:artifactId/delete", deletionForm, administrator, this.deletePackageOrRelease.bind(this));
        result.post("/maven-ui/package/:repository/:groupId/:artifactId/:version/delete", deletionForm, administrator, this.deletePackageOrRelease.bind(this));
        result.get("/maven-ui/package/:repository/:groupId/:artifactId", this.packageOverview.bind(this));
        result.get("/maven-ui/package/:repository/:groupId/:artifactId/:version", this.package.bind(this));
        result.get(["/maven-ui/how-to-use", "/maven-ui/how-to-use/:document"], this.guide.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // link to a package's Level 2 overview page (all versions) using its repository, groupId, and artifactId.
    private packageOverviewUrl(repositoryName: string, groupId: string, artifactId: string): string {
        const result: string = `/maven-ui/package/${encodeURIComponent(repositoryName)}/${encodeURIComponent(groupId)}`
            + `/${encodeURIComponent(artifactId)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // link to a version using its repository and full identity, keeping special characters inside URL values.
    private packageUrl(item: MavenPackageListing): string {
        const coordinates: MavenCoordinates = item.coordinates;
        const result: string = `/maven-ui/package/${encodeURIComponent(item.repositoryName)}/${encodeURIComponent(coordinates.groupId)}`
            + `/${encodeURIComponent(coordinates.artifactId)}/${encodeURIComponent(coordinates.version)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the repository's download sums, leaving every count at zero when the counter store is unavailable.
    private async repositoryCounts(entityManager: EntityManager, repositoryName: string): Promise<RepositoryVersionDownloads[]> {
        let result: RepositoryVersionDownloads[];
        try {
            result = await this.downloadStats.countsForRepository(entityManager, new Mount("maven", repositoryName));
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the releases of one repository and their download sums, read in the request's transaction.
    private async repositoryPage(entityManager: EntityManager, repositoryName: string): Promise<RepositoryPackagesAndDownloads> {
        const result: RepositoryPackagesAndDownloads = {
            listing: await this.mavenCatalog.packages(entityManager, repositoryName),
            counts: await this.repositoryCounts(entityManager, repositoryName),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list versions of one configured repository, filtered and sorted via URL parameters.
    private async index(req: express.Request, res: express.Response): Promise<void> {
        try {
            const repositoryNames: string[] = this.mavenCatalog.repositoryNames();
            const requested: string | null = typeof req.query.repository === "string" ? req.query.repository : null;
            const selected: string | undefined = repositoryNames.find((repositoryName) => repositoryName === requested) || repositoryNames[0];
            if (!selected) {
                throw new Error("no_maven_repositories");
            }
            const query: string = typeof req.query.q === "string" ? req.query.q.trim() : "";
            const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
            const activeSort: string = requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
            const read: RepositoryPackagesAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.repositoryPage(entityManager, selected),
            );
            const normalizedQuery: string = query.toLowerCase();
            const allEntries: MavenPackageListing[] = read.listing?.packages ?? [];
            const matching: MavenPackageListing[] = allEntries.filter((item) => {
                const haystack: string = `${item.coordinates.toString()} ${item.description ?? ""}`.toLowerCase();
                return haystack.includes(normalizedQuery);
            });
            // one row per artifact; the sorted listing puts its newest version first.
            const latestByArtifact: Map<string, MavenPackageListing> = new Map();
            for (const item of matching) {
                const key: string = `${item.coordinates.groupId}:${item.coordinates.artifactId}`;
                if (!latestByArtifact.has(key)) {
                    latestByArtifact.set(key, item);
                }
            }
            const downloadsByPackage: Map<string, number> = new Map();
            for (const count of read.counts) {
                downloadsByPackage.set(count.packageName, (downloadsByPackage.get(count.packageName) ?? 0) + count.downloadCount);
            }
            const sortable: MavenSortableArtifact[] = [...latestByArtifact.entries()].map(([coordinate, item]) => ({
                item,
                coordinate,
                totalDownloads: downloadsByPackage.get(coordinate) ?? 0,
            }));
            if (activeSort === "name") {
                sortable.sort((left, right) => left.coordinate.localeCompare(right.coordinate));
            }
            else if (activeSort === "downloads") {
                sortable.sort((left, right) => right.totalDownloads - left.totalDownloads || left.coordinate.localeCompare(right.coordinate));
            }
            else {
                sortable.sort((left, right) => right.item.createdAt.localeCompare(left.item.createdAt) || left.coordinate.localeCompare(right.coordinate));
            }
            const packages: MavenIndexPackageView[] = sortable.map((entry) => ({
                url: this.packageOverviewUrl(
                    selected,
                    entry.item.coordinates.groupId,
                    entry.item.coordinates.artifactId,
                ),
                latestVersionUrl: this.packageUrl(entry.item),
                coordinate: entry.coordinate,
                description: entry.item.description,
                downloadCount: entry.totalDownloads.toLocaleString("en-US"),
                published: entry.item.createdAt.slice(0, 10),
                createdBy: entry.item.createdBy,
                version: entry.item.coordinates.version,
                dependencySnippet: MavenPageController.dependencyXml(entry.item.coordinates, entry.item.packaging),
            }));
            const repositories: MavenRepositoryTabView[] = repositoryNames.map((name) => ({
                name,
                url: `/maven-ui?repository=${encodeURIComponent(name)}`,
                isCurrent: name === selected,
            }));
            const endpointUrl: string = `${requestOrigin.originOf(req)}/maven/${selected}`;
            const view: MavenIndexView = {
                repositoryName: selected,
                repositoryEndpointUrl: endpointUrl,
                settingsSnippet: MavenPageController.clientSetupSnippet(selected, endpointUrl),
                repositories,
                canCreateRepository: this.authorizationPolicy.canViewAdministration(req.auth),
                csrfToken: req.loginSession?.csrfToken ?? "",
                query,
                hasQuery: query.length > 0,
                clearUrl: `/maven-ui?repository=${encodeURIComponent(selected)}`,
                packageCount: packages.length,
                packageWord: packages.length === 1 ? "package" : "packages",
                sortOptions: MavenPageController.sortOptions(selected, query, activeSort),
                packages,
                notice: typeof req.query.notice === "string" ? req.query.notice : null,
                error: typeof req.query.error === "string" ? req.query.error : null,
            };
            const content: string = this.indexTemplate.render(view);
            res.type("html").send(
                this.pageRenderer.page({
                    title: "Maven packages",
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: "maven",
                        repositoryName: selected,
                    },
                    breadcrumbs: [
                        {
                            label: "Maven",
                            url: "/maven-ui/repositories",
                        },
                        {label: selected},
                    ],
                }),
            );
        }
        catch {
            res.status(500).send("Unable to read Maven packages.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the administrator's create form; the error query parameter names the failure to explain.
    private createForm(error: string | null, csrfToken: string): string {
        const result: string = this.repositoryFormTemplate.render({
            errorMessage: error === null ? null : MavenPageController.repositoryErrorMessage(error),
            csrfToken,
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the configured repositories; administrators also get the create form.
    private repositoriesPage(req: express.Request, res: express.Response): void {
        const entries: RepositoryIndexEntry[] = this.mavenCatalog.repositoryNames().map((repositoryName) => ({
            name: repositoryName,
            kind: null,
            url: `/maven-ui?repository=${encodeURIComponent(repositoryName)}`,
        }));
        const isAdmin: boolean = this.authorizationPolicy.canViewAdministration(req.auth);
        const error: string | null = typeof req.query.error === "string" ? req.query.error : null;
        const form: string | null = isAdmin ? this.createForm(error, req.loginSession?.csrfToken ?? "") : null;
        const content: string = this.repositoriesTemplate.render({
            icon: "maven",
            label: "Maven",
            entries,
            createForm: form,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "Maven repositories",
                content,
                actor: req.auth,
                current: {moduleName: "maven"},
                breadcrumbs: [{label: "Maven"}],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // create a repository for an administrator and explain failures through the form's error banner.
    private async createRepository(req: express.Request, res: express.Response): Promise<void> {
        const isAdmin: boolean = this.authorizationPolicy.canViewAdministration(req.auth);
        if (isAdmin) {
            const parsed: z.ZodSafeParseResult<{name: string}> = MavenPageController.createRepositorySchema.safeParse(req.body);
            if (parsed.success) {
                try {
                    const name: string = parsed.data.name.trim();
                    await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(async (entityManager: EntityManager): Promise<void> => {
                        this.mavenModule.mavenRepositoryRegistry.create(entityManager, name);
                        await new GeneratedRoles().ensureMount(entityManager, new Mount("maven", name));
                    });
                    this.mavenModule.mavenRepositoryRegistry.serve(name);
                    res.redirect(303, "/maven-ui/repositories");
                }
                catch (error: unknown) {
                    const code: string = error instanceof Error ? error.message.split(":")[0] : "invalid_input";
                    res.redirect(303, `/maven-ui/repositories?error=${encodeURIComponent(code)}`);
                }
            }
            else {
                res.redirect(303, "/maven-ui/repositories?error=invalid_input");
            }
        }
        else {
            res.status(403).json({error: "admin_required"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one package's download sums, leaving every count at zero when the counter store is unavailable.
    private async packageCounts(entityManager: EntityManager, repositoryName: string, groupId: string, artifactId: string): Promise<PackageVersionDownloads[]> {
        let result: PackageVersionDownloads[];
        try {
            result = await this.downloadStats.countsForPackage(entityManager, new Mount("maven", repositoryName), `${groupId}:${artifactId}`);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render the published README as the README tab while escaping raw HTML and stripping unsafe URLs.
    private async aboutHtml(entityManager: EntityManager, repositoryName: string, listing: MavenPackageListing): Promise<string | null> {
        let result: string | null = null;
        const readmeName: string | null = listing.files.find((file) => file.fileName.toLowerCase() === "readme.md")?.fileName ?? null;
        if (readmeName) {
            try {
                const markdown: string | null = await this.mavenCatalog.readPackageFile(entityManager, repositoryName, listing.coordinates, readmeName);
                if (markdown) {
                    result = PackageMarkdown.render(markdown);
                }
            }
            catch {
                result = null;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // format one MavenPackageListing as a version row for Level 2 or Level 3 version selector.
    private versionRowView(
        entry: MavenPackageListing,
        index: number,
        selected: MavenPackageListing | null,
        countsByVersion: Map<string, PackageVersionDownloads>,
        maxDownloads: number,
    ): MavenVersionRowView {
        const entryDownloads: number = countsByVersion.get(entry.coordinates.version)?.downloadCount ?? 0;
        const parsedBuild: ReleaseBuildVersion = new MavenVersion(entry.coordinates.version).display();
        let buildView: MavenBuildView | null = null;
        if (parsedBuild.buildId) {
            buildView = {
                baseVersion: parsedBuild.baseVersion!,
                displayId: parsedBuild.buildId.replace(/^build-?/, ""),
            };
        }
        const provenance: ProvenanceView = provenanceViewModule.formatProvenance({
            ...(entry.githubCommit ? {githubCommit: entry.githubCommit} : {}),
            ...(entry.githubRepo ? {githubRepo: entry.githubRepo} : {}),
            ...(entry.buildUrl ? {buildUrl: entry.buildUrl} : {}),
            ...(entry.buildLabel ? {buildLabel: entry.buildLabel} : {}),
        });
        const result: MavenVersionRowView = {
            version: entry.coordinates.version,
            url: this.packageUrl(entry),
            packaging: entry.packaging,
            build: buildView,
            provenance,
            downloadCount: entryDownloads.toLocaleString("en-US"),
            barWidth: maxDownloads > 0 ? Math.max(3, Math.round(entryDownloads / maxDownloads * 100)) : 0,
            published: entry.createdAt.slice(0, 10),
            createdBy: entry.createdBy,
            isCurrent: selected !== null && entry === selected,
            isLatest: index === 0,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the detail page's view from the version listings and the download sums.
    private packageView(
        repositoryName: string,
        entries: MavenPackageListing[],
        listing: MavenPackageListing,
        counts: PackageVersionDownloads[],
        aboutHtml: string | null,
        dependencyDossier: DependencyDossierView,
    ): MavenPackageView {
        const coordinates: MavenCoordinates = listing.coordinates;
        const countsByVersion: Map<string, PackageVersionDownloads> = new Map(counts.map((entry) => [entry.version, entry]));
        const selectedCounts: PackageVersionDownloads | undefined = countsByVersion.get(coordinates.version);
        const countsByFile: Map<string, number> = new Map((selectedCounts?.files ?? []).map((file) => [file.fileName, file.downloadCount]));
        const totalDownloads: number = counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
        const maxDownloads: number = Math.max(0, ...counts.map((entry) => entry.downloadCount));
        // old saved records may contain unchecked source text; the template escapes every value it prints.
        const provenance: ProvenanceView = provenanceViewModule.formatProvenance({
            ...(listing.githubCommit ? {githubCommit: listing.githubCommit} : {}),
            ...(listing.githubRepo ? {githubRepo: listing.githubRepo} : {}),
            ...(listing.buildUrl ? {buildUrl: listing.buildUrl} : {}),
            ...(listing.buildLabel ? {buildLabel: listing.buildLabel} : {}),
        });
        const build: ReleaseBuildVersion = new MavenVersion(coordinates.version).display();
        const dependency: string = MavenPageController.dependencyXml(coordinates, listing.packaging);
        const gradleDependency: string = MavenPageController.dependencyGradleKotlin(coordinates, listing.packaging);
        const mainFile: MavenRepoFileMetadata | null = listing.files.find((file) => file.fileName.endsWith(`.${listing.packaging}`)) ?? listing.files[0] ?? null;
        const hasReadme: boolean = aboutHtml !== null;
        const result: MavenPackageView = {
            repositoryName,
            packageOverviewUrl: this.packageOverviewUrl(repositoryName, coordinates.groupId, coordinates.artifactId),
            groupId: coordinates.groupId,
            artifactId: coordinates.artifactId,
            coordinate: `${coordinates.groupId}:${coordinates.artifactId}`,
            version: coordinates.version,
            title: listing.name || coordinates.artifactId,
            summary: listing.description,
            aboutHtml,
            isAboutDefault: hasReadme,
            isFilesDefault: !hasReadme,
            packaging: listing.packaging,
            build: build.buildId
                ? {
                    baseVersion: build.baseVersion!,
                    displayId: build.buildId.replace(/^build-?/, ""),
                }
                : null,
            isLatest: entries[0] === listing,
            totalDownloads: totalDownloads.toLocaleString("en-US"),
            versionDownloads: (selectedCounts?.downloadCount ?? 0).toLocaleString("en-US"),
            published: listing.createdAt.slice(0, 10),
            createdBy: listing.createdBy,
            sizeChip: mainFile ? MavenPageController.formatSize(mainFile.size) : null,
            dependency,
            gradleDependency,
            projectUrl: MavenPageController.safeUrl(listing.projectUrl),
            scmUrl: MavenPageController.safeUrl(listing.scmUrl),
            licenseText: listing.licenses.length > 0 ? listing.licenses.join(", ") : null,
            provenance,
            repoUrl: provenance.repoUrl,
            commitSha: provenance.commitSha,
            shortCommitSha: provenance.shortCommitSha,
            commitUrl: provenance.commitUrl,
            versions: entries.map((entry, index) =>
                this.versionRowView(entry, index, listing, countsByVersion, maxDownloads),
            ),
            versionCount: entries.length,
            dependencies: listing.dependencies.map((item) => ({
                id: `${item.groupId}:${item.artifactId}`,
                version: item.version ?? "",
                scope: item.scope ?? "",
            })),
            dependencyCount: dependencyDossier.hasResolvedDependencies
                ? dependencyDossier.resolvedDependencyCount
                : listing.dependencies.length,
            hasDependencies: listing.dependencies.length > 0,
            dependencyDossier,
            files: listing.files.map((file) => ({
                url: file.url,
                fileName: file.fileName,
                sizeText: MavenPageController.formatSize(file.size),
                downloadCount: (countsByFile.get(file.fileName) ?? 0).toLocaleString("en-US"),
                checksums: file.checksums.map((checksum) => ({
                    url: checksum.url,
                    algorithm: checksum.algorithm.toUpperCase(),
                })),
                hasChecksums: file.checksums.length > 0,
            })),
            fileCount: listing.files.length,
            notice: null,
            error: null,
            deletion: null,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the versions of one artifact, the one shown with its README, and the download sums, read in the request's
    // transaction; null when that version is not published.
    private async packagePage(entityManager: EntityManager, repositoryName: string, groupId: string, artifactId: string, version: string): Promise<ReleaseDetails | null> {
        let result: ReleaseDetails | null = null;
        const entries: MavenPackageListing[] | null = await this.mavenCatalog.packageVersions(entityManager, repositoryName, {
            groupId,
            artifactId,
        });
        const selected: MavenPackageListing | undefined = entries?.find((entry) => entry.coordinates.version === version);
        if (entries !== null && selected !== undefined) {
            const mount: Mount = new Mount("maven", repositoryName);
            result = {
                entries,
                selected,
                counts: await this.packageCounts(entityManager, repositoryName, groupId, artifactId),
                aboutHtml: await this.aboutHtml(entityManager, repositoryName, selected),
                dependencyDossier: await dependencyViewModule.loadDependencyDossier(entityManager, {
                    mountPath: mount.path,
                    format: "maven",
                    packageName: `${groupId}:${artifactId}`,
                    version: selected.coordinates.version,
                }),
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show exactly the files that were published and the source they were built from.
    private async package(req: express.Request, res: express.Response): Promise<void> {
        try {
            const repositoryName: string = routeParams.routeParam(req, "repository");
            const groupId: string = routeParams.routeParam(req, "groupId");
            const artifactId: string = routeParams.routeParam(req, "artifactId");
            const version: string = routeParams.routeParam(req, "version");
            const isGroupValid: boolean = MavenCoordinates.isValidGroupId(groupId);
            const isArtifactValid: boolean = MavenCoordinates.isValidPart(artifactId);
            const areCoordinatesValid: boolean = isGroupValid && isArtifactValid;
            if (areCoordinatesValid) {
                const page: ReleaseDetails | null = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                    (entityManager: EntityManager) => this.packagePage(entityManager, repositoryName, groupId, artifactId, version),
                );
                if (page !== null) {
                    const view: MavenPackageView = this.packageView(
                        repositoryName,
                        page.entries,
                        page.selected,
                        page.counts,
                        page.aboutHtml,
                        page.dependencyDossier,
                    );
                    view.notice = typeof req.query.notice === "string" ? req.query.notice : null;
                    view.error = typeof req.query.error === "string" ? req.query.error : null;
                    if (this.authorizationPolicy.canViewAdministration(req.auth)) {
                        const releaseUrl: string = this.packageUrl(page.selected);
                        view.deletion = {
                            releaseUrl: `${releaseUrl}/delete`,
                            packageUrl: `${releaseUrl.slice(0, releaseUrl.lastIndexOf("/"))}/delete`,
                            version: page.selected.coordinates.version,
                            packageCoordinate: `${groupId}:${artifactId}`,
                            csrfToken: req.loginSession?.csrfToken ?? "",
                        };
                    }
                    const content: string = this.packageTemplate.render(view);
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: `${groupId}:${artifactId}:${version}`,
                            content,
                            actor: req.auth,
                            current: {
                                moduleName: "maven",
                                repositoryName,
                            },
                            breadcrumbs: [
                                {
                                    label: "Maven",
                                    url: "/maven-ui",
                                },
                                {
                                    label: repositoryName,
                                    url: `/maven-ui?repository=${encodeURIComponent(repositoryName)}`,
                                },
                                {
                                    label: `${groupId}:${artifactId}`,
                                    url: view.packageOverviewUrl,
                                },
                                {label: version},
                            ],
                        }),
                    );
                }
                else {
                    res.status(404).send("Package not found.");
                }
            }
            else {
                res.status(404).send("Package not found.");
            }
        }
        catch {
            res.status(500).send("Unable to read this Maven package.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // delete the release named by the route, or the whole package when it has no version segment.
    private async deletePackageOrRelease(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
        const repositoryName: string = routeParams.routeParam(req, "repository");
        const groupId: string = routeParams.routeParam(req, "groupId");
        const artifactId: string = routeParams.routeParam(req, "artifactId");
        const version: string = routeParams.routeParam(req, "version");
        const isRelease: boolean = version !== "";
        const isGroupValid: boolean = MavenCoordinates.isValidGroupId(groupId);
        const isArtifactValid: boolean = MavenCoordinates.isValidPart(artifactId);
        const isVersionAllowed: boolean = !isRelease || MavenCoordinates.isReleaseVersion(version);
        const areCoordinatesValid: boolean = isGroupValid && isArtifactValid && isVersionAllowed;
        const packageUrl: string = `/maven-ui/package/${encodeURIComponent(repositoryName)}/${encodeURIComponent(groupId)}/${encodeURIComponent(artifactId)}`;
        try {
            if (!areCoordinatesValid) {
                throw new Error("maven_release_not_found");
            }
            const releases: MavenReleaseRepository | null = this.mavenModule.releases(repositoryName);
            if (releases === null) {
                throw new Error("maven_release_not_found");
            }
            const report: MavenDeletionReport = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                async (entityManager: EntityManager): Promise<MavenDeletionReport> => {
                    let result: MavenDeletionReport;
                    if (isRelease) {
                        result = await this.mavenDeletionService.deleteRelease(
                            entityManager,
                            releases,
                            new MavenCoordinates(groupId, artifactId, version),
                        );
                    }
                    else {
                        result = await this.mavenDeletionService.deletePackage(
                            entityManager,
                            releases,
                            {
                                groupId,
                                artifactId,
                            },
                        );
                    }
                    return result;
                },
            );
            this.auditService.record(
                new ExpressRequestFacts(req, res),
                {
                    action: isRelease ? "MAVEN_RELEASE_DELETED" : "MAVEN_PACKAGE_DELETED",
                    resourceType: isRelease ? "maven_release" : "maven_package",
                    resourceId: isRelease ? `${groupId}:${artifactId}:${version}` : `${groupId}:${artifactId}`,
                    statusCode: 303,
                    details: {deletedVersionCount: report.deletedVersionCount},
                },
            );
            const notice: string = isRelease
                ? `Deleted ${groupId}:${artifactId}:${version}.`
                : `Deleted ${groupId}:${artifactId} and its ${report.deletedVersionCount} releases.`;
            res.redirect(303, `/maven-ui?repository=${encodeURIComponent(repositoryName)}&notice=${encodeURIComponent(notice)}`);
        }
        catch (error: unknown) {
            const code: string = error instanceof Error ? error.message : "";
            const message: string | undefined = MavenPageController.deletionErrorMessages.get(code);
            if (message === undefined) {
                next(error);
            }
            else if (code === "maven_release_not_found") {
                res.redirect(303, `/maven-ui?repository=${encodeURIComponent(repositoryName)}&error=${encodeURIComponent(message)}`);
            }
            else {
                const destination: string = isRelease ? `${packageUrl}/${encodeURIComponent(version)}` : packageUrl;
                res.redirect(303, `${destination}?error=${encodeURIComponent(message)}`);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read all published versions and download sums for one groupId:artifactId on Level 2.
    private async readPackageOverview(
        entityManager: EntityManager,
        repositoryName: string,
        groupId: string,
        artifactId: string,
    ): Promise<PackageOverviewDetails | null> {
        let result: PackageOverviewDetails | null = null;
        const entries: MavenPackageListing[] | null = await this.mavenCatalog.packageVersions(
            entityManager,
            repositoryName,
            {
                groupId,
                artifactId,
            },
        );
        if (entries !== null && entries.length > 0) {
            result = {
                entries,
                counts: await this.packageCounts(entityManager, repositoryName, groupId, artifactId),
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve Level 2 (/maven-ui/package/:repository/:groupId/:artifactId): all versions of a Maven package, paginated.
    private async packageOverview(req: express.Request, res: express.Response): Promise<void> {
        try {
            const repositoryName: string = routeParams.routeParam(req, "repository");
            const groupId: string = routeParams.routeParam(req, "groupId");
            const artifactId: string = routeParams.routeParam(req, "artifactId");
            const isGroupValid: boolean = MavenCoordinates.isValidGroupId(groupId);
            const isArtifactValid: boolean = MavenCoordinates.isValidPart(artifactId);
            const areCoordinatesValid: boolean = isGroupValid && isArtifactValid;
            if (!areCoordinatesValid) {
                res.status(404).send("Package not found.");
            }
            else {
                const details: PackageOverviewDetails | null = await requestEntityManagers
                    .entityManagerOf<EntityManager>(res)
                    .transactional((entityManager: EntityManager) =>
                        this.readPackageOverview(entityManager, repositoryName, groupId, artifactId),
                    );
                if (details === null) {
                    res.status(404).send("Package not found.");
                }
                else {
                    const newest: MavenPackageListing = details.entries[0];
                    const coordinate: string = `${groupId}:${artifactId}`;
                    const overviewUrl: string = this.packageOverviewUrl(repositoryName, groupId, artifactId);
                    const countsByVersion: Map<string, PackageVersionDownloads> = new Map(
                        details.counts.map((entry) => [entry.version, entry]),
                    );
                    const totalDownloads: number = details.counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
                    const maxDownloads: number = Math.max(0, ...details.counts.map((entry) => entry.downloadCount));
                    const allRows: MavenVersionRowView[] = details.entries.map((entry, index) =>
                        this.versionRowView(entry, index, null, countsByVersion, maxDownloads),
                    );
                    const paginated: PaginatedSlice<MavenVersionRowView> = paginationViewModule.paginateItems(
                        allRows,
                        req.query.page,
                        paginationViewModule.DEFAULT_VERSIONS_PAGE_SIZE,
                        "version",
                        "versions",
                        (page: number): string => (page > 1 ? `${overviewUrl}?page=${page}` : overviewUrl),
                    );
                    const provenance: ProvenanceView = provenanceViewModule.formatProvenance({
                        ...(newest.githubCommit ? {githubCommit: newest.githubCommit} : {}),
                        ...(newest.githubRepo ? {githubRepo: newest.githubRepo} : {}),
                        ...(newest.buildUrl ? {buildUrl: newest.buildUrl} : {}),
                        ...(newest.buildLabel ? {buildLabel: newest.buildLabel} : {}),
                    });
                    let deletion: MavenPackageDeletionView | null = null;
                    if (this.authorizationPolicy.canViewAdministration(req.auth)) {
                        deletion = {
                            packageUrl: `${overviewUrl}/delete`,
                            packageCoordinate: coordinate,
                            csrfToken: req.loginSession?.csrfToken ?? "",
                        };
                    }
                    const view: MavenPackageOverviewView = {
                        repositoryName,
                        groupId,
                        artifactId,
                        coordinate,
                        title: newest.name || artifactId,
                        summary: newest.description,
                        latestVersion: newest.coordinates.version,
                        latestVersionUrl: this.packageUrl(newest),
                        packaging: newest.packaging,
                        licenseText: newest.licenses.length > 0 ? newest.licenses.join(", ") : null,
                        projectUrl: MavenPageController.safeUrl(newest.projectUrl),
                        scmUrl: MavenPageController.safeUrl(newest.scmUrl),
                        provenance,
                        dependency: MavenPageController.dependencyXml(newest.coordinates, newest.packaging),
                        gradleDependency: MavenPageController.dependencyGradleKotlin(
                            newest.coordinates,
                            newest.packaging,
                        ),
                        totalDownloads: totalDownloads.toLocaleString("en-US"),
                        versionCount: details.entries.length,
                        versionWord: details.entries.length === 1 ? "version" : "versions",
                        versions: paginated.items,
                        pagination: paginated.pagination,
                        notice: typeof req.query.notice === "string" ? req.query.notice : null,
                        error: typeof req.query.error === "string" ? req.query.error : null,
                        deletion,
                    };
                    const content: string = this.packageOverviewTemplate.render(view);
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: coordinate,
                            content,
                            actor: req.auth,
                            current: {
                                moduleName: "maven",
                                repositoryName,
                            },
                            breadcrumbs: [
                                {
                                    label: "Maven",
                                    url: "/maven-ui",
                                },
                                {
                                    label: repositoryName,
                                    url: `/maven-ui?repository=${encodeURIComponent(repositoryName)}`,
                                },
                                {label: coordinate},
                            ],
                        }),
                    );
                }
            }
        }
        catch {
            res.status(500).send("Unable to read this Maven package.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep basic installation help beside the package pages; publishing remains an explicit transaction.
    private async guide(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
        try {
            // only these checked-in guides are exposed; request paths never become filesystem paths.
            const documents: Map<string, string> = new Map([
                ["upload", "packrat-maven-upload-guide.md"],
                ["transactions", "development/transactions.md"],
            ]);
            const document: string | undefined = documents.get(routeParams.routeParam(req, "document") || "upload");
            if (document) {
                const markdown: string = await fs.readFile(path.join(this.docsRoot, document), "utf8");
                if (req.query.format === "markdown") {
                    res.type("text/markdown").send(markdown);
                }
                else {
                    // this Markdown is trusted project documentation, never uploaded package content.
                    const rendered: string = marked.parse(markdown, {async: false})
                        .replace(/href="(?:development\/)?transactions\.md"/g, 'href="/maven-ui/how-to-use/transactions"');
                    const content: string = this.guideTemplate.render({guideHtml: rendered});
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: "Maven guide",
                            content,
                            actor: req.auth,
                            current: {moduleName: "maven"},
                            breadcrumbs: [
                                {
                                    label: "Maven",
                                    url: "/maven-ui",
                                },
                                {label: "Guide"},
                            ],
                        }),
                    );
                }
            }
            else {
                res.status(404).send("Guide not found.");
            }
        }
        catch (error: unknown) {
            next(error);
        }
    }
}
