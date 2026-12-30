// this describes what the Maven page templates in views/maven are filled from. Templates only interpolate escaped
// values and iterate prepared lists; every decision about what appears is made by MavenPageController.

import type {DependencyDossierView} from "@/http/pages/dependency-view";
import type {PaginationView} from "@/http/pages/pagination-view";
import type {ProvenanceView} from "@/http/pages/provenance-view";

// =====================================================================================================================
// one repository tab shown at the top of the Maven package listing.
export type MavenRepositoryTabView = {
    name: string;
    url: string;
    isCurrent: boolean;
};

// =====================================================================================================================
// one sort option in the Maven index toolbar.
export type MavenSortOptionView = {
    label: string;
    url: string;
    isActive: boolean;
};

// =====================================================================================================================
// one package row on the index page: links to the Level 2 package overview and the Level 3 latest release.
export type MavenIndexPackageView = {
    url: string;
    latestVersionUrl: string;
    coordinate: string;
    description: string | null;
    downloadCount: string;
    published: string;
    createdBy: string;
    version: string;
    dependencySnippet: string;
};

// =====================================================================================================================
export type MavenIndexView = {
    repositoryName: string;
    repositoryEndpointUrl: string;
    settingsSnippet: string;
    repositories: MavenRepositoryTabView[];
    canCreateRepository: boolean;
    csrfToken: string;
    query: string;
    hasQuery: boolean;
    clearUrl: string;
    packageCount: number;
    packageWord: string;
    sortOptions: MavenSortOptionView[];
    packages: MavenIndexPackageView[];
    notice: string | null;
    error: string | null;
};

// =====================================================================================================================
// one checksum sidecar badge link on a file row.
export type MavenChecksumView = {
    url: string;
    algorithm: string;
};

// =====================================================================================================================
export type MavenPackageFileView = {
    url: string;
    fileName: string;
    sizeText: string;
    downloadCount: string;
    checksums: MavenChecksumView[];
    hasChecksums: boolean;
};

// =====================================================================================================================
// the optional base-version and build badge of a version such as 1.2.0-build17.
export type MavenBuildView = {
    baseVersion: string;
    displayId: string;
};

// =====================================================================================================================
// one row on the Level 2 Versions table and in the Level 3 header version selector.
export type MavenVersionRowView = {
    version: string;
    url: string;
    packaging: string;
    build: MavenBuildView | null;
    provenance: ProvenanceView;
    downloadCount: string;
    barWidth: number;
    published: string;
    createdBy: string;
    isCurrent: boolean;
    isLatest: boolean;
};

// =====================================================================================================================
// one row on the Dependencies tab of the release detail page.
export type MavenDependencyView = {
    id: string;
    version: string;
    scope: string;
};

// =====================================================================================================================
// administrator deletion form state for a single release or an entire Maven package.
export type MavenDeletionView = {
    releaseUrl: string;
    packageUrl: string;
    version: string;
    packageCoordinate: string;
    csrfToken: string;
};

// =====================================================================================================================
// administrator whole-package deletion form shown on Level 2 (views/maven/package-versions.html).
export type MavenPackageDeletionView = {
    packageUrl: string;
    packageCoordinate: string;
    csrfToken: string;
};

// =====================================================================================================================
// Level 2 view model (views/maven/package-versions.html): all versions of one groupId:artifactId, paginated.
export type MavenPackageOverviewView = {
    repositoryName: string;
    groupId: string;
    artifactId: string;
    coordinate: string;
    title: string;
    summary: string | null;
    latestVersion: string;
    latestVersionUrl: string;
    packaging: string;
    licenseText: string | null;
    projectUrl: string | null;
    scmUrl: string | null;
    provenance: ProvenanceView;
    dependency: string;
    gradleDependency: string;
    totalDownloads: string;
    versionCount: number;
    versionWord: string;
    versions: MavenVersionRowView[];
    pagination: PaginationView | null;
    notice: string | null;
    error: string | null;
    deletion: MavenPackageDeletionView | null;
};

// =====================================================================================================================
// Level 3 view model (views/maven/package.html): one specific release version of a Maven package.
export type MavenPackageView = {
    repositoryName: string;
    packageOverviewUrl: string;
    groupId: string;
    artifactId: string;
    coordinate: string;
    version: string;
    title: string;
    summary: string | null;
    aboutHtml: string | null;
    isAboutDefault: boolean;
    isFilesDefault: boolean;
    packaging: string;
    build: MavenBuildView | null;
    isLatest: boolean;
    totalDownloads: string;
    versionDownloads: string;
    published: string;
    createdBy: string;
    sizeChip: string | null;
    dependency: string;
    gradleDependency: string;
    projectUrl: string | null;
    scmUrl: string | null;
    licenseText: string | null;
    provenance: ProvenanceView;
    repoUrl: string | null;
    commitSha: string | null;
    shortCommitSha: string | null;
    commitUrl: string | null;
    versions: MavenVersionRowView[];
    versionCount: number;
    dependencies: MavenDependencyView[];
    dependencyCount: number;
    hasDependencies: boolean;
    dependencyDossier: DependencyDossierView;
    files: MavenPackageFileView[];
    fileCount: number;
    notice: string | null;
    error: string | null;
    deletion: MavenDeletionView | null;
};

// =====================================================================================================================
// what views/maven/repository-form.html is filled from: the explanation of a failed attempt.
export type MavenRepositoryFormView = {
    errorMessage: string | null;
    csrfToken: string;
};

// =====================================================================================================================
// what views/maven/guide.html is filled from: the guide's Markdown rendered as HTML.
export type MavenGuideView = {
    guideHtml: string;
};
