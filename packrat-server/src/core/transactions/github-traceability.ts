// this represents where a build came from: its GitHub repository, Git commit, and optional CI build run URL and label.
// It checks and cleans those values so uploads, post-publish provenance updates, and UI reports share one contract.

import type {TransactionSource} from "@/core/transactions/transaction";

// =====================================================================================================================
// failure codes naming which provenance field failed validation.
export type GitHubTraceabilityErrorCode =
    | "invalid_github_commit"
    | "invalid_github_repo"
    | "invalid_build_url"
    | "invalid_build_label";

// =====================================================================================================================
// keeps a clear failure code for invalid provenance fields so callers can report it without parsing message text.
export class GitHubTraceabilityError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // failure code naming which provenance field is invalid.
    readonly code: GitHubTraceabilityErrorCode;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(code: GitHubTraceabilityErrorCode) {
        super(code);
        this.code = code;
    }
}

// =====================================================================================================================
// validated, normalized source repository, commit SHA, and CI build run provenance.
export class GitHubTraceability {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    private static readonly MAX_BUILD_LABEL_LENGTH: number = 120;

    // -----------------------------------------------------------------------------------------------------------------
    // trim text and treat an empty or non-text value as missing.
    private static normalizeNonEmptyString(value: unknown): string | null {
        const trimmed: string = typeof value === "string" ? value.trim() : "";
        const result: string | null = trimmed || null;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept and normalize a supported Git commit hash (7 to 40 hex characters), otherwise return null.
    private static normalizeGithubCommit(value: unknown): string | null {
        const trimmed: string | null = GitHubTraceability.normalizeNonEmptyString(value);
        let result: string | null = null;
        if (trimmed !== null && /^[a-f0-9]{7,40}$/i.test(trimmed)) {
            result = trimmed.toLowerCase();
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept and normalize a supported GitHub HTTPS repository URL, otherwise return null.
    private static normalizeGithubRepo(value: unknown): string | null {
        let result: string | null = null;
        const trimmed: string | null = GitHubTraceability.normalizeNonEmptyString(value);

        if (trimmed !== null && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
            try {
                const url: URL = new URL(trimmed);
                const isGithubHttpsUrl: boolean = url.protocol === "https:"
                    && url.hostname.toLowerCase() === "github.com"
                    && url.username === ""
                    && url.password === "";
                if (isGithubHttpsUrl) {
                    url.hash = "";
                    url.search = "";
                    result = url.toString().replace(/\/+$/, "").replace(/\.git$/i, "");
                }
            }
            catch {
                result = null;
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept and normalize an HTTPS CI build run URL without embedded credentials, otherwise return null.
    private static normalizeBuildUrl(value: unknown): string | null {
        let result: string | null = null;
        const trimmed: string | null = GitHubTraceability.normalizeNonEmptyString(value);

        if (trimmed !== null && trimmed.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
            try {
                const url: URL = new URL(trimmed);
                const isSafeHttpsUrl: boolean = url.protocol === "https:"
                    && url.hostname.length > 0
                    && url.username === ""
                    && url.password === "";
                if (isSafeHttpsUrl) {
                    result = url.toString();
                }
            }
            catch {
                result = null;
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept and normalize a short readable CI build label without control characters, otherwise return null.
    private static normalizeBuildLabel(value: unknown): string | null {
        let result: string | null = null;
        const trimmed: string | null = GitHubTraceability.normalizeNonEmptyString(value);
        const isUsable: boolean = trimmed !== null
            && trimmed.length <= GitHubTraceability.MAX_BUILD_LABEL_LENGTH
            && !/[\u0000-\u001f\u007f]/.test(trimmed);
        if (isUsable) {
            result = trimmed;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep valid optional source fields and ignore unusable optional values.
    static fromOptionalValues(
        githubCommit: unknown,
        githubRepo: unknown,
        buildUrl?: unknown,
        buildLabel?: unknown,
    ): GitHubTraceability {
        const normalizedCommit: string | undefined = GitHubTraceability.normalizeGithubCommit(githubCommit) || undefined;
        const normalizedRepo: string | undefined = GitHubTraceability.normalizeGithubRepo(githubRepo) || undefined;
        const normalizedBuildUrl: string | undefined = GitHubTraceability.normalizeBuildUrl(buildUrl) || undefined;
        const normalizedBuildLabel: string | undefined = GitHubTraceability.normalizeBuildLabel(buildLabel) || undefined;
        const result: GitHubTraceability = new GitHubTraceability(
            normalizedCommit,
            normalizedRepo,
            normalizedBuildUrl,
            normalizedBuildLabel,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a TransactionSource carries at least one populated provenance field.
    static hasAnyField(source: TransactionSource): boolean {
        const hasRepoOrCommit: boolean = Boolean(source.githubRepo || source.githubCommit);
        const hasBuildField: boolean = Boolean(source.buildUrl || source.buildLabel);
        const result: boolean = hasRepoOrCommit || hasBuildField;
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the Git commit hash identifying the source used to build this package.
    readonly githubCommit: string | undefined;
    // the GitHub repository where the package source lives.
    readonly githubRepo: string | undefined;
    // the HTTPS URL of the CI workflow or build run that produced this artifact.
    readonly buildUrl: string | undefined;
    // optional human-readable label for the CI build run (such as "CI and Publish #69").
    readonly buildLabel: string | undefined;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(githubCommit?: unknown, githubRepo?: unknown, buildUrl?: unknown, buildLabel?: unknown) {
        const commitSha: string | null = GitHubTraceability.normalizeGithubCommit(githubCommit);
        if (githubCommit !== undefined && commitSha === null) {
            throw new GitHubTraceabilityError("invalid_github_commit");
        }
        this.githubCommit = commitSha || undefined;

        const repo: string | null = GitHubTraceability.normalizeGithubRepo(githubRepo);
        if (githubRepo !== undefined && repo === null) {
            throw new GitHubTraceabilityError("invalid_github_repo");
        }
        this.githubRepo = repo || undefined;

        const normalizedBuildUrl: string | null = GitHubTraceability.normalizeBuildUrl(buildUrl);
        if (buildUrl !== undefined && normalizedBuildUrl === null) {
            throw new GitHubTraceabilityError("invalid_build_url");
        }
        this.buildUrl = normalizedBuildUrl || undefined;

        const normalizedBuildLabel: string | null = GitHubTraceability.normalizeBuildLabel(buildLabel);
        if (buildLabel !== undefined && normalizedBuildLabel === null) {
            throw new GitHubTraceabilityError("invalid_build_label");
        }
        this.buildLabel = normalizedBuildLabel || undefined;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // convert validated fields into a clean TransactionSource object with only defined keys.
    toTransactionSource(): TransactionSource {
        const result: TransactionSource = {
            ...(this.githubCommit !== undefined ? {githubCommit: this.githubCommit} : {}),
            ...(this.githubRepo !== undefined ? {githubRepo: this.githubRepo} : {}),
            ...(this.buildUrl !== undefined ? {buildUrl: this.buildUrl} : {}),
            ...(this.buildLabel !== undefined ? {buildLabel: this.buildLabel} : {}),
        };
        return result;
    }
}
