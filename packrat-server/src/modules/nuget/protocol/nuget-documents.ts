// this builds the NuGet protocol documents sent to package clients. The wire types and the pure builders that shape
// catalog and package objects into service-index, search, and registration responses live here.

import type {NugetRegistration, NugetSearchPage} from "@/modules/nuget/nuget-catalog";
import type {NugetPackage} from "@/modules/nuget/nuget-package";

// =====================================================================================================================
// one resource listed in the service index: its URL, type, and description.
export type NugetServiceResource = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": string;
    // human-readable explanation included in this protocol resource entry.
    comment: string;
};

// =====================================================================================================================
// the NuGet v3 service index, which tells clients where each protocol resource is.
export type NugetServiceIndex = {
    // the protocol version of the service index.
    version: string;
    // the NuGet service endpoints advertised to package clients.
    resources: NugetServiceResource[];
};

// =====================================================================================================================
// one version of a package in a search result, with its download count.
export type NugetSearchVersion = {
    // the package version.
    version: string;
    // download events and totals attached to the package report.
    downloads: number;
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
};

// =====================================================================================================================
// the kind of a NuGet package, such as Dependency.
export type NugetPackageType = {
    // the package type name.
    name: string;
};

// =====================================================================================================================
// one package in a search response, as NuGet clients expect it.
export type NugetSearchPackage = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": "Package";
    // URL of the package's registration document.
    registration: string;
    // the package id.
    id: string;
    // the latest version of the package.
    version: string;
    // the package description.
    description: string;
    // short package description or compact report of related values.
    summary: string;
    // heading shown for this package or browser panel.
    title: string;
    // package author text stored in the NuGet manifest.
    authors: string[];
    // searchable package labels stored in the NuGet manifest.
    tags: string[];
    // the package's published versions.
    versions: NugetSearchVersion[];
    // total number of downloads reported for the package.
    totalDownloads: number;
    // whether the protocol response marks the package as verified.
    verified: boolean;
    // package type labels advertised by the NuGet response.
    packageTypes: NugetPackageType[];
};

// =====================================================================================================================
// the search response: one page of packages and how many matched in all.
export type NugetSearchJsonType = {
    // number of matching search results before pagination.
    totalHits: number;
    // package matches sent to the NuGet search caller.
    data: NugetSearchPackage[];
};

// =====================================================================================================================
// the autocomplete response: matching package ids or versions, and how many matched in all.
export type NugetAutocompleteJsonType = {
    // number of matching search results before pagination.
    totalHits: number;
    // matching package IDs or versions sent to the NuGet caller.
    data: string[];
};

// =====================================================================================================================
// one dependency of a package: the package id and the version range it accepts.
export type NugetDependencyJsonType = {
    // package identifier supplied to catalog or download operations.
    id: string;
    // version range declared for the dependency.
    range: string;
};

// =====================================================================================================================
// the dependencies a package declares for one target framework.
export type NugetDependencyGroupJsonType = {
    // target framework moniker of the group, when the Nuspec declares one.
    targetFramework?: string;
    // dependencies declared inside this group.
    dependencies: NugetDependencyJsonType[];
};

// =====================================================================================================================
// the catalog entry of one package version: its Nuspec fields as the registration document shows them.
export type NugetCatalogEntry = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": "PackageDetails";
    // the package id.
    id: string;
    // the package version.
    version: string;
    // package author text stored in the NuGet manifest.
    authors: string;
    // the package description.
    description: string;
    // short package description or compact report of related values.
    summary: string;
    // heading shown for this package or browser panel.
    title: string;
    // searchable package labels stored in the NuGet manifest.
    tags: string[];
    // publication time included in the NuGet protocol document.
    published: string;
    // the URL from which the package archive can be downloaded.
    packageContent: string;
    // whether the package version is included in normal NuGet discovery.
    listed: boolean;
    // whether NuGet clients are asked to show a license acceptance step.
    requireLicenseAcceptance: boolean;
    // dependencies grouped by target framework in the NuGet protocol response.
    dependencyGroups: NugetDependencyGroupJsonType[];
    // notes about the package release, often containing its source commit.
    releaseNotes: string;
};

// =====================================================================================================================
// one version in a registration page, with where to download it.
export type NugetRegistrationItem = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": string | string[];
    // package-version details embedded in a NuGet registration document.
    catalogEntry: NugetCatalogEntry;
    // the URL from which the package archive can be downloaded.
    packageContent: string;
    // URL of the package's registration document.
    registration: string;
};

// =====================================================================================================================
// one page of a registration document: a range of versions, lowest to highest.
export type NugetRegistrationPage = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": "catalog:CatalogPage";
    // number of items represented by this field.
    count: number;
    // records or links included in this collection.
    items: NugetRegistrationItem[];
    // lowest version included in this registration page.
    lower: string;
    // highest version included in this registration page.
    upper: string;
    // parent domain object that owns this package in the Maven hierarchy.
    parent: string;
};

// =====================================================================================================================
// the registration document of a package, which lists its versions in pages.
export type NugetRegistrationRoot = {
    // the NuGet protocol URL that identifies this document or resource.
    "@id": string;
    // the NuGet protocol type label used by package clients.
    "@type": string[];
    // number of items represented by this field.
    count: number;
    // records or links included in this collection.
    items: NugetRegistrationPage[];
};

// =====================================================================================================================
// the flat-container version list of a package.
export type NugetVersionsJsonType = {
    // the package's published versions.
    versions: string[];
};

// =====================================================================================================================
// what building registration documents needs: the server's base URL and the package id.
export type NugetRegistrationLocation = {
    // base server address added to relative API paths.
    baseUrl: string;
    // package identifier supplied to catalog or download operations.
    packageId: string;
};

// =====================================================================================================================
// build the NuGet discovery document that tells package clients where each API is available. Only transactional service
// indexes advertise a PackagePublish/2.0.0 resource; the canonical /nuget/main feed is read-only.
export function buildServiceIndex(baseUrl: string, publishUrl?: string): NugetServiceIndex {
    const readResources: NugetServiceResource[] = [
        {
            "@id": `${baseUrl}/v3-flatcontainer/`,
            "@type": "PackageBaseAddress/3.0.0",
            comment: "Base URL of package content",
        },
        {
            "@id": `${baseUrl}/v3/query`,
            "@type": "SearchQueryService",
            comment: "Search packages by keyword",
        },
        {
            "@id": `${baseUrl}/v3/query`,
            "@type": "SearchQueryService/3.0.0-beta",
            comment: "Search packages by keyword",
        },
        {
            "@id": `${baseUrl}/v3/query`,
            "@type": "SearchQueryService/3.0.0-rc",
            comment: "Search packages by keyword",
        },
        {
            "@id": `${baseUrl}/v3/registration/`,
            "@type": "RegistrationsBaseUrl",
            comment: "Package metadata",
        },
        {
            "@id": `${baseUrl}/v3/registration/`,
            "@type": "RegistrationsBaseUrl/3.0.0-beta",
            comment: "Package metadata",
        },
        {
            "@id": `${baseUrl}/v3/registration/`,
            "@type": "RegistrationsBaseUrl/3.0.0-rc",
            comment: "Package metadata",
        },
        {
            "@id": `${baseUrl}/v3/autocomplete`,
            "@type": "SearchAutocompleteService",
            comment: "Autocomplete package IDs",
        },
        {
            "@id": `${baseUrl}/v3/autocomplete`,
            "@type": "SearchAutocompleteService/3.0.0-beta",
            comment: "Autocomplete package IDs",
        },
    ];
    const resources: NugetServiceResource[] = publishUrl !== undefined
        ? [
            {
                "@id": publishUrl,
                "@type": "PackagePublish/2.0.0",
                comment: "Stage packages in this transaction",
            },
            ...readResources,
        ]
        : readResources;
    const result: NugetServiceIndex = {
        version: "3.0.0",
        resources,
    };
    return result;
}

// =====================================================================================================================
// shape a page of catalog search results as the NuGet search response document.
export function buildSearchResponse(baseUrl: string, page: NugetSearchPage): NugetSearchJsonType {
    const data: NugetSearchPackage[] = page.packages.map((summary) => {
        const nugetPackage: NugetPackage = summary.latest;
        const allVersions: NugetPackage[] = summary.versions;
        const result: NugetSearchPackage = {
            "@id": `${baseUrl}/v3/registration/${nugetPackage.key}/index.json`,
            "@type": "Package",
            registration: `${baseUrl}/v3/registration/${nugetPackage.key}/index.json`,
            id: nugetPackage.manifest.id,
            version: nugetPackage.manifest.version,
            description: manifestDescription(nugetPackage),
            summary: manifestSummary(nugetPackage),
            title: nugetPackage.manifest.id,
            authors: manifestAuthorList(nugetPackage),
            tags: manifestTags(nugetPackage),
            versions: allVersions.map((versionPackage) => ({
                version: versionPackage.manifest.version,
                downloads: summary.versionDownloads.get(versionPackage.manifest.version) ?? 0,
                "@id": `${baseUrl}/v3/registration/${nugetPackage.key}/${versionPackage.versionKey}.json`,
            })),
            totalDownloads: summary.totalDownloads,
            verified: false,
            packageTypes: [{name: "Dependency"}],
        };
        return result;
    });
    const result: NugetSearchJsonType = {
        totalHits: page.totalHits,
        data,
    };
    return result;
}

// =====================================================================================================================
// format one package version as a NuGet registration entry with its download and metadata links.
export function buildRegistrationItem(context: NugetRegistrationLocation, nugetPackage: NugetPackage, itemType: string | string[]): NugetRegistrationItem {
    const itemUrl: string = `${context.baseUrl}/v3/registration/${nugetPackage.key}/${nugetPackage.versionKey}.json`;
    const packageContent: string = `${context.baseUrl}/v3-flatcontainer/${nugetPackage.archivePath}`;
    const catalogEntry: NugetCatalogEntry = {
        "@id": itemUrl,
        "@type": "PackageDetails",
        id: nugetPackage.manifest.id,
        version: nugetPackage.manifest.version,
        authors: manifestAuthors(nugetPackage),
        description: manifestDescription(nugetPackage),
        summary: manifestSummary(nugetPackage),
        title: nugetPackage.manifest.id,
        tags: manifestTags(nugetPackage),
        published: nugetPackage.publishedAt,
        packageContent,
        listed: true,
        requireLicenseAcceptance: false,
        dependencyGroups: nugetPackage.manifest.dependencyGroups.map((group) => ({
            ...(group.targetFramework ? {targetFramework: group.targetFramework} : {}),
            dependencies: group.dependencies.map((dependency) => ({
                id: dependency.id,
                range: dependency.version ?? "",
            })),
        })),
        releaseNotes: nugetPackage.manifest.releaseNotes || "",
    };
    const result: NugetRegistrationItem = {
        "@id": itemUrl,
        "@type": itemType,
        catalogEntry,
        packageContent,
        registration: `${context.baseUrl}/v3/registration/${context.packageId}/index.json`,
    };
    return result;
}

// =====================================================================================================================
// assemble the registration index document for all versions of the requested NuGet package.
export function buildRegistrationRoot(context: NugetRegistrationLocation, registration: NugetRegistration): NugetRegistrationRoot {
    const matchingPackages: NugetPackage[] = registration.versions;
    const items: NugetRegistrationItem[] = matchingPackages
        .map((pkg) => buildRegistrationItem(context, pkg, "Package"));
    const rootUrl: string = `${context.baseUrl}/v3/registration/${context.packageId}/index.json`;
    const page: NugetRegistrationPage = {
        "@id": `${rootUrl}#page/0`,
        "@type": "catalog:CatalogPage",
        count: matchingPackages.length,
        items,
        lower: registration.lower,
        upper: registration.upper,
        parent: rootUrl,
    };
    const result: NugetRegistrationRoot = {
        "@id": rootUrl,
        "@type": ["catalog:CatalogRoot", "PackageRegistration", "catalog:Permalink"],
        count: 1,
        items: [page],
    };
    return result;
}

// =====================================================================================================================
// read the package description with the protocol's empty-string fallback.
function manifestDescription(nugetPackage: NugetPackage): string {
    return nugetPackage.manifest.description || "";
}

// =====================================================================================================================
// read the package summary, falling back to the description and then an empty string.
function manifestSummary(nugetPackage: NugetPackage): string {
    return nugetPackage.manifest.summary || nugetPackage.manifest.description || "";
}

// =====================================================================================================================
// read the package author text with the protocol's fallback author name.
function manifestAuthors(nugetPackage: NugetPackage): string {
    return nugetPackage.manifest.authors || "Unknown";
}

// =====================================================================================================================
// split the package author text into the list form used by the search response.
function manifestAuthorList(nugetPackage: NugetPackage): string[] {
    return manifestAuthors(nugetPackage).split(",").map((author) => author.trim());
}

// =====================================================================================================================
// split the package tag text into the list form used by the protocol documents.
function manifestTags(nugetPackage: NugetPackage): string[] {
    return nugetPackage.manifest.tags ? nugetPackage.manifest.tags.split(" ") : [];
}
