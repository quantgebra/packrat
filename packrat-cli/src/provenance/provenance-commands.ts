// CLI commands for attaching build provenance (source repository, Git commit SHA, and CI build run URL) to published
// package versions and OCI container manifests across all PackRat formats, including native-protocol uploads (OCI,
// npm, NuGet, and PyPI) that do not carry build provenance natively.

import {Command, Option} from "commander";
import type {PackRatClient} from "@/client/packrat-client";
import * as protocol from "@/client/protocol";
import {ProvenanceSetInputSchema} from "@/client/protocol";
import type {
    ProvenanceFormat,
    ProvenanceReportJsonType,
    ProvenanceSetInput,
    TransactionSourceInput,
} from "@/client/protocol";
import type {CliOutput, OutputOptions} from "@/infrastructure/cli-output";
import * as provenanceFlags from "@/provenance/provenance-flags";
import type {ProvenanceFlags} from "@/provenance/provenance-flags";

// =====================================================================================================================
// parsed CLI options for `packrat provenance set`.
type ProvenanceSetOptions = OutputOptions & ProvenanceFlags & {
    format: ProvenanceFormat;
    package: string;
    version: string;
    repository?: string;
};

// =====================================================================================================================
export class ProvenanceCommands {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // format a concise human-readable summary of a recorded provenance report.
    private static formatSummary(report: ProvenanceReportJsonType): string {
        const lines: string[] = [
            `Recorded provenance for ${report.mountPath} ${report.packageName}@${report.version}`,
        ];
        if (report.digest !== null) {
            lines.push(`Digest: ${report.digest}`);
        }
        if (report.source.githubRepo !== undefined) {
            lines.push(`Source: ${report.source.githubRepo}`);
        }
        if (report.source.githubCommit !== undefined) {
            lines.push(`Commit: ${report.source.githubCommit}`);
        }
        if (report.source.buildUrl !== undefined) {
            let buildLine: string = report.source.buildUrl;
            if (report.source.buildLabel !== undefined) {
                buildLine = `${report.source.buildLabel} (${report.source.buildUrl})`;
            }
            lines.push(`Build: ${buildLine}`);
        }
        const result: string = lines.join("\n");
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly client: () => PackRatClient;
    private readonly cliOutput: CliOutput;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(client: () => PackRatClient, cliOutput: CliOutput) {
        this.client = client;
        this.cliOutput = cliOutput;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // register `packrat provenance set` under the top-level CLI program.
    public register(program: Command): void {
        const group: Command = program
            .command("provenance")
            .description("Attach build provenance links to published packages and OCI images");

        const setCommand: Command = group
            .command("set")
            .description("Record write-once GitHub source, commit, and CI build provenance on a published version or OCI manifest")
            .addOption(
                new Option("--format <format>", "Package format")
                    .choices([...protocol.PROVENANCE_FORMATS])
                    .makeOptionMandatory(true),
            )
            .requiredOption("--package <name>", "Package name, Maven groupId:artifactId, or OCI repository name")
            .requiredOption("--version <version>", "Published version, OCI tag, or OCI sha256:... manifest digest")
            .option("--repository <name>", "Repository name within the format (for example, 'releases' for Maven)");

        provenanceFlags.addProvenanceOptions(setCommand);

        setCommand.action(async (_options: ProvenanceSetOptions, command: Command): Promise<void> => {
            const options: ProvenanceSetOptions = command.optsWithGlobals<ProvenanceSetOptions>();
            await this.setProvenance(options);
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // validate input locally before contacting the server, then call PUT /api/provenance and print the report.
    private async setProvenance(options: ProvenanceSetOptions): Promise<void> {
        const source: TransactionSourceInput = provenanceFlags.resolveRequiredProvenance(options);
        const input: ProvenanceSetInput = ProvenanceSetInputSchema.parse({
            format: options.format,
            ...(options.repository !== undefined ? {repository: options.repository} : {}),
            packageName: options.package,
            version: options.version,
            ...source,
        });
        const report: ProvenanceReportJsonType = await this.client().setProvenance(input);
        const summary: string = ProvenanceCommands.formatSummary(report);
        this.cliOutput.print(report, options, summary);
    }
}
