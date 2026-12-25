// this is the CLI's starting point. It owns command registration and connects configuration, API clients, and output.
// command classes handle one feature each; no service exits the process or changes another lifecycle step.
import {Command, CommanderError} from "commander";
import * as readline from "node:readline";
import {Writable} from "node:stream";
import * as packageInfo from "@package";
import {CliConfiguration} from "@/configuration/cli-configuration";
import type {ConfigurationReport} from "@/configuration/cli-configuration";
import {CliOutput, OutputOptions} from "@/infrastructure/cli-output";
import {CliError} from "@/infrastructure/cli-error";
import {PackRatClient} from "@/client/packrat-client";
import type {ApiKeyWhoamiJsonType} from "@/client/protocol";
import {TransactionCommands} from "@/transactions/transaction-commands";
import {ArtifactCommands} from "@/artifacts/artifact-commands";
import {MavenCommands} from "@/maven/maven-commands";
import {ProvenanceCommands} from "@/provenance/provenance-commands";
import {PypiCommands} from "@/pypi/pypi-commands";

// =====================================================================================================================
// server and profile selection shared by every remote command.
type ConnectionOptions = {
    server?: string;
    profile?: string;
};

// =====================================================================================================================
type AuthenticationOptions = OutputOptions & {stdin?: boolean};

// =====================================================================================================================
export class CliApplication {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // format a readable terminal summary of an API key's owner, ceiling, and effective publish capabilities.
    private static formatWhoamiSummary(report: ApiKeyWhoamiJsonType): string {
        const ceilingText: string = report.key.isReadOnly ? "read-only ceiling" : "full owner permissions";
        const ownerKind: string = report.owner.isServiceAccount ? "service account" : "user";
        let rolesText: string = "none";
        if (report.permissions.roleNames.length > 0) {
            rolesText = report.permissions.roleNames.join(", ");
        }
        let publishText: string = "no (read / download only)";
        if (report.permissions.canPublish) {
            let pathsText: string;
            if (report.permissions.repositoryPaths.includes("/")) {
                pathsText = "all repositories (/)";
            }
            else {
                pathsText = report.permissions.repositoryPaths.join(", ");
            }
            publishText = `yes (${pathsText})`;
        }
        const lines: string[] = [
            `Key: ${report.key.name} (${report.key.prefix}...)`,
            `Acts as: ${report.owner.displayName} (${report.owner.username}, ${ownerKind})`,
            `Ceiling: ${ceilingText}`,
            `Roles: ${rolesText}`,
            `Can publish: ${publishText}`,
        ];
        const result: string = lines.join("\n");
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    private readonly program: Command;
    private connectionOptions: ConnectionOptions = {};
    private remoteClient: PackRatClient | undefined;
    // local preferences for the server address and saved API key.
    private readonly cliConfiguration: CliConfiguration;
    // prints command reports and warnings to the terminal.
    private readonly cliOutput: CliOutput;

    // -----------------------------------------------------------------------------------------------------------------
    // dependencies can be replaced in tests without changing module globals.
    constructor(cliConfiguration: CliConfiguration, cliOutput: CliOutput) {
        this.cliConfiguration = cliConfiguration;
        this.cliOutput = cliOutput;
        this.program = new Command().name("packrat").enablePositionalOptions().description("Manage PackRat uploads; use Maven, Twine, pip, and NuGet for their native protocols")
            .version(packageInfo.version, "-V, --version")
            .option("-s, --server <url>", "Override the configured server")
            .option("--profile <name>", "Use a named server profile")
            .option("--json", "Print machine-readable JSON")
            .showHelpAfterError().allowExcessArguments(false).exitOverride();
        // options are available after parsing; local commands never need to open an API client.
        this.program.hook("preAction", (_program: Command, command: Command) => {
            this.connectionOptions = command.optsWithGlobals<ConnectionOptions>();
            this.cliConfiguration.select(this.connectionOptions.profile, this.connectionOptions.server);
            this.remoteClient = undefined;
        });
        const client: () => PackRatClient = () => this.client();
        this.registerLocalCommands();
        new MavenCommands(this.cliOutput).register(this.program);
        new TransactionCommands(client, this.cliOutput).register(this.program);
        new ProvenanceCommands(client, this.cliOutput).register(this.program);
        new ArtifactCommands(client, this.cliOutput).register(this.program);
        new PypiCommands(client, this.cliConfiguration, this.cliOutput).register(this.program);
        this.addSharedOptions(this.program);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // scope the top-level --version flag so a package's --version is never mistaken for the CLI version.
    // each command still accepts connection/output flags after its own name as well as before it.
    private addSharedOptions(parent: Command): void {
        for (const command of parent.commands) {
            command.enablePositionalOptions().option("-s, --server <url>", "Override the configured server").option("--profile <name>", "Use a named server profile").option("--json", "Print machine-readable JSON");
            this.addSharedOptions(command);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // terminal input is hidden. CI must explicitly use stdin or an environment variable instead of hanging on a prompt.
    private async readKey(isFromStdin: boolean): Promise<string> {
        let result: string;
        if (isFromStdin) {
            let text: string = "";
            process.stdin.setEncoding("utf8");
            for await (const chunk of process.stdin) {
                text += String(chunk);
                if (text.length > 16384) {
                    throw new CliError("API key input is too long.");
                }
            }
            result = text.trim();
        }
        else {
            if (!process.stdin.isTTY) {
                throw new CliError("Use authenticate --stdin for piped input, or set PACKRAT_API_KEY.");
            }
            result = await new Promise<string>((resolve, reject) => {
                const muted: Writable = new Writable({write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
                    callback();
                }});
                const terminal: readline.Interface = readline.createInterface({
                    input: process.stdin,
                    output: muted,
                    terminal: true,
                });
                process.stderr.write("PackRat API key: ");
                terminal.once("SIGINT", () => {
                    reject(new CliError("Authentication cancelled.", 130));
                    terminal.close();
                });
                terminal.once("close", () => {
                    process.stderr.write("\n");
                    process.stdin.pause();
                    reject(new CliError("No API key supplied."));
                });
                terminal.question("", (answer: string) => {
                    resolve(answer);
                    terminal.close();
                });
            });
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // one lazy client uses the final --server value. Every remote operation shares this connection setup.
    private client(): PackRatClient {
        this.remoteClient ??= new PackRatClient(this.cliConfiguration);
        return this.remoteClient;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // these commands only manage local preferences, apart from the public health check.
    private registerLocalCommands(): void {
        const config: Command = this.program.command("config").description("Show the selected profile without revealing its key")
            .action((_options: OutputOptions, command: Command) => {
                this.cliOutput.print(this.cliConfiguration.report(), command.optsWithGlobals<OutputOptions>());
            });
        config.command("set-server").description("Set a profile's PackRat server address").argument("<url>")
            .action((url: string, _options: OutputOptions, command: Command) => {
                const options: OutputOptions = command.optsWithGlobals<OutputOptions>();
                this.cliConfiguration.setServer(url);
                const report: ConfigurationReport = this.cliConfiguration.report();
                this.cliOutput.print(report, options, `Saved server: ${report.serverUrl}\nProfile: ${report.profile}`);
            });
        config.command("use").description("Select the default server profile").argument("<profile>")
            .action((profileName: string, _options: OutputOptions, command: Command) => {
                this.cliConfiguration.use(profileName);
                this.cliOutput.print({defaultProfile: profileName}, command.optsWithGlobals<OutputOptions>(), `Default profile: ${profileName}`);
            });
        config.command("list").description("List server profiles without revealing keys")
            .action((_options: OutputOptions, command: Command) => {
                this.cliOutput.print(this.cliConfiguration.list(), command.optsWithGlobals<OutputOptions>());
            });
        this.program.command("authenticate").description("Save a profile's API key locally; this does not verify publishing permission")
            .option("--stdin", "Read the key from standard input")
            .action(async (_options: AuthenticationOptions, command: Command) => {
                const options: AuthenticationOptions = command.optsWithGlobals<AuthenticationOptions>();
                const apiKey: string = await this.readKey(Boolean(options.stdin));
                this.cliConfiguration.saveKey(apiKey);
                const profileName: string = this.cliConfiguration.report().profile;
                this.cliOutput.print({
                    saved: true,
                    profile: profileName,
                    file: this.cliConfiguration.configPath,
                }, options, `API key saved for ${profileName}: ${this.cliConfiguration.configPath}\nThe key has not been verified with the server.`);
            });
        this.program.command("logout").description("Remove the selected profile's saved key; does not revoke keys or clear environment variables")
            .action((_options: OutputOptions, command: Command) => {
                const options: OutputOptions = command.optsWithGlobals<OutputOptions>();
                const profileName: string = this.cliConfiguration.report().profile;
                this.cliConfiguration.logout();
                this.cliOutput.print({
                    savedKeyRemoved: true,
                    profile: profileName,
                }, options, `Saved key removed from ${profileName}. Environment keys still apply; server keys were not revoked.`);
            });
        this.program.command("health").description("Check server availability; does not verify authentication")
            .action(async (_options: OutputOptions, command: Command) => {
                const options: OutputOptions = command.optsWithGlobals<OutputOptions>();
                this.cliOutput.print(await this.client().health(), options);
            });
        this.program.command("whoami").description("Verify the active API key and print its owner, ceiling, and publish permissions")
            .action(async (_options: OutputOptions, command: Command) => {
                const options: OutputOptions = command.optsWithGlobals<OutputOptions>();
                const report: ApiKeyWhoamiJsonType = await this.client().whoami();
                const summary: string = CliApplication.formatWhoamiSummary(report);
                this.cliOutput.print(report, options, summary);
            });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // only this outer boundary handles process exit codes. Commands throw useful errors and remain reusable.
    async run(argumentsList: string[]): Promise<void> {
        try {
            await this.program.parseAsync(argumentsList);
        }
        catch (value: unknown) {
            if (value instanceof CommanderError) {
                process.exitCode = value.exitCode;
            }
            else {
                const error: CliError = CliError.from(value);
                this.cliOutput.warn(error.message);
                process.exitCode = error.exitCode;
            }
        }
    }
}
