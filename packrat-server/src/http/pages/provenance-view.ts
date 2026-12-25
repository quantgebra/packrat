// formats validated build provenance (source repository URL, Git commit link, and CI build run URL/label) for
// server-rendered Mustache package and OCI detail pages.

import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";

// =====================================================================================================================
// normalized provenance links ready for rendering inside package provenance bars and metadata rails.
export type ProvenanceView = {
    hasProvenance: boolean;
    repoUrl: string | null;
    repoLabel: string | null;
    commitSha: string | null;
    shortCommitSha: string | null;
    commitUrl: string | null;
    buildUrl: string | null;
    buildLabel: string | null;
};

// =====================================================================================================================
// derives a concise "owner/repo" label from a GitHub repository URL, falling back to the full URL.
function deriveRepoLabel(repoUrl: string): string {
    let result: string = repoUrl;
    try {
        const parsed: URL = new URL(repoUrl);
        const trimmedPath: string = parsed.pathname.replace(/^\/+|\/+$/g, "");
        if (trimmedPath.length > 0) {
            result = trimmedPath;
        }
    }
    catch {
        result = repoUrl;
    }
    return result;
}

// =====================================================================================================================
// derives a readable CI build link label when none was explicitly supplied.
function deriveBuildLabel(buildUrl: string, explicitLabel: string | undefined): string {
    let result: string;
    if (explicitLabel !== undefined) {
        result = explicitLabel;
    }
    else {
        const actionsMatch: RegExpExecArray | null =
            /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)/i.exec(buildUrl);
        if (actionsMatch !== null) {
            result = `Actions run #${actionsMatch[1]}`;
        }
        else {
            result = "Build run";
        }
    }
    return result;
}

// =====================================================================================================================
// format a nullable TransactionSource into safe, clickable provenance links.
export function formatProvenance(source: TransactionSource | null | undefined): ProvenanceView {
    const checked: GitHubTraceability = GitHubTraceability.fromOptionalValues(
        source?.githubCommit,
        source?.githubRepo,
        source?.buildUrl,
        source?.buildLabel,
    );
    const repoUrl: string | null = checked.githubRepo ?? null;
    const repoLabel: string | null = repoUrl !== null ? deriveRepoLabel(repoUrl) : null;
    const commitSha: string | null = checked.githubCommit ?? null;
    const shortCommitSha: string | null = commitSha !== null ? commitSha.slice(0, 8) : null;
    const commitUrl: string | null =
        repoUrl !== null && commitSha !== null ? `${repoUrl}/commit/${commitSha}` : null;
    const buildUrl: string | null = checked.buildUrl ?? null;
    let buildLabel: string | null = null;
    if (buildUrl !== null) {
        buildLabel = deriveBuildLabel(buildUrl, checked.buildLabel);
    }
    const hasRepoOrCommit: boolean = repoUrl !== null || commitSha !== null;
    const result: ProvenanceView = {
        hasProvenance: hasRepoOrCommit || buildUrl !== null,
        repoUrl,
        repoLabel,
        commitSha,
        shortCommitSha,
        commitUrl,
        buildUrl,
        buildLabel,
    };
    return result;
}
