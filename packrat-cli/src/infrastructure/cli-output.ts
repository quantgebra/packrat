// this owns readable results and JSON output. Diagnostics use stderr so captured IDs and JSON remain clean.
import type {TransactionJsonType} from "@/client/protocol";
import {CliError} from "@/infrastructure/cli-error";

// =====================================================================================================================
export type OutputOptions = {json?: boolean};

// =====================================================================================================================
export class CliOutput {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // destination for command results and JSON output.
    private readonly stdout: NodeJS.WritableStream;
    // destination for diagnostics, so captured IDs and JSON on stdout remain clean.
    private readonly stderr: NodeJS.WritableStream;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(stdout: NodeJS.WritableStream = process.stdout, stderr: NodeJS.WritableStream = process.stderr) {
        this.stdout = stdout;
        this.stderr = stderr;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // each command supplies its readable result; JSON always uses the current API shape.
    print(value: unknown, options: OutputOptions = {}, readable?: string): void {
        const text: string = options.json || readable === undefined ? JSON.stringify(value, null, 2) : readable;
        this.stdout.write(`${text}\n`);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one field is useful in scripts; otherwise show the same report after status, commit, cancel, and metadata updates.
    transaction(report: TransactionJsonType, options: OutputOptions, field?: string): void {
        if (field) {
            const value: unknown = new Map(Object.entries(report)).get(field);
            if (value === undefined) {
                throw new CliError(`The transaction has no ${field} field.`);
            }
            this.print(value, {}, typeof value === "string" ? value : undefined);
        }
        else {
            const lines: string[] = [`Transaction: ${report.id}`, `Status: ${report.status}`, `Expires: ${report.expiresAt}`, `Upload URL: ${report.uploadUrl}`];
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
            if (report.dependencies !== undefined && report.dependencies.length > 0) {
                lines.push(`Dependency bundles: ${report.dependencies.length}`);
            }
            const packageVersions: string[] = [...new Set(report.files.map((file) => `${file.package.name} ${file.package.version}`))];
            for (const packageVersion of packageVersions) {
                lines.push(`Package: ${packageVersion}`);
            }
            lines.push(`Received files: ${report.files.length}`);
            for (const file of report.files) {
                lines.push(`  ${file.path} (${file.size} bytes, sha256:${file.sha256})`);
            }
            if (report.status === "open") {
                lines.push("Files are staged. Run transaction commit to publish, or transaction cancel to discard them.");
            }
            else if (report.status === "committed") {
                lines.push("Already published. Repeating this transaction's commit is safe; no new transaction is needed.");
            }
            this.print(report, options, lines.join("\n"));
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    warn(message: string): void {
        this.stderr.write(`${message}\n`);
    }
}
