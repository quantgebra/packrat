// this is the CLI's connection to PackRat. It validates replies and shares authentication and error handling.
// it never decides when an upload should commit, expire, or be cancelled; those decisions stay with the caller and server.
import axios, {AxiosInstance, AxiosRequestConfig, AxiosResponse} from "axios";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as streamPromises from "node:stream/promises";
import {Readable} from "node:stream";
import FormData from "form-data";
import * as z from "zod";
import {
    ApiKeyWhoamiJsonSchema,
    ArtifactsSchema,
    PackagesSchema,
    ProvenanceReportJsonSchema,
    TransactionJsonSchema,
    UploadJsonSchema,
    VersionsSchema,
} from "@/client/protocol";
import type {
    ApiKeyWhoamiJsonType,
    ProvenanceReportJsonType,
    ProvenanceSetInput,
    TransactionJsonType,
    TransactionSourceInput,
    UploadJsonType,
} from "@/client/protocol";
import type {ArtifactFiles} from "@/artifacts/artifact-files";
import type {CliConfiguration} from "@/configuration/cli-configuration";
import {CliError} from "@/infrastructure/cli-error";

// =====================================================================================================================
export class PackRatClient {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // where the server mounts the generic artifact repository.
    private static readonly artifactsMount: string = "/artifacts/main";
    // where the server mounts the Python repository.
    static readonly pypiMount: string = "/pypi/main";

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // local configuration used for server address and API key lookups.
    private readonly cliConfiguration: CliConfiguration;
    private readonly http: AxiosInstance;
    readonly baseUrl: string;

    // -----------------------------------------------------------------------------------------------------------------
    // no automatic redirects or retries: credentials stay on this server, and failed writes remain visible to the caller.
    constructor(cliConfiguration: CliConfiguration) {
        this.cliConfiguration = cliConfiguration;
        this.baseUrl = cliConfiguration.server();
        this.http = axios.create({
            timeout: 120000,
            maxRedirects: 0,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // centralize headers and redact the key even if a server includes it in an error message.
    private async request<T>(request: AxiosRequestConfig, authentication: "required" | "optional" | "none" = "required"): Promise<AxiosResponse<T>> {
        let result: AxiosResponse<T>;
        const apiKey: string | undefined = authentication === "none" ? undefined : this.cliConfiguration.key(authentication === "required");
        try {
            result = await this.http.request<T>({...request, headers: {
                ...request.headers, Accept: "application/json",
                ...(apiKey ? {Authorization: `Basic ${Buffer.from(`token:${apiKey}`).toString("base64")}`} : {}),
            }});
        }
        catch (value: unknown) {
            if (axios.isAxiosError(value) && value.response?.data instanceof Readable) {
                value.response.data.destroy();
            }
            const error: CliError = CliError.from(value);
            throw new CliError(apiKey ? error.message.split(apiKey).join("[redacted]") : error.message, error.exitCode);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // an unexpected successful response is a protocol failure, not an empty package list or a successful publish.
    private parseResponse<T>(data: unknown, schema: z.ZodType<T>): T {
        const parsed: z.ZodSafeParseResult<T> = schema.safeParse(data);
        if (!parsed.success) {
            throw new CliError("PackRat returned an unexpected response. Check that the CLI and server support the shared transaction API.", 5);
        }
        return parsed.data;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send JSON and validate it at the connection boundary, before command classes use its fields.
    private async json<T>(method: "GET" | "POST" | "PUT" | "PATCH", route: string, schema: z.ZodType<T>, data?: unknown, authentication: "required" | "optional" | "none" = "required"): Promise<T> {
        const response: AxiosResponse<unknown> = await this.request(
            {
                method,
                url: `${this.baseUrl}${route}`,
                data,
            },
            authentication,
        );
        return this.parseResponse(response.data, schema);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // validate IDs before including them in a path, for every package format.
    private transactionPath(id: string): string {
        return `/transactions/${z.uuid().parse(id)}`;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a transaction opens empty; what it holds is decided by the files written to it. Optional initial build provenance
    // can be supplied in the opening POST body.
    async start(initialSource?: TransactionSourceInput): Promise<TransactionJsonType> {
        const payload: TransactionSourceInput | Record<string, never> = initialSource ?? {};
        const result: TransactionJsonType = await this.json("POST", "/transactions", TransactionJsonSchema, payload);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async status(id: string): Promise<TransactionJsonType> {
        return this.json("GET", this.transactionPath(id), TransactionJsonSchema);
    }

    // -----------------------------------------------------------------------------------------------------------------
    async commit(id: string): Promise<TransactionJsonType> {
        const result: TransactionJsonType = await this.json("POST", `${this.transactionPath(id)}/commit`, TransactionJsonSchema, {});
        if (result.status !== "committed") {
            throw new CliError(`Publication is ${result.status}. Inspect transaction ${id} before retrying.`, 5);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async cancel(id: string): Promise<TransactionJsonType> {
        const result: TransactionJsonType = await this.json("POST", `${this.transactionPath(id)}/cancel`, TransactionJsonSchema, {});
        if (result.status !== "cancelled") {
            throw new CliError(`Cancellation is not complete. Inspect transaction ${id}.`, 5);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record where the transaction's files were built from.
    async updateMetadata(id: string, metadata: TransactionSourceInput): Promise<TransactionJsonType> {
        return this.json("PATCH", `${this.transactionPath(id)}/metadata`, TransactionJsonSchema, metadata);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the address to upload into one repository, such as /pypi/main, under the transaction's root; never forward a
    // saved key to another origin or outside this deployment.
    uploadAddress(transaction: TransactionJsonType, repositoryPath: string): string {
        const url: URL = new URL(transaction.uploadUrl);
        const base: URL = new URL(this.baseUrl);
        const root: string = `${base.pathname.replace(/\/$/, "")}/transactions/${transaction.id}`;
        const isSameDeployment: boolean = url.origin === base.origin && url.pathname === root;
        const isPlainUrl: boolean = !url.username && !url.password && !url.search && !url.hash;
        if (!isSameDeployment || !isPlainUrl) {
            throw new CliError("The upload URL does not match this server. Set --server to PackRat's configured public address before uploading.");
        }
        return `${url.href}${repositoryPath}/`;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // upload one generic package version: its build declaration and the files it declares. Maven and Twine upload
    // their own formats.
    async upload(id: string, packageName: string, version: string, buildInfo: string, artifacts: ArtifactFiles): Promise<UploadJsonType> {
        let result: UploadJsonType;
        artifacts.checkGenericLimits();
        const transaction: TransactionJsonType = await this.status(id);
        const repositoryPath: string = `${PackRatClient.artifactsMount}/${encodeURIComponent(packageName)}/${encodeURIComponent(version)}`;
        const form: FormData = new FormData();
        const streams: fs.ReadStream[] = [];
        try {
            const declaration: fs.ReadStream = fs.createReadStream(path.resolve(buildInfo));
            streams.push(declaration);
            form.append(
                "artifacts",
                declaration,
                {
                    filename: "buildinfo.json",
                    knownLength: fs.statSync(path.resolve(buildInfo)).size,
                },
            );
            for (const file of artifacts.entries) {
                const stream: fs.ReadStream = fs.createReadStream(file.localPath);
                streams.push(stream);
                form.append(
                    "artifacts",
                    stream,
                    {
                        filename: file.name,
                        knownLength: file.size,
                    },
                );
            }
            const response: AxiosResponse<unknown> = await this.request({
                method: "POST",
                url: this.uploadAddress(transaction, repositoryPath),
                data: form,
                headers: form.getHeaders(),
            });
            result = this.parseResponse(response.data, UploadJsonSchema);
        }
        finally {
            for (const stream of streams) {
                stream.destroy();
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // health is deliberately public; success here does not prove that a key can publish.
    async health(): Promise<unknown> {
        return this.json("GET", "/health", z.unknown(), undefined, "none");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // inspect the active API key's owner, read-only ceiling, roles, and authorized repository publish paths.
    async whoami(): Promise<ApiKeyWhoamiJsonType> {
        const result: ApiKeyWhoamiJsonType = await this.json("GET", "/api/whoami", ApiKeyWhoamiJsonSchema);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    async packages(): Promise<z.infer<typeof PackagesSchema>> {
        return this.json("GET", `${PackRatClient.artifactsMount}/packages`, PackagesSchema, undefined, "optional");
    }

    // -----------------------------------------------------------------------------------------------------------------
    async versions(packageName: string): Promise<z.infer<typeof VersionsSchema>> {
        return this.json("GET", `${PackRatClient.artifactsMount}/packages/${encodeURIComponent(packageName)}/versions`, VersionsSchema, undefined, "optional");
    }

    // -----------------------------------------------------------------------------------------------------------------
    async artifacts(packageName: string, version: string): Promise<z.infer<typeof ArtifactsSchema>> {
        return this.json("GET", `${PackRatClient.artifactsMount}/packages/${encodeURIComponent(packageName)}/versions/${encodeURIComponent(version)}/artifacts`, ArtifactsSchema, undefined, "optional");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // write to a sibling temporary file first. A failed download never leaves a partial result at the chosen path.
    async download(packageName: string, version: string, output: string, fileName?: string): Promise<void> {
        const name: string = encodeURIComponent(packageName);
        const revision: string = encodeURIComponent(version);
        const versionRoute: string = `${PackRatClient.artifactsMount}/packages/${name}/versions/${revision}`;
        const route: string = fileName ? `${versionRoute}/artifacts/${encodeURIComponent(fileName)}` : `${versionRoute}/artifacts.zip`;
        const destination: string = path.resolve(output);
        const temporary: string = `${destination}.${crypto.randomUUID()}.part`;
        await fsp.mkdir(path.dirname(destination), {recursive: true});
        try {
            const response: AxiosResponse<Readable> = await this.request(
                {
                    method: "GET",
                    url: `${this.baseUrl}${route}`,
                    responseType: "stream",
                },
                "optional",
            );
            await streamPromises.pipeline(response.data, fs.createWriteStream(temporary, {flags: "wx"}));
            // link refuses to replace an existing file, including one created while the download was running.
            await fsp.link(temporary, destination);
        }
        finally {
            await fsp.rm(temporary, {force: true});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record write-once build provenance on a published catalog package version or OCI manifest.
    async setProvenance(input: ProvenanceSetInput): Promise<ProvenanceReportJsonType> {
        const result: ProvenanceReportJsonType = await this.json(
            "PUT",
            "/api/provenance",
            ProvenanceReportJsonSchema,
            input,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // withdrawal marks a Python version as discouraged; it is not transaction cancellation or deletion.
    async withdraw(projectName: string, version: string, reason: string): Promise<{status: "withdrawn"}> {
        return this.json("POST", `${PackRatClient.pypiMount}/projects/${encodeURIComponent(projectName)}/${encodeURIComponent(version)}/withdraw`, z.object({status: z.literal("withdrawn")}), {reason: z.string().trim().min(1).parse(reason)});
    }
}
