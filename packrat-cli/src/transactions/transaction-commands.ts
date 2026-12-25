// this exposes the shared transaction lifecycle. Each command calls only the server operation the user requested.
import * as fs from "node:fs";
import * as path from "node:path";
import {Command, Option} from "commander";
import type {PackRatClient} from "@/client/packrat-client";
import {BuildInfoSchema} from "@/client/protocol";
import type {TransactionSourceInput, TransactionJsonType, UploadJsonType} from "@/client/protocol";
import type {CliOutput, OutputOptions} from "@/infrastructure/cli-output";
import {ArtifactFiles} from "@/artifacts/artifact-files";
import * as provenanceFlags from "@/provenance/provenance-flags";
import type {ProvenanceFlags} from "@/provenance/provenance-flags";

// =====================================================================================================================
type StartOptions = OutputOptions & ProvenanceFlags & {out?: string};
// =====================================================================================================================
type UploadOptions = OutputOptions & {package: string; version: string; buildinfo: string};
// =====================================================================================================================
type StatusOptions = OutputOptions & {field?: string};
// =====================================================================================================================
type MetadataOptions = OutputOptions & ProvenanceFlags;

// =====================================================================================================================
export class TransactionCommands {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // factory supplying the one PackRat client after command options have been parsed.
    private readonly client: () => PackRatClient;
    // destination for user-facing messages and JSON output.
    private readonly cliOutput: CliOutput;

    // -----------------------------------------------------------------------------------------------------------------
    // the application supplies its one client after command options have been parsed.
    constructor(client: () => PackRatClient, cliOutput: CliOutput) {
        this.client = client;
        this.cliOutput = cliOutput;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // reserve the receipt before contacting the server, so an existing receipt is never replaced by a new upload.
    private async start(options: StartOptions): Promise<void> {
        const initialSource: TransactionSourceInput | undefined = provenanceFlags.resolveOptionalProvenance(options);
        const packRatClient: PackRatClient = this.client();
        const destination: string | undefined = options.out ? path.resolve(options.out) : undefined;
        let descriptor: number | undefined;
        let report: TransactionJsonType | undefined;
        try {
            if (destination) {
                fs.mkdirSync(path.dirname(destination), {recursive: true});
                descriptor = fs.openSync(destination, "wx", 0o600);
            }
            report = await packRatClient.start(initialSource);
            if (descriptor !== undefined) {
                fs.writeFileSync(descriptor, `${JSON.stringify(report, null, 2)}\n`);
                fs.fsyncSync(descriptor);
            }
            this.cliOutput.print(report, options, report.id);
        }
        catch (error: unknown) {
            // if saving failed after creation, still give the user the ID needed to recover the upload.
            if (report) {
                this.cliOutput.warn(`Transaction ${report.id} was created. Keep this ID and run transaction status ${report.id} before retrying.`);
            }
            if (descriptor !== undefined && destination) {
                fs.unlinkSync(destination);
            }
            throw error;
        }
        finally {
            if (descriptor !== undefined) {
                fs.closeSync(descriptor);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // direct handlers make the lifecycle visible without an operation-name dispatcher or command aliases.
    register(program: Command): void {
        const group: Command = program.command("transaction").description("Start, inspect, upload, commit, or cancel a PackRat upload");
        const startCommand: Command = group
            .command("start")
            .description("Create an empty transaction and print its ID; no files are published")
            .option("--out <file>", "Save the transaction report for retries; refuses to overwrite an existing file");
        provenanceFlags.addProvenanceOptions(startCommand);
        startCommand.action(async (_options: StartOptions, command: Command) => {
            const options: StartOptions = command.optsWithGlobals<StartOptions>();
            await this.start(options);
        });
        group.command("status").description("Show server state, accepted files, and upload URL").argument("<id>", "Transaction ID")
            .addOption(new Option("--field <name>", "Print one report field").choices(["id", "status", "expiresAt", "uploadUrl", "source", "files"]))
            .action(async (id: string, _options: StatusOptions, command: Command) => {
                const options: StatusOptions = command.optsWithGlobals<StatusOptions>();
                this.cliOutput.transaction(await this.client().status(id), options, options.field);
            });
        group.command("upload").description("Stage one generic package version; use Maven or Twine for their formats")
            .argument("<id>", "Transaction ID").argument("<files...>", "Files or directories")
            .requiredOption("--package <name>", "Generic package name").requiredOption("--version <version>", "Generic package version")
            .requiredOption("-b, --buildinfo <file>", "Build declaration naming every file")
            .action(async (id: string, paths: string[], _options: UploadOptions, command: Command) => {
                const options: UploadOptions = command.optsWithGlobals<UploadOptions>();
                // check the declaration locally, so a malformed one is reported before anything is sent.
                BuildInfoSchema.parse(JSON.parse(fs.readFileSync(path.resolve(options.buildinfo), "utf8")));
                const artifacts: ArtifactFiles = new ArtifactFiles(paths);
                const report: UploadJsonType = await this.client().upload(id, options.package, options.version, options.buildinfo, artifacts);
                this.cliOutput.print(report, options, `Staged ${report.uploaded.length} file(s) in ${report.id}. Run transaction commit to publish.`);
            });
        group.command("commit").description("Validate and publish; repeating a successful commit is safe").argument("<id>")
            .action(async (id: string, _options: OutputOptions, command: Command) => {
                this.cliOutput.transaction(await this.client().commit(id), command.optsWithGlobals<OutputOptions>());
            });
        group.command("cancel").description("Discard an open upload; published files are never rolled back").argument("<id>")
            .action(async (id: string, _options: OutputOptions, command: Command) => {
                this.cliOutput.transaction(await this.client().cancel(id), command.optsWithGlobals<OutputOptions>());
            });
        const metadataCommand: Command = group
            .command("update-metadata")
            .description("Record the GitHub repository, commit, and CI build URL an open transaction's files were built from")
            .argument("<id>");
        provenanceFlags.addProvenanceOptions(metadataCommand);
        metadataCommand.action(async (id: string, _options: MetadataOptions, command: Command) => {
            const options: MetadataOptions = command.optsWithGlobals<MetadataOptions>();
            const metadata: TransactionSourceInput = provenanceFlags.resolveRequiredProvenance(options);
            this.cliOutput.transaction(await this.client().updateMetadata(id, metadata), options);
        });
    }
}
