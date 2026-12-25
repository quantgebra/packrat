// this searches and groups stored NuGet packages. It prepares version lists and pages of search results without
// including HTTP-specific links or response handling.

import type {NugetPackage} from "@/modules/nuget/nuget-package";
import {NugetVersion} from "@/modules/nuget/nuget-version";
import type {NugetRepository} from "@/modules/nuget/persistence/nuget-repository";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import type {RepositoryVersionDownloads} from "@/core/stats/download-stats";
import type {EntityManager} from "@mikro-orm/sql";

// =====================================================================================================================
// a package search: the text to match and the page of results wanted.
export type NugetSearch = {
    // search or lookup values used to choose records.
    query: string;
    // number of matching results to skip before returning a page.
    skip: number;
    // maximum number of results requested for this page.
    take: number;
};

// =====================================================================================================================
// one package in search results: its latest version, every version, and their download counts.
export type NugetPackageSummary = {
    // the newest version of the package.
    latest: NugetPackage;
    // the package's published versions.
    versions: NugetPackage[];
    // download sum across all of the package's versions; zero when no counts were supplied.
    totalDownloads: number;
    // download sums keyed by version string; empty when no counts were supplied.
    versionDownloads: Map<string, number>;
};

// =====================================================================================================================
// one page of search results and how many packages matched in all.
export type NugetSearchPage = {
    // number of matching search results before pagination.
    totalHits: number;
    // package records or package names returned by the operation.
    packages: NugetPackageSummary[];
};

// =====================================================================================================================
// an autocomplete request: a search, narrowed to the versions of one package when it names one.
export type NugetAutocomplete = NugetSearch & {
    // package identifier supplied to catalog or download operations.
    packageId: string;
};

// =====================================================================================================================
// autocomplete results: matching package ids or versions, and how many matched in all.
export type NugetAutocompleteResult = {
    // number of matching search results before pagination.
    totalHits: number;
    // matching package IDs or versions found by the catalog.
    data: string[];
};

// =====================================================================================================================
// the versions of one package for its registration document, with the lowest and highest.
export type NugetRegistration = {
    // the package's published versions.
    versions: NugetPackage[];
    // lowest version included in this registration page.
    lower: string;
    // highest version included in this registration page.
    upper: string;
};

// =====================================================================================================================
// this searches and groups stored NuGet packages.
export class NugetCatalog {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the stored package archives the catalog searches.
    private readonly nugetRepository: NugetRepository;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(nugetRepository: NugetRepository) {
        this.nugetRepository = nugetRepository;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // filter packages, choose the latest matching version per package, and apply the requested page limits.
    // supplied repository counts attach download sums to each summary; without them the counts stay zero.
    async search(entityManager: EntityManager, options: NugetSearch, counts?: RepositoryVersionDownloads[]): Promise<NugetSearchPage> {
        const all: NugetPackage[] = await this.nugetRepository.list(entityManager);
        const query: string = options.query.toLowerCase();
        const matching: NugetPackage[] = query ? all.filter((pkg) => pkg.manifest.id.toLowerCase().includes(query)
            || Boolean(pkg.manifest.description?.toLowerCase().includes(query)) || Boolean(pkg.manifest.tags?.toLowerCase().includes(query))) : all;
        const grouped: Map<string, NugetPackage> = new Map();
        for (const pkg of matching) {
            const existing: NugetPackage | undefined = grouped.get(pkg.key);
            if (!existing || new NugetVersion(pkg.manifest.version).compare(new NugetVersion(existing.manifest.version)) > 0) {
                grouped.set(pkg.key, pkg);
            }
        }
        const downloadsByPackage: Map<string, Map<string, number>> = new Map();
        for (const count of counts ?? []) {
            let versions: Map<string, number> | undefined = downloadsByPackage.get(count.packageName.toLowerCase());
            if (versions === undefined) {
                versions = new Map();
                downloadsByPackage.set(count.packageName.toLowerCase(), versions);
            }
            versions.set(count.version, (versions.get(count.version) ?? 0) + count.downloadCount);
        }
        const unique: NugetPackage[] = Array.from(grouped.values());
        const result: NugetSearchPage = {
            totalHits: unique.length,
            packages: unique.slice(options.skip, options.skip + options.take).map((pkg) => {
                const versionDownloads: Map<string, number> = downloadsByPackage.get(pkg.manifest.id.toLowerCase()) ?? new Map();
                let totalDownloads: number = 0;
                for (const downloadCount of versionDownloads.values()) {
                    totalDownloads += downloadCount;
                }
                return {
                    latest: pkg,
                    versions: all.filter((version) => version.key === pkg.key),
                    totalDownloads,
                    versionDownloads,
                };
            }),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // return matching IDs or version labels for the package client's search input.
    async autocomplete(entityManager: EntityManager, options: NugetAutocomplete): Promise<NugetAutocompleteResult> {
        let result: NugetAutocompleteResult;
        const all: NugetPackage[] = await this.nugetRepository.list(entityManager);
        const query: string = options.query.toLowerCase();
        if (options.packageId) {
            const versions: NugetPackage[] = all.filter((pkg) => pkg.key === options.packageId.toLowerCase());
            result = {
                totalHits: versions.length,
                data: versions.map((pkg) => pkg.manifest.version),
            };
        } else {
            const matching: NugetPackage[] = query ? all.filter((pkg) => pkg.manifest.id.toLowerCase().includes(query)) : all;
            const ids: string[] = [...new Map(matching.map((pkg) => [pkg.key, pkg.manifest.id])).values()];
            result = {
                totalHits: ids.length,
                data: ids.slice(options.skip, options.skip + options.take),
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the catalog version record (publisher and build provenance) for one NuGet package version.
    async publishedVersion(
        entityManager: EntityManager,
        packageId: string,
        version: string,
    ): Promise<PublishedVersion | null> {
        const result: PublishedVersion | null = await this.nugetRepository.version(entityManager, packageId, version);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // collect the package's ordered versions and their lower and upper version bounds.
    async registration(entityManager: EntityManager, packageId: string): Promise<NugetRegistration | null> {
        const versions: NugetPackage[] = await this.nugetRepository.versions(entityManager, packageId);
        const result: NugetRegistration | null = versions.length ? {
            versions,
            lower: versions[0].manifest.version,
            upper: versions[versions.length - 1].manifest.version,
        } : null;
        return result;
    }
}
