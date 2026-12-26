// browser pages for the OCI registry: searchable repositories, consolidated tagged image versions, immutable manifests,
// and pull instructions.

import * as express from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {AuditService} from "@/core/audit/audit-service";
import type {Actor} from "@/core/auth/actor";
import type {AuthorizationPolicy} from "@/core/auth/authorization-policy";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {AuthController} from "@/http/auth/auth-controller";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as provenanceViewModule from "@/http/pages/provenance-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";
import type {RepositoryIndexView} from "@/http/pages/repository-index-page";
import * as timeViewModule from "@/http/pages/time-view";
import type {TimeView} from "@/http/pages/time-view";
import * as routeParams from "@/http/route-params";
import {OciDeletionService} from "@/modules/oci/oci-deletion-service";
import type {OciDeletionReport} from "@/modules/oci/oci-deletion-service";
import {OciError} from "@/modules/oci/oci-error";
import {OciModule} from "@/modules/oci/oci-module";
import {OciRepository} from "@/modules/oci/persistence/oci-repository";
import type {OciCatalogTag, OciManifestMetadata, OciRepositoryDetails} from "@/modules/oci/persistence/oci-repository";
import type {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";

// =====================================================================================================================
type OciSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one clickable tag pill rendered inside a consolidated image version row, repository list row, or header.
type OciTagPillView = {
    name: string;
    url: string;
    isLatestTag: boolean;
    isShaTag: boolean;
    isSelected: boolean;
};

// =====================================================================================================================
// one consolidated tagged image version: a single manifest digest together with every active tag pointing to it.
type OciTaggedVersion = {
    manifest: OciManifestEntity;
    tags: OciCatalogTag[];
    primaryTag: OciCatalogTag;
    hasLatestTag: boolean;
    updatedAt: Date;
};

// =====================================================================================================================
type OciRepositoryRowView = {
    repositoryName: string;
    url: string;
    description: string | null;
    provenance: ProvenanceView;
    tagSummary: string;
    manifestSummary: string;
    downloadCount: string;
    updated: TimeView | null;
    latestTagPills: OciTagPillView[];
    extraTagCount: number;
    hasExtraTags: boolean;
    pullCommand: string;
};

// =====================================================================================================================
type OciIndexView = {
    dockerLoginCommand: string;
    pushSetupSnippet: string;
    query: string;
    hasQuery: boolean;
    repositoryCount: number;
    repositoryWord: string;
    sortOptions: OciSortOptionView[];
    repositories: OciRepositoryRowView[];
    notice: string | null;
    error: string | null;
};

// =====================================================================================================================
type OciIndexData = {
    repositories: OciRepositoryDetails[];
    counts: RepositoryVersionDownloads[];
};

// =====================================================================================================================
type OciRepositoryData = {
    repository: OciRepositoryDetails | null;
    counts: PackageVersionDownloads[];
};

// =====================================================================================================================
type OciReferenceOptionView = {
    label: string;
    url: string;
    isCurrent: boolean;
};

// =====================================================================================================================
type OciTaggedVersionRowView = {
    tags: OciTagPillView[];
    digest: string;
    shortDigest: string;
    digestUrl: string;
    size: string;
    downloadCount: string;
    updated: TimeView | null;
    provenance: ProvenanceView;
    isCurrent: boolean;
};

// =====================================================================================================================
type OciManifestRowView = {
    digest: string;
    shortDigest: string;
    url: string;
    tags: OciTagPillView[];
    mediaType: string;
    size: string;
    downloadCount: string;
    published: TimeView | null;
    isCurrent: boolean;
};

// =====================================================================================================================
type OciAnnotationRowView = {
    name: string;
    value: string;
};

// =====================================================================================================================
type OciDeletionView = {
    deleteUrl: string;
    repositoryName: string;
    csrfToken: string;
};

// =====================================================================================================================
type OciDeleteApiResponseJsonType = {
    status: "deleted";
    repositoryName: string;
    deletedTagCount: number;
    deletedManifestCount: number;
    deletedBlobCount: number;
};

// =====================================================================================================================
type OciRepositoryView = {
    repositoryName: string;
    reference: string;
    shortReference: string;
    siblingTags: OciTagPillView[];
    hasSiblingTags: boolean;
    description: string | null;
    totalDownloads: string;
    versionDownloads: string;
    updated: TimeView | null;
    size: string;
    referenceOptions: OciReferenceOptionView[];
    hasReferences: boolean;
    isTagsDefault: boolean;
    isManifestsDefault: boolean;
    taggedVersions: OciTaggedVersionRowView[];
    taggedVersionCount: number;
    manifests: OciManifestRowView[];
    annotations: OciAnnotationRowView[];
    annotationCount: number;
    pullByTag: string | null;
    pullByDigest: string;
    mediaType: string;
    artifactType: string | null;
    provenance: ProvenanceView;
    tagCount: number;
    manifestCount: number;
    notice: string | null;
    error: string | null;
    deletion: OciDeletionView | null;
};

// =====================================================================================================================
type OciSortableRepository = {
    repository: OciRepositoryDetails;
    taggedVersions: OciTaggedVersion[];
    currentVersion: OciTaggedVersion | null;
    updatedAt: Date;
    totalDownloads: number;
};

// =====================================================================================================================
export class OciPageController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // maximum number of tag pills shown inline for one repository on the /oci-ui overview table.
    private static readonly MAX_INDEX_TAG_PILLS: number = 3;

    // matches raw git-commit tags emitted by docker/metadata-action type=sha (such as "sha-96a97eb").
    private static readonly SHA_TAG_REGEXP: RegExp = /^sha-[0-9a-f]{7,64}$/i;

    // matches floating major or major.minor series aliases (such as "1" or "0.1") as opposed to full 3-part versions.
    private static readonly SERIES_TAG_REGEXP: RegExp = /^v?\d+(?:\.\d+)?$/i;

    // common floating branch or channel names that are secondary to immutable release/build version tags.
    private static readonly FLOATING_CHANNEL_TAGS: ReadonlySet<string> = new Set([
        "main",
        "master",
        "develop",
        "dev",
        "trunk",
        "head",
        "edge",
        "nightly",
        "canary",
    ]);

    // user-readable explanations shown in browser banners when OCI repository deletion is refused.
    private static readonly DELETION_ERROR_MESSAGES: ReadonlyMap<string, string> = new Map([
        ["oci_repository_has_downloads", "An OCI repository with recorded pulls cannot be deleted."],
        ["oci_repository_not_found", "The OCI repository is no longer published."],
        ["invalid_oci_repository_name", "The OCI repository name is invalid."],
    ]);

    // -----------------------------------------------------------------------------------------------------------------
    // whether an authenticated actor may delete repositoryName: a signed-in administrator or an API key allowed to
    // publish to /oci/main/<repositoryName>.
    private static canDeleteRepository(actor: Actor, repositoryName: string): boolean {
        const isAdministrator: boolean = actor.kind === "session_user" && actor.isAdmin;
        const isPublisher: boolean = actor.canWrite(OciModule.mount.resolve(repositoryName));
        const result: boolean = isAdministrator || isPublisher;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a tag name is a raw commit-hash tag such as "sha-96a97eb".
    private static isShaTag(tagName: string): boolean {
        const result: boolean = OciPageController.SHA_TAG_REGEXP.test(tagName);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a tag name is a floating branch, channel, or major/minor series alias rather than a concrete build tag.
    private static isFloatingAliasTag(tagName: string): boolean {
        const lower: string = tagName.toLowerCase();
        const isChannel: boolean = OciPageController.FLOATING_CHANNEL_TAGS.has(lower);
        const isSeries: boolean = OciPageController.SERIES_TAG_REGEXP.test(tagName);
        const result: boolean = isChannel || isSeries;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // display rank for ordering tag pills left-to-right on a consolidated image version row:
    // 0 = literal "latest" badge first, 1 = concrete version/release tags, 2 = branch/series aliases, 3 = sha-* tags.
    private static tagDisplayRank(tagName: string): number {
        let result: number;
        if (tagName === "latest") {
            result = 0;
        }
        else if (OciPageController.isShaTag(tagName)) {
            result = 3;
        }
        else if (OciPageController.isFloatingAliasTag(tagName)) {
            result = 2;
        }
        else {
            result = 1;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // pull-preference rank when choosing the default selected tag or Copy Pull command for an image version:
    // prefers concrete version tags (e.g. "0.1.0-69-96a97eb" or "stable") over "latest", branch names, and "sha-*".
    private static tagPrimaryRank(tagName: string): number {
        let result: number;
        if (tagName === "latest") {
            result = 1;
        }
        else if (OciPageController.isShaTag(tagName)) {
            result = 3;
        }
        else if (OciPageController.isFloatingAliasTag(tagName)) {
            result = 2;
        }
        else {
            result = 0;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // orders tags left-to-right for pill rendering on one manifest version.
    private static compareDisplayTags(left: OciCatalogTag, right: OciCatalogTag): number {
        const rankDifference: number =
            OciPageController.tagDisplayRank(left.name) - OciPageController.tagDisplayRank(right.name);
        let result: number;
        if (rankDifference !== 0) {
            result = rankDifference;
        }
        else {
            result = right.name.localeCompare(left.name, "en", {numeric: true});
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // orders tags by suitability as the primary pull/header reference for one manifest version.
    private static comparePrimaryTags(left: OciCatalogTag, right: OciCatalogTag): number {
        const rankDifference: number =
            OciPageController.tagPrimaryRank(left.name) - OciPageController.tagPrimaryRank(right.name);
        let result: number;
        if (rankDifference !== 0) {
            result = rankDifference;
        }
        else {
            result = right.name.localeCompare(left.name, "en", {numeric: true});
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // consolidates a repository's active tags by manifest digest into one OciTaggedVersion per tagged image, ordered
    // newest-first.
    private static groupTaggedVersions(repository: OciRepositoryDetails): OciTaggedVersion[] {
        const tagsByDigest: Map<string, OciCatalogTag[]> = new Map();
        for (const tag of repository.tags) {
            const existing: OciCatalogTag[] | undefined = tagsByDigest.get(tag.manifest.digest);
            if (existing === undefined) {
                tagsByDigest.set(tag.manifest.digest, [tag]);
            }
            else {
                existing.push(tag);
            }
        }
        const versions: OciTaggedVersion[] = [];
        for (const groupTags of tagsByDigest.values()) {
            const orderedTags: OciCatalogTag[] = groupTags.slice().sort(OciPageController.compareDisplayTags);
            const primaryCandidates: OciCatalogTag[] = groupTags.slice().sort(OciPageController.comparePrimaryTags);
            const primaryTag: OciCatalogTag = primaryCandidates[0];
            const manifest: OciManifestEntity = primaryTag.manifest;
            let newestTimestampMs: number = manifest.createdAt.getTime();
            let hasLatestTag: boolean = false;
            for (const tag of orderedTags) {
                if (tag.name === "latest") {
                    hasLatestTag = true;
                }
                const tagUpdatedMs: number = tag.updatedAt.getTime();
                if (tagUpdatedMs > newestTimestampMs) {
                    newestTimestampMs = tagUpdatedMs;
                }
            }
            versions.push({
                manifest,
                tags: orderedTags,
                primaryTag,
                hasLatestTag,
                updatedAt: new Date(newestTimestampMs),
            });
        }
        versions.sort((left, right) => {
            const timeDiff: number = right.updatedAt.getTime() - left.updatedAt.getTime();
            let comparison: number;
            if (timeDiff !== 0) {
                comparison = timeDiff;
            }
            else if (left.hasLatestTag !== right.hasLatestTag) {
                comparison = left.hasLatestTag ? -1 : 1;
            }
            else {
                const createdDiff: number = right.manifest.createdAt.getTime() - left.manifest.createdAt.getTime();
                if (createdDiff !== 0) {
                    comparison = createdDiff;
                }
                else {
                    comparison = right.primaryTag.name.localeCompare(left.primaryTag.name, "en", {numeric: true});
                }
            }
            return comparison;
        });
        return versions;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // selects a repository's current tagged version: prefers the version carrying the literal "latest" tag when one
    // exists, and otherwise falls back to the most recently updated tagged version.
    private static selectCurrentVersion(taggedVersions: OciTaggedVersion[]): OciTaggedVersion | null {
        const explicitLatest: OciTaggedVersion | undefined = taggedVersions.find((version) => version.hasLatestTag);
        const result: OciTaggedVersion | null = explicitLatest ?? taggedVersions[0] ?? null;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds a clickable OciTagPillView linking to ?reference=<tag>.
    private static toTagPillView(
        repositoryName: string,
        tagName: string,
        selectedTagName: string | null,
    ): OciTagPillView {
        const repositoryPath: string = OciPageController.repositoryUrl(repositoryName);
        const result: OciTagPillView = {
            name: tagName,
            url: `${repositoryPath}?reference=${encodeURIComponent(tagName)}`,
            isLatestTag: tagName === "latest",
            isShaTag: OciPageController.isShaTag(tagName),
            isSelected: selectedTagName === tagName,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // computes total pulls per manifest digest across all tags and direct-digest pulls of a repository.
    private static downloadsByManifestDigest(
        counts: PackageVersionDownloads[],
        tags: OciCatalogTag[],
    ): Map<string, number> {
        const result: Map<string, number> = new Map();
        const digestByTagName: Map<string, string> = new Map(tags.map((tag) => [tag.name, tag.manifest.digest]));
        for (const entry of counts) {
            if (entry.files.length > 0) {
                for (const file of entry.files) {
                    const previous: number = result.get(file.fileName) ?? 0;
                    result.set(file.fileName, previous + file.downloadCount);
                }
            }
            else {
                const mappedDigest: string | undefined = entry.version.startsWith("sha256:")
                    ? entry.version
                    : digestByTagName.get(entry.version);
                if (mappedDigest !== undefined) {
                    const previous: number = result.get(mappedDigest) ?? 0;
                    result.set(mappedDigest, previous + entry.downloadCount);
                }
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static formatSize(size: number): string {
        let result: string;
        if (size < 1024) {
            result = `${size} bytes`;
        }
        else if (size < 1024 * 1024) {
            result = `${(size / 1024).toFixed(1)} KB`;
        }
        else if (size < 1024 * 1024 * 1024) {
            result = `${(size / (1024 * 1024)).toFixed(1)} MB`;
        }
        else {
            result = `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static repositoryUrl(repositoryName: string): string {
        const result: string = `/oci-ui/repository/${encodeURIComponent(repositoryName)}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static annotationRows(manifest: OciManifestEntity): OciAnnotationRowView[] {
        const entries: Array<[string, string]> = Object.entries(manifest.annotations());
        const sortedEntries: Array<[string, string]> = entries.sort(([left], [right]) => left.localeCompare(right));
        const result: OciAnnotationRowView[] = sortedEntries.map(([name, value]) => ({
            name,
            value,
        }));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static shortDigest(digest: string): string {
        const result: string = `${digest.slice(0, 19)}…`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static countLabel(count: number, singular: string): string {
        const suffix: string = count === 1 ? "" : "s";
        const result: string = `${count} ${singular}${suffix}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private static sortOptions(query: string, activeSort: string): OciSortOptionView[] {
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
                label: "Pulls",
            },
        ];
        const result: OciSortOptionView[] = definitions.map((definition) => {
            const params: URLSearchParams = new URLSearchParams();
            if (query.length > 0) {
                params.set("q", query);
            }
            if (definition.key !== "updated") {
                params.set("sort", definition.key);
            }
            const queryString: string = params.toString();
            const option: OciSortOptionView = {
                label: definition.label,
                url: queryString.length > 0 ? `/oci-ui?${queryString}` : "/oci-ui",
                isActive: activeSort === definition.key,
            };
            return option;
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // stored OCI tags, manifests and blobs.
    private readonly ociRepository: OciRepository;
    // shared browser-session and API-key access checks.
    private readonly authController: AuthController;
    // decides which browser actors may see administrator controls.
    private readonly authorizationPolicy: AuthorizationPolicy;
    // records OCI repository deletions and refusals in the audit log.
    private readonly auditService: AuditService;
    // renders content templates inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // searchable repository listing.
    private readonly indexTemplate: PageTemplate<OciIndexView>;
    // one repository's tags, manifests and pull instructions.
    private readonly repositoryTemplate: PageTemplate<OciRepositoryView>;
    // the module's fixed repository entry.
    private readonly repositoriesTemplate: PageTemplate<RepositoryIndexView>;
    // download totals shown on both pages.
    private readonly downloadStats: DownloadStats;
    // safety-checked soft-deletion of OCI repository pointer records.
    private readonly ociDeletionService: OciDeletionService;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        ociRepository: OciRepository,
        authController: AuthController,
        authorizationPolicy: AuthorizationPolicy,
        auditService: AuditService,
        pageRenderer: PageRenderer,
        downloadStats: DownloadStats,
    ) {
        this.ociRepository = ociRepository;
        this.authController = authController;
        this.authorizationPolicy = authorizationPolicy;
        this.auditService = auditService;
        this.pageRenderer = pageRenderer;
        this.indexTemplate = pageRenderer.template<OciIndexView>("oci/index.html");
        this.repositoryTemplate = pageRenderer.template<OciRepositoryView>("oci/repository.html");
        this.repositoriesTemplate = pageRenderer.template<RepositoryIndexView>("repositories.html");
        this.downloadStats = downloadStats;
        this.ociDeletionService = new OciDeletionService();
    }

    // -----------------------------------------------------------------------------------------------------------------
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const browser: express.RequestHandler = this.authController.requireBrowserUser.bind(this.authController);
        const administrator: express.RequestHandler = this.authController.requireAdminBrowserUser.bind(
            this.authController,
        );
        const machine: express.RequestHandler = this.authController.requirePackageActor.bind(this.authController);
        result.delete(
            ["/api/oci/repositories", "/api/oci/repositories/*repositoryName"],
            machine,
            this.deleteApiRepository.bind(this),
        );
        result.use("/oci-ui", browser);
        result.use("/oci-ui", (_req, res, next) => {
            res.set("Cache-Control", "private, no-store");
            next();
        });
        result.get("/oci-ui", this.index.bind(this));
        result.get("/oci-ui/repositories", this.repositoriesPage.bind(this));
        result.post(
            "/oci-ui/repository/:repositoryName/delete",
            administrator,
            this.deleteBrowserRepository.bind(this),
        );
        result.get("/oci-ui/repository/:repositoryName", this.repository.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async index(req: express.Request, res: express.Response): Promise<void> {
        try {
            const query: string = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
            const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
            const activeSort: string =
                requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
            const data: OciIndexData = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.readIndex(entityManager),
            );
            const downloadsByRepository: Map<string, number> = new Map();
            for (const count of data.counts) {
                const previousCount: number = downloadsByRepository.get(count.packageName) ?? 0;
                downloadsByRepository.set(count.packageName, previousCount + count.downloadCount);
            }
            const normalizedQuery: string = query.toLowerCase();
            const matchingRepositories: OciRepositoryDetails[] = data.repositories.filter(
                (repository) => repository.repositoryName.toLowerCase().includes(normalizedQuery),
            );
            const sortable: OciSortableRepository[] = matchingRepositories.map((repository) => {
                const taggedVersions: OciTaggedVersion[] = OciPageController.groupTaggedVersions(repository);
                const currentVersion: OciTaggedVersion | null = OciPageController.selectCurrentVersion(taggedVersions);
                const newestTaggedVersion: OciTaggedVersion | undefined = taggedVersions[0];
                const latestManifest: OciManifestEntity | undefined =
                    repository.manifests[repository.manifests.length - 1];
                const updatedAt: Date =
                    newestTaggedVersion?.updatedAt ?? latestManifest?.createdAt ?? new Date(0);
                return {
                    repository,
                    taggedVersions,
                    currentVersion,
                    updatedAt,
                    totalDownloads: downloadsByRepository.get(repository.repositoryName) ?? 0,
                };
            });
            if (activeSort === "name") {
                sortable.sort((left, right) =>
                    left.repository.repositoryName.localeCompare(right.repository.repositoryName),
                );
            }
            else if (activeSort === "downloads") {
                sortable.sort((left, right) => right.totalDownloads - left.totalDownloads
                    || left.repository.repositoryName.localeCompare(right.repository.repositoryName));
            }
            else {
                sortable.sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime()
                    || left.repository.repositoryName.localeCompare(right.repository.repositoryName));
            }
            const registryHost: string = new URL(requestOrigin.originOf(req)).host;
            const repositories: OciRepositoryRowView[] = await Promise.all(
                sortable.map((entry) => this.repositoryRow(entry, registryHost)),
            );
            const dockerLoginCommand: string = `docker login ${registryHost}`;
            const pushSetupSnippet: string =
                `${dockerLoginCommand}\n`
                + `docker tag my-app:1.0.0 ${registryHost}/team/my-app:1.0.0\n`
                + `docker push ${registryHost}/team/my-app:1.0.0`;
            const content: string = this.indexTemplate.render({
                dockerLoginCommand,
                pushSetupSnippet,
                query,
                hasQuery: query.length > 0,
                repositoryCount: repositories.length,
                repositoryWord: repositories.length === 1 ? "repository" : "repositories",
                sortOptions: OciPageController.sortOptions(query, activeSort),
                repositories,
                notice: typeof req.query.notice === "string" ? req.query.notice : null,
                error: typeof req.query.error === "string" ? req.query.error : null,
            });
            res.type("html").send(
                this.pageRenderer.page({
                    title: "OCI repositories",
                    content,
                    actor: req.auth,
                    current: {
                        moduleName: OciModule.mount.moduleName,
                        repositoryName: OciModule.mount.repositoryName,
                    },
                    breadcrumbs: [{label: "OCI"}],
                }),
            );
        }
        catch (error: unknown) {
            console.error("Unable to read the OCI browser catalog", error);
            res.status(500).send("Unable to read OCI repositories.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async readIndex(entityManager: EntityManager): Promise<OciIndexData> {
        const result: OciIndexData = {
            repositories: await this.ociRepository.catalog(entityManager),
            counts: await this.repositoryCounts(entityManager),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async repositoryCounts(entityManager: EntityManager): Promise<RepositoryVersionDownloads[]> {
        let result: RepositoryVersionDownloads[];
        try {
            result = await this.downloadStats.countsForRepository(entityManager, OciModule.mount);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async repositoryRow(entry: OciSortableRepository, registryHost: string): Promise<OciRepositoryRowView> {
        const repository: OciRepositoryDetails = entry.repository;
        const currentVersion: OciTaggedVersion | null = entry.currentVersion;
        const latestManifest: OciManifestEntity | undefined = repository.manifests[repository.manifests.length - 1];
        const chosenManifest: OciManifestEntity | undefined = currentVersion?.manifest ?? latestManifest;
        let description: string | null = null;
        let provenance: ProvenanceView = provenanceViewModule.formatProvenance(null);
        if (chosenManifest !== undefined) {
            const metadata: OciManifestMetadata = await this.ociRepository.manifestMetadata(chosenManifest);
            description = metadata.description;
            provenance = provenanceViewModule.formatProvenance(metadata.source);
        }
        let pullTarget: string;
        if (currentVersion !== null) {
            pullTarget = `${registryHost}/${repository.repositoryName}:${currentVersion.primaryTag.name}`;
        }
        else {
            pullTarget = `${registryHost}/${repository.repositoryName}@${latestManifest?.digest ?? ""}`;
        }
        const currentTags: OciCatalogTag[] = currentVersion?.tags ?? [];
        const shownTags: OciCatalogTag[] = currentTags.slice(0, OciPageController.MAX_INDEX_TAG_PILLS);
        const latestTagPills: OciTagPillView[] = shownTags.map((tag) =>
            OciPageController.toTagPillView(repository.repositoryName, tag.name, null),
        );
        const extraTagCount: number = Math.max(0, currentTags.length - shownTags.length);
        const result: OciRepositoryRowView = {
            repositoryName: repository.repositoryName,
            url: OciPageController.repositoryUrl(repository.repositoryName),
            description,
            provenance,
            tagSummary: OciPageController.countLabel(repository.tags.length, "tag"),
            manifestSummary: OciPageController.countLabel(repository.manifests.length, "manifest"),
            downloadCount: entry.totalDownloads.toLocaleString("en-US"),
            updated: timeViewModule.formatTime(entry.updatedAt),
            latestTagPills,
            extraTagCount,
            hasExtraTags: extraTagCount > 0,
            pullCommand: `docker pull ${pullTarget}`,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    private repositoriesPage(req: express.Request, res: express.Response): void {
        const content: string = this.repositoriesTemplate.render({
            icon: "oci",
            label: "OCI",
            entries: [
                {
                    name: "main",
                    kind: "oci",
                    url: "/oci-ui",
                },
            ],
            createForm: null,
        });
        res.type("html").send(
            this.pageRenderer.page({
                title: "OCI repositories",
                content,
                actor: req.auth,
                current: {moduleName: OciModule.mount.moduleName},
                breadcrumbs: [{label: "OCI"}],
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async repository(req: express.Request, res: express.Response): Promise<void> {
        try {
            const repositoryName: string = OciRepository.requireRepositoryName(
                routeParams.routeParam(req, "repositoryName"),
            );
            const data: OciRepositoryData = await requestEntityManagers.entityManagerOf<EntityManager>(res)
                .transactional((entityManager: EntityManager) => this.readRepository(entityManager, repositoryName));
            if (data.repository === null) {
                res.status(404).send("OCI repository not found.");
            }
            else {
                const repository: OciRepositoryDetails = data.repository;
                const taggedVersions: OciTaggedVersion[] = OciPageController.groupTaggedVersions(repository);
                const currentVersion: OciTaggedVersion | null = OciPageController.selectCurrentVersion(taggedVersions);
                const latestManifest: OciManifestEntity | undefined =
                    repository.manifests[repository.manifests.length - 1];
                const requestedReference: string = typeof req.query.reference === "string" ? req.query.reference : "";
                const reference: string =
                    requestedReference || currentVersion?.primaryTag.name || latestManifest?.digest || "";
                const selectedTag: OciCatalogTag | null =
                    repository.tags.find((tag) => tag.name === reference) ?? null;
                const selectedManifest: OciManifestEntity | null = selectedTag?.manifest
                    ?? repository.manifests.find((manifest) => manifest.digest === reference)
                    ?? null;
                if (selectedManifest === null) {
                    res.status(404).send("OCI tag or manifest not found.");
                }
                else {
                    const registryHost: string = new URL(requestOrigin.originOf(req)).host;
                    const imageReference: string = `${registryHost}/${repositoryName}`;
                    const downloadsByDigest: Map<string, number> = OciPageController.downloadsByManifestDigest(
                        data.counts,
                        repository.tags,
                    );
                    const totalDownloads: number = data.counts.reduce((sum, count) => sum + count.downloadCount, 0);
                    const selectedTaggedVersion: OciTaggedVersion | null = taggedVersions.find(
                        (version) => version.manifest.digest === selectedManifest.digest,
                    ) ?? null;
                    const selectedDate: Date =
                        selectedTaggedVersion?.updatedAt ?? selectedTag?.updatedAt ?? selectedManifest.createdAt;
                    const manifestsByRecency: OciManifestEntity[] = repository.manifests.slice().reverse();
                    let pullByTag: string | null = null;
                    if (selectedTag !== null) {
                        pullByTag = `docker pull ${imageReference}:${selectedTag.name}`;
                    }
                    const selectedTagName: string | null = selectedTag?.name ?? null;
                    const siblingTags: OciTagPillView[] = (selectedTaggedVersion?.tags ?? [])
                        .filter((tag) => tag.name !== selectedTagName)
                        .map((tag) => OciPageController.toTagPillView(repositoryName, tag.name, selectedTagName));
                    const annotations: OciAnnotationRowView[] = OciPageController.annotationRows(selectedManifest);
                    const repositoryBaseUrl: string = OciPageController.repositoryUrl(repositoryName);
                    const tagOptions: OciReferenceOptionView[] = taggedVersions.flatMap((version) =>
                        version.tags.map((tag) => {
                            const hasLatestSibling: boolean = version.hasLatestTag && tag.name !== "latest";
                            const suffix: string = hasLatestSibling ? " (latest)" : "";
                            return {
                                label: `tag: ${tag.name}${suffix}`,
                                url: `${repositoryBaseUrl}?reference=${encodeURIComponent(tag.name)}`,
                                isCurrent: tag === selectedTag,
                            };
                        }),
                    );
                    const manifestOptions: OciReferenceOptionView[] = manifestsByRecency.map((manifest) => ({
                        label: `manifest: ${OciPageController.shortDigest(manifest.digest)}`,
                        url: `${repositoryBaseUrl}?reference=${encodeURIComponent(manifest.digest)}`,
                        isCurrent: selectedTag === null && manifest === selectedManifest,
                    }));
                    const referenceOptions: OciReferenceOptionView[] = [...tagOptions, ...manifestOptions];
                    const hasTags: boolean = taggedVersions.length > 0;
                    const fullReference: string = selectedTag?.name ?? selectedManifest.digest;
                    let shortReference: string;
                    if (selectedTag !== null) {
                        shortReference = selectedTag.name;
                    }
                    else {
                        shortReference = OciPageController.shortDigest(selectedManifest.digest);
                    }
                    let deletion: OciDeletionView | null = null;
                    if (this.authorizationPolicy.canViewAdministration(req.auth)) {
                        deletion = {
                            deleteUrl: `${repositoryBaseUrl}/delete`,
                            repositoryName,
                            csrfToken: req.loginSession?.csrfToken ?? "",
                        };
                    }
                    const versionByDigest: Map<string, OciTaggedVersion> = new Map(
                        taggedVersions.map((version) => [version.manifest.digest, version]),
                    );
                    const uniqueManifests: Map<string, OciManifestEntity> = new Map([
                        [selectedManifest.digest, selectedManifest],
                        ...taggedVersions.map(
                            (version): [string, OciManifestEntity] => [version.manifest.digest, version.manifest],
                        ),
                    ]);
                    const metadataEntries: Array<[string, OciManifestMetadata]> = await Promise.all(
                        [...uniqueManifests.entries()].map(
                            async ([digestKey, manifestItem]): Promise<[string, OciManifestMetadata]> => [
                                digestKey,
                                await this.ociRepository.manifestMetadata(manifestItem),
                            ],
                        ),
                    );
                    const metadataByDigest: Map<string, OciManifestMetadata> = new Map(metadataEntries);
                    const selectedMetadata: OciManifestMetadata = metadataByDigest.get(selectedManifest.digest)!;
                    const selectedManifestDownloads: number = downloadsByDigest.get(selectedManifest.digest) ?? 0;
                    const content: string = this.repositoryTemplate.render({
                        repositoryName,
                        reference: fullReference,
                        shortReference,
                        siblingTags,
                        hasSiblingTags: siblingTags.length > 0,
                        description: selectedMetadata.description,
                        totalDownloads: totalDownloads.toLocaleString("en-US"),
                        versionDownloads: selectedManifestDownloads.toLocaleString("en-US"),
                        updated: timeViewModule.formatTime(selectedDate),
                        size: OciPageController.formatSize(selectedManifest.size),
                        referenceOptions,
                        hasReferences: referenceOptions.length > 0,
                        isTagsDefault: hasTags,
                        isManifestsDefault: !hasTags,
                        taggedVersions: taggedVersions.map((version) => ({
                            tags: version.tags.map((tag) =>
                                OciPageController.toTagPillView(repositoryName, tag.name, selectedTagName),
                            ),
                            digest: version.manifest.digest,
                            shortDigest: OciPageController.shortDigest(version.manifest.digest),
                            digestUrl: `${repositoryBaseUrl}?reference=${encodeURIComponent(version.manifest.digest)}`,
                            size: OciPageController.formatSize(version.manifest.size),
                            downloadCount: (downloadsByDigest.get(version.manifest.digest) ?? 0).toLocaleString("en-US"),
                            updated: timeViewModule.formatTime(version.updatedAt),
                            provenance: provenanceViewModule.formatProvenance(
                                metadataByDigest.get(version.manifest.digest)?.source,
                            ),
                            isCurrent: version.manifest.digest === selectedManifest.digest,
                        })),
                        taggedVersionCount: taggedVersions.length,
                        manifests: manifestsByRecency.map((manifest) => {
                            const manifestTags: OciCatalogTag[] = versionByDigest.get(manifest.digest)?.tags ?? [];
                            return {
                                digest: manifest.digest,
                                shortDigest: OciPageController.shortDigest(manifest.digest),
                                url: `${repositoryBaseUrl}?reference=${encodeURIComponent(manifest.digest)}`,
                                tags: manifestTags.map((tag) =>
                                    OciPageController.toTagPillView(repositoryName, tag.name, selectedTagName),
                                ),
                                mediaType: manifest.mediaType,
                                size: OciPageController.formatSize(manifest.size),
                                downloadCount: (downloadsByDigest.get(manifest.digest) ?? 0).toLocaleString("en-US"),
                                published: timeViewModule.formatTime(manifest.createdAt),
                                isCurrent: manifest === selectedManifest,
                            };
                        }),
                        annotations,
                        annotationCount: annotations.length,
                        pullByTag,
                        pullByDigest: `docker pull ${imageReference}@${selectedManifest.digest}`,
                        mediaType: selectedManifest.mediaType,
                        artifactType: selectedManifest.artifactType,
                        provenance: provenanceViewModule.formatProvenance(selectedMetadata.source),
                        tagCount: repository.tags.length,
                        manifestCount: repository.manifests.length,
                        notice: typeof req.query.notice === "string" ? req.query.notice : null,
                        error: typeof req.query.error === "string" ? req.query.error : null,
                        deletion,
                    });
                    res.type("html").send(
                        this.pageRenderer.page({
                            title: repositoryName,
                            content,
                            actor: req.auth,
                            current: {
                                moduleName: OciModule.mount.moduleName,
                                repositoryName: OciModule.mount.repositoryName,
                            },
                            breadcrumbs: [
                                {
                                    label: "OCI",
                                    url: "/oci-ui",
                                },
                                {label: repositoryName},
                            ],
                        }),
                    );
                }
            }
        }
        catch (error: unknown) {
            if (error instanceof OciError) {
                res.status(error.status).send(error.message);
            }
            else {
                console.error("Unable to read the OCI browser repository", error);
                res.status(500).send("Unable to read this OCI repository.");
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    private async readRepository(entityManager: EntityManager, repositoryName: string): Promise<OciRepositoryData> {
        const repositories: OciRepositoryDetails[] = await this.ociRepository.catalog(entityManager, repositoryName);
        let counts: PackageVersionDownloads[];
        try {
            counts = await this.downloadStats.countsForPackage(entityManager, OciModule.mount, repositoryName);
        }
        catch {
            counts = [];
        }
        const result: OciRepositoryData = {
            repository: repositories[0] ?? null,
            counts,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // soft-deletes an unused OCI repository from the administrator browser page and redirects with a status banner.
    private async deleteBrowserRepository(
        req: express.Request,
        res: express.Response,
        next: express.NextFunction,
    ): Promise<void> {
        const rawRepositoryName: string = routeParams.routeParam(req, "repositoryName");
        try {
            const report: OciDeletionReport = await requestEntityManagers.entityManagerOf<EntityManager>(res)
                .transactional((entityManager: EntityManager) =>
                    this.ociDeletionService.deleteRepository(entityManager, rawRepositoryName),
                );
            await this.removeCancelledUploadFiles(report.cancelledUploadIds);
            this.recordRepositoryDeleted(req, res, report, 303);
            const tagSummary: string = OciPageController.countLabel(report.deletedTagCount, "tag");
            const manifestSummary: string = OciPageController.countLabel(report.deletedManifestCount, "manifest");
            const notice: string =
                `Deleted OCI repository ${report.repositoryName} (${tagSummary}, ${manifestSummary}).`;
            res.redirect(303, `/oci-ui?notice=${encodeURIComponent(notice)}`);
        }
        catch (error: unknown) {
            const code: string = error instanceof Error ? error.message : "";
            const message: string | undefined = OciPageController.DELETION_ERROR_MESSAGES.get(code);
            if (message === undefined) {
                next(error);
            }
            else if (code === "oci_repository_has_downloads") {
                const repositoryUrl: string = OciPageController.repositoryUrl(rawRepositoryName);
                res.redirect(303, `${repositoryUrl}?error=${encodeURIComponent(message)}`);
            }
            else {
                res.redirect(303, `/oci-ui?error=${encodeURIComponent(message)}`);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves DELETE /api/oci/repositories/*repositoryName for administrators and scoped OCI publish API keys.
    private async deleteApiRepository(
        req: express.Request,
        res: express.Response,
        next: express.NextFunction,
    ): Promise<void> {
        res.set("Cache-Control", "private, no-store");
        const rawRepositoryName: string = routeParams.wildcardPath(req, "repositoryName");
        const actor: Actor = req.auth!;
        const isSessionUser: boolean = actor.kind === "session_user";
        const doesOriginMatch: boolean = req.get("Origin") === requestOrigin.originOf(req);
        const isCookieWithoutOrigin: boolean = isSessionUser && !doesOriginMatch;

        let validRepositoryName: string | null = null;
        try {
            validRepositoryName = OciRepository.requireRepositoryName(rawRepositoryName);
        }
        catch {
            validRepositoryName = null;
        }

        if (isCookieWithoutOrigin) {
            this.recordApiFailure(req, res, 403, "page_origin_required");
            res.status(403).json({error: "page_origin_required"});
        }
        else if (validRepositoryName === null) {
            this.recordApiFailure(req, res, 400, "invalid_oci_repository_name");
            res.status(400).json({error: "invalid_oci_repository_name"});
        }
        else if (!OciPageController.canDeleteRepository(actor, validRepositoryName)) {
            this.recordApiFailure(req, res, 403, "repository_delete_forbidden");
            res.status(403).json({error: "repository_delete_forbidden"});
        }
        else {
            try {
                const repositoryToDelete: string = validRepositoryName;
                const report: OciDeletionReport = await requestEntityManagers.entityManagerOf<EntityManager>(res)
                    .transactional((entityManager: EntityManager) =>
                        this.ociDeletionService.deleteRepository(entityManager, repositoryToDelete),
                    );
                await this.removeCancelledUploadFiles(report.cancelledUploadIds);
                this.recordRepositoryDeleted(req, res, report, 200);
                const body: OciDeleteApiResponseJsonType = {
                    status: "deleted",
                    repositoryName: report.repositoryName,
                    deletedTagCount: report.deletedTagCount,
                    deletedManifestCount: report.deletedManifestCount,
                    deletedBlobCount: report.deletedBlobCount,
                };
                res.status(200).json(body);
            }
            catch (error: unknown) {
                const code: string = error instanceof Error ? error.message : "";
                if (code === "oci_repository_not_found") {
                    this.recordApiFailure(req, res, 404, code);
                    res.status(404).json({error: code});
                }
                else if (code === "oci_repository_has_downloads") {
                    this.recordApiFailure(req, res, 409, code);
                    res.status(409).json({error: code});
                }
                else {
                    next(error);
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // removes temporary .part upload files after the database transaction that cancelled them has committed.
    private async removeCancelledUploadFiles(uploadIds: string[]): Promise<void> {
        for (const uploadId of uploadIds) {
            await this.ociRepository.removeUploadFile(uploadId);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // writes an OCI_REPOSITORY_DELETED audit event with counts of soft-deleted pointer rows.
    private recordRepositoryDeleted(
        req: express.Request,
        res: express.Response,
        report: OciDeletionReport,
        statusCode: number,
    ): void {
        this.auditService.record(
            new ExpressRequestFacts(req, res),
            {
                action: "OCI_REPOSITORY_DELETED",
                resourceType: "oci_repository",
                resourceId: report.repositoryName,
                statusCode,
                details: {
                    deletedTagCount: report.deletedTagCount,
                    deletedManifestCount: report.deletedManifestCount,
                    deletedBlobCount: report.deletedBlobCount,
                },
            },
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // writes an OCI_REQUEST_FAILED audit event when an API deletion request is rejected.
    private recordApiFailure(
        req: express.Request,
        res: express.Response,
        statusCode: number,
        errorCode: string,
    ): void {
        this.auditService.record(
            new ExpressRequestFacts(req, res),
            {
                action: "OCI_REQUEST_FAILED",
                resourceType: "oci_repository",
                statusCode,
                errorCode,
            },
        );
    }
}
