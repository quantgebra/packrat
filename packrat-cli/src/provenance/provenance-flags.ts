// shared CLI flag definitions and GitHub Actions environment auto-detection for build provenance on upload transactions
// and post-publish provenance attachments.

import {Command} from "commander";
import {TransactionSourceInputSchema} from "@/client/protocol";
import type {TransactionSourceInput} from "@/client/protocol";
import {CliError} from "@/infrastructure/cli-error";

// =====================================================================================================================
// CLI options accepted by commands that attach build provenance.
export type ProvenanceFlags = {
    githubEnv?: boolean;
    githubRepo?: string;
    githubCommit?: string;
    buildUrl?: string;
    buildLabel?: string;
};

// =====================================================================================================================
// raw provenance fields merged from --github-env and explicit CLI flags before Zod validation.
export type RawProvenanceValues = {
    githubRepo?: string;
    githubCommit?: string;
    buildUrl?: string;
    buildLabel?: string;
};

// =====================================================================================================================
// attach the five standard build-provenance options to a Commander subcommand.
export function addProvenanceOptions(command: Command): Command {
    const result: Command = command
        .option("--github-env", "Detect GitHub repository, commit, and Actions workflow run URL from GitHub Actions environment variables")
        .option("--github-repo <url>", "HTTPS GitHub source repository URL")
        .option("--github-commit <sha>", "Git commit SHA (7-40 hex characters)")
        .option("--build-url <url>", "HTTPS CI build or workflow run URL")
        .option("--build-label <label>", "Display label for the CI build link (for example, 'CI and Publish #42')");
    return result;
}

// =====================================================================================================================
// whether the caller passed at least one provenance flag on the command line.
export function hasAnyProvenanceFlag(flags: ProvenanceFlags): boolean {
    const hasExplicitText: boolean =
        flags.githubRepo !== undefined
        || flags.githubCommit !== undefined
        || flags.buildUrl !== undefined
        || flags.buildLabel !== undefined;
    const result: boolean = Boolean(flags.githubEnv) || hasExplicitText;
    return result;
}

// =====================================================================================================================
// merge explicit provenance flags over optional GitHub Actions environment variables.
export function resolveRawProvenance(
    flags: ProvenanceFlags,
    env: NodeJS.ProcessEnv = process.env,
): RawProvenanceValues {
    let envRepo: string | undefined;
    let envCommit: string | undefined;
    let envBuildUrl: string | undefined;
    let envBuildLabel: string | undefined;

    if (flags.githubEnv) {
        const rawServerUrl: string = env.GITHUB_SERVER_URL?.trim() || "https://github.com";
        const serverUrl: string = rawServerUrl.replace(/\/+$/, "");
        const repository: string = env.GITHUB_REPOSITORY?.trim() || "";
        const sha: string = env.GITHUB_SHA?.trim() || "";
        const runId: string = env.GITHUB_RUN_ID?.trim() || "";
        const workflow: string = env.GITHUB_WORKFLOW?.trim() || "";
        const runNumber: string = env.GITHUB_RUN_NUMBER?.trim() || "";

        if (repository.length > 0) {
            envRepo = `${serverUrl}/${repository}`;
        }
        if (sha.length > 0) {
            envCommit = sha;
        }
        if (repository.length > 0 && runId.length > 0) {
            envBuildUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;
        }
        const hasBuildTarget: boolean = envBuildUrl !== undefined || flags.buildUrl !== undefined;
        if (hasBuildTarget) {
            if (workflow.length > 0 && runNumber.length > 0) {
                envBuildLabel = `${workflow} #${runNumber}`;
            }
            else if (workflow.length > 0) {
                envBuildLabel = workflow;
            }
            else if (runNumber.length > 0) {
                envBuildLabel = `Run #${runNumber}`;
            }
        }
    }

    const githubRepo: string | undefined = flags.githubRepo ?? envRepo;
    const githubCommit: string | undefined = flags.githubCommit ?? envCommit;
    const buildUrl: string | undefined = flags.buildUrl ?? envBuildUrl;
    const buildLabel: string | undefined = flags.buildLabel ?? envBuildLabel;

    const result: RawProvenanceValues = {
        ...(githubRepo !== undefined ? {githubRepo} : {}),
        ...(githubCommit !== undefined ? {githubCommit} : {}),
        ...(buildUrl !== undefined ? {buildUrl} : {}),
        ...(buildLabel !== undefined ? {buildLabel} : {}),
    };
    return result;
}

// =====================================================================================================================
// resolve and validate provenance flags when at least one provenance option is required.
export function resolveRequiredProvenance(
    flags: ProvenanceFlags,
    env: NodeJS.ProcessEnv = process.env,
): TransactionSourceInput {
    const raw: RawProvenanceValues = resolveRawProvenance(flags, env);
    const hasAnyValue: boolean =
        raw.githubRepo !== undefined
        || raw.githubCommit !== undefined
        || raw.buildUrl !== undefined
        || raw.buildLabel !== undefined;
    if (!hasAnyValue && flags.githubEnv) {
        throw new CliError(
            "No GitHub Actions provenance variables were found. Set GITHUB_REPOSITORY, GITHUB_SHA, or GITHUB_RUN_ID, or pass --github-repo, --github-commit, or --build-url.",
            2,
        );
    }
    const result: TransactionSourceInput = TransactionSourceInputSchema.parse(raw);
    return result;
}

// =====================================================================================================================
// resolve optional provenance flags (such as on `transaction start`), returning undefined when no provenance flags were
// supplied at all.
export function resolveOptionalProvenance(
    flags: ProvenanceFlags,
    env: NodeJS.ProcessEnv = process.env,
): TransactionSourceInput | undefined {
    let result: TransactionSourceInput | undefined;
    if (hasAnyProvenanceFlag(flags)) {
        result = resolveRequiredProvenance(flags, env);
    }
    return result;
}
