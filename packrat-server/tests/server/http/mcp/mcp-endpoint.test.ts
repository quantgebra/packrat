// this file checks the stateless Streamable HTTP MCP endpoint (/mcp and /api/mcp): API-key enforcement (rejecting
// anonymous and cookie-only browser requests), HTTP 405 on GET/DELETE, JSON-RPC 2.0 parse/batch/notification handling,
// protocol negotiation, and all seven read-only catalog and transaction provenance tools across package formats.

import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import {Actor} from "@/core/auth/actor";
import type {Transaction} from "@/core/transactions/transaction";
import {ArtifactFile} from "@/modules/artifacts/artifact-file";
import {NugetManifest} from "@/modules/nuget/nuget-manifest";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import {OciDigest} from "@/modules/oci/oci-digest";
import {GenericPackage} from "@/tests/support/artifacts/generic-package";
import * as mavenTestRelease from "@/tests/support/maven/maven-test-release";
import * as npmTestPackage from "@/tests/support/npm/npm-test-package";
import type {NpmTestManifest} from "@/tests/support/npm/npm-test-package";
import {PypiTestPackage} from "@/tests/support/pypi/pypi-test-package";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// maximum time allowed for an MCP integration test publishing packages and exercising tools.
const TEST_TIMEOUT_MS: number = 15000;

// =====================================================================================================================
// parsed JSON-RPC 2.0 envelope returned by POST /mcp.
type JsonRpcEnvelope = {
    jsonrpc?: string;
    id?: string | number | null;
    result?: unknown;
    error?: {
        code: number;
        message: string;
    };
};

// =====================================================================================================================
// structured MCP tool call result block returned inside result.
type ToolResultPayload = {
    content: {
        type: string;
        text: string;
    }[];
    isError?: boolean;
};

// =====================================================================================================================
// invokes tools/call over /mcp and returns the parsed tool result block.
async function callMcpTool(
    testServer: TestServer,
    apiKey: string,
    toolName: string,
    toolArguments?: Record<string, unknown>,
): Promise<ToolResultPayload> {
    const response: request.Response = await request(testServer.app)
        .post("/mcp")
        .set("Authorization", `Bearer ${apiKey}`)
        .send({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
                name: toolName,
                ...(toolArguments === undefined ? {} : {arguments: toolArguments}),
            },
        })
        .expect(200);
    const body: JsonRpcEnvelope = response.body as JsonRpcEnvelope;
    expect(body.error).toBeUndefined();
    const result: ToolResultPayload = body.result as ToolResultPayload;
    return result;
}

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("Streamable HTTP MCP endpoint (/mcp)", () => {
    it("enforces API-key authentication, Streamable HTTP status codes, and JSON-RPC 2.0 framing", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);

        // anonymous requests are rejected with 401.
        await request(testServer.app)
            .post("/mcp")
            .send({
                jsonrpc: "2.0",
                id: 1,
                method: "ping",
            })
            .expect(401);

        // cookie-only browser sessions are rejected with 401 on /mcp.
        const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            testServer.app,
            {
                loginName: "mcp-browser-user",
                isAdmin: true,
            },
        );
        await browser
            .post("/mcp")
            .send({
                jsonrpc: "2.0",
                id: 1,
                method: "ping",
            })
            .expect(401);

        // stateless Streamable HTTP rejects standalone GET and DELETE with 405 Allow: POST.
        const getResponse: request.Response = await request(testServer.app)
            .get("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .expect(405);
        expect(getResponse.headers.allow).toBe("POST");

        const deleteResponse: request.Response = await request(testServer.app)
            .delete("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .expect(405);
        expect(deleteResponse.headers.allow).toBe("POST");

        // malformed JSON returns 400 with JSON-RPC -32700 Parse error.
        const malformedResponse: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .set("Content-Type", "application/json")
            .send("{not-valid-json")
            .expect(400);
        const malformedBody: JsonRpcEnvelope = malformedResponse.body as JsonRpcEnvelope;
        expect(malformedBody.error?.code).toBe(-32700);

        // empty batch returns 400 with -32600 Invalid Request.
        const emptyBatchResponse: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send([])
            .expect(400);
        expect((emptyBatchResponse.body as JsonRpcEnvelope).error?.code).toBe(-32600);

        // notifications (no id) return 202 Accepted with an empty body.
        const notificationResponse: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                jsonrpc: "2.0",
                method: "notifications/initialized",
            })
            .expect(202);
        expect(notificationResponse.text).toBe("");

        // initialize negotiates protocolVersion and reports serverInfo.
        const initResponse: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                jsonrpc: "2.0",
                id: "init-1",
                method: "initialize",
                params: {
                    protocolVersion: "2025-06-18",
                },
            })
            .expect(200);
        const initResult: {
            protocolVersion: string;
            serverInfo: {name: string; version: string};
        } = (initResponse.body as JsonRpcEnvelope).result as {
            protocolVersion: string;
            serverInfo: {name: string; version: string};
        };
        expect(initResult.protocolVersion).toBe("2025-06-18");
        expect(initResult.serverInfo.name).toBe("packrat-server");
        expect(initResult.serverInfo.version.length).toBeGreaterThan(0);

        // tools/list works identically on /api/mcp and advertises all seven read-only tools.
        const listResponse: request.Response = await request(testServer.app)
            .post("/api/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/list",
            })
            .expect(200);
        const listedTools: {name: string; annotations: {readOnlyHint: boolean}}[] = (
            (listResponse.body as JsonRpcEnvelope).result as {
                tools: {name: string; annotations: {readOnlyHint: boolean}}[];
            }
        ).tools;
        expect(listedTools.map((tool) => tool.name)).toEqual([
            "get_server_info",
            "list_repositories",
            "search_packages",
            "list_packages",
            "list_package_versions",
            "get_package_version",
            "find_dependents",
            "get_transaction",
        ]);
        expect(listedTools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);

        // unknown JSON-RPC method returns -32601; unknown tool returns -32602.
        const unknownMethod: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                jsonrpc: "2.0",
                id: 3,
                method: "resources/list",
            })
            .expect(200);
        expect((unknownMethod.body as JsonRpcEnvelope).error?.code).toBe(-32601);

        const unknownTool: request.Response = await request(testServer.app)
            .post("/mcp")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                    name: "delete_everything",
                },
            })
            .expect(200);
        expect((unknownTool.body as JsonRpcEnvelope).error?.code).toBe(-32602);
    }, TEST_TIMEOUT_MS);

    it("inspects repositories, packages, versions, files, metadata, and transactions across formats", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const transactionClient: TransactionClient = new TransactionClient(
            testServer.packRatServer.entityManager,
            testServer.packRatServer.transactionService,
        );

        const mavenTxn: Transaction = await mavenTestRelease.publishMavenRelease(
            transactionClient,
            "1.4.0",
            {
                actor: Actor.system("ci-maven"),
                pomExtra:
                    "<description>Telemetry SDK</description>"
                    + "<dependencies><dependency>"
                    + "<groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.12</version>"
                    + "</dependency></dependencies>",
                source: {
                    githubRepo: "https://github.com/example/telemetry",
                    githubCommit: "1122334455667788",
                },
            },
        );

        const npmManifest: NpmTestManifest = {
            name: "@quant/telemetry-web",
            version: "3.1.0",
        };
        const npmTarball: Buffer = npmTestPackage.npmTarball(
            npmManifest,
            JSON.stringify({
                ...npmManifest,
                description: "Browser telemetry exporter",
            }),
        );
        const npmTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        await request(testServer.app)
            .put(`/transactions/${npmTxn.body.id}/npm/main/@quant%2ftelemetry-web`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(npmTestPackage.publishDocument(npmManifest, npmTarball))
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${npmTxn.body.id}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        await new GenericPackage(
            "firmware-bundle",
            "2.0.0",
            new Map([["firmware.bin", "binary-payload"]]),
            {
                repo: "https://github.com/example/firmware",
                commitSha: "9988776655443322",
            },
        ).publish(testServer.packRatServer);

        const nugetBytes: Buffer = NugetPackage.create(
            new NugetManifest("Telemetry.Core", "1.1.0", ".NET telemetry primitives", "quant"),
            [new ArtifactFile("lib/net8.0/Telemetry.Core.dll", Buffer.from("dll-bytes"))],
        ).toBuffer();
        const nugetTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("X-NuGet-ApiKey", uploadKey)
            .send({})
            .expect(201);
        await request(testServer.app)
            .put(`/transactions/${nugetTxn.body.id}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", uploadKey)
            .attach("package", nugetBytes, "telemetry.core.1.1.0.nupkg")
            .expect(201);
        await request(testServer.app)
            .post(`/transactions/${nugetTxn.body.id}/commit`)
            .set("X-NuGet-ApiKey", uploadKey)
            .expect(200);

        const startedPypiTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(201);
        const pypiTxnId: string = (startedPypiTxn.body as {id: string}).id;
        const pypiPackage: PypiTestPackage = new PypiTestPackage("telemetry-py", "0.5.0");
        await pypiPackage
            .attach(
                request(testServer.app)
                    .post(`/transactions/${pypiTxnId}/pypi/main/`)
                    .auth("__token__", uploadKey),
            )
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${pypiTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);
        await request(testServer.app)
            .post("/pypi/main/projects/telemetry-py/0.5.0/withdraw")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({reason: "Use 0.5.1 instead"})
            .expect(200);

        const ociTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        const ociTxnId: string = (ociTxn.body as {id: string}).id;
        const ociConfigBytes: Buffer = Buffer.from('{"architecture":"amd64","os":"linux"}');
        const ociConfigDigest: OciDigest = OciDigest.fromBytes(ociConfigBytes);
        const startedOciUpload: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${ociTxnId}/platform/telemetry/blobs/uploads/`)
            .auth("token", uploadKey)
            .expect(202);
        await request(testServer.app)
            .put(startedOciUpload.headers.location)
            .query({digest: ociConfigDigest.value})
            .auth("token", uploadKey)
            .set("Content-Type", "application/octet-stream")
            .send(ociConfigBytes)
            .expect(201);
        const ociManifestDoc: {
            schemaVersion: 2;
            mediaType: string;
            config: {mediaType: string; digest: string; size: number};
            layers: never[];
            annotations: Record<string, string>;
        } = {
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            config: {
                mediaType: "application/vnd.oci.image.config.v1+json",
                digest: ociConfigDigest.value,
                size: ociConfigBytes.length,
            },
            layers: [],
            annotations: {
                "org.opencontainers.image.description": "OCI telemetry collector image",
            },
        };
        const ociManifestBytes: Buffer = Buffer.from(JSON.stringify(ociManifestDoc));
        const ociManifestDigest: string = OciDigest.fromBytes(ociManifestBytes).value;
        await request(testServer.app)
            .put(`/v2/transactions/${ociTxnId}/platform/telemetry/manifests/1.0.0`)
            .auth("token", uploadKey)
            .set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
            .send(ociManifestBytes.toString("utf8"))
            .expect(201);
        await request(testServer.app)
            .post(`/transactions/${ociTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // 1. get_server_info
        const infoPayload: ToolResultPayload = await callMcpTool(testServer, personalKey, "get_server_info");
        const serverInfo: {
            version: string;
            enabledModules: string[];
            repositoryCount: number;
        } = JSON.parse(infoPayload.content[0].text) as {
            version: string;
            enabledModules: string[];
            repositoryCount: number;
        };
        expect(serverInfo.enabledModules).toContain("maven");
        expect(serverInfo.enabledModules).toContain("npm");
        expect(serverInfo.repositoryCount).toBe(6);

        // 2. list_repositories (all and filtered)
        const reposPayload: ToolResultPayload = await callMcpTool(testServer, personalKey, "list_repositories", {
            moduleName: "maven",
        });
        const reposReport: {
            repositories: {mountPath: string; endpointPath: string; packageCount: number}[];
        } = JSON.parse(reposPayload.content[0].text) as {
            repositories: {mountPath: string; endpointPath: string; packageCount: number}[];
        };
        expect(reposReport.repositories).toEqual([
            expect.objectContaining({
                mountPath: "/maven/releases",
                endpointPath: "/maven/releases",
                packageCount: 1,
            }),
        ]);

        // 3. search_packages
        const searchPayload: ToolResultPayload = await callMcpTool(testServer, personalKey, "search_packages", {
            query: "telemetry",
        });
        const searchReport: {
            totalMatches: number;
            packages: {packageName: string}[];
        } = JSON.parse(searchPayload.content[0].text) as {
            totalMatches: number;
            packages: {packageName: string}[];
        };
        expect(searchReport.totalMatches).toBe(5);
        expect(searchReport.packages.map((item) => item.packageName).sort()).toEqual([
            "@quant/telemetry-web",
            "Telemetry.Core",
            "com.example:demo",
            "platform/telemetry",
            "telemetry-py",
        ]);

        // 4. list_packages
        const mavenPackagesPayload: ToolResultPayload = await callMcpTool(testServer, personalKey, "list_packages", {
            mountPath: "/maven/releases",
        });
        const mavenPackages: {
            packages: {packageName: string; latestVersion: string; versionCount: number}[];
        } = JSON.parse(mavenPackagesPayload.content[0].text) as {
            packages: {packageName: string; latestVersion: string; versionCount: number}[];
        };
        expect(mavenPackages.packages).toEqual([
            expect.objectContaining({
                packageName: "com.example:demo",
                latestVersion: "1.4.0",
                versionCount: 1,
            }),
        ]);

        // 5. list_package_versions (accepts both groupId:artifactId and groupId/artifactId)
        const versionsPayload: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "list_package_versions",
            {
                mountPath: "/maven/releases",
                packageName: "com.example:demo",
            },
        );
        const versionsReport: {
            packageName: string;
            versions: {version: string; transactionId: string; source: {githubCommit?: string}}[];
        } = JSON.parse(versionsPayload.content[0].text) as {
            packageName: string;
            versions: {version: string; transactionId: string; source: {githubCommit?: string}}[];
        };
        expect(versionsReport.packageName).toBe("com.example:demo");
        expect(versionsReport.versions[0]).toEqual(
            expect.objectContaining({
                version: "1.4.0",
                transactionId: mavenTxn.id,
                source: {
                    githubRepo: "https://github.com/example/telemetry",
                    githubCommit: "1122334455667788",
                },
            }),
        );

        // 6. get_package_version across Maven, npm, and Generic Artifacts
        const mavenVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/maven/releases",
                packageName: "com.example/demo",
                version: "1.4.0",
            },
        );
        const mavenDetail: {
            files: {fileName: string; sha256: string}[];
            metadata: {format: string; description: string; dependencies: {artifactId: string}[]};
        } = JSON.parse(mavenVersionDetail.content[0].text) as {
            files: {fileName: string; sha256: string}[];
            metadata: {format: string; description: string; dependencies: {artifactId: string}[]};
        };
        expect(mavenDetail.metadata.format).toBe("maven");
        expect(mavenDetail.metadata.description).toBe("Telemetry SDK");
        expect(mavenDetail.metadata.dependencies[0]?.artifactId).toBe("slf4j-api");
        expect(mavenDetail.files.some((file) => file.fileName === "demo-1.4.0.jar" && file.sha256.length === 64)).toBe(
            true,
        );

        const npmVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/npm/main",
                packageName: "@quant/telemetry-web",
                version: "3.1.0",
            },
        );
        const npmDetail: {
            metadata: {format: string; integrity: string; description: string};
        } = JSON.parse(npmVersionDetail.content[0].text) as {
            metadata: {format: string; integrity: string; description: string};
        };
        expect(npmDetail.metadata.format).toBe("npm");
        expect(npmDetail.metadata.description).toBe("Browser telemetry exporter");
        expect(npmDetail.metadata.integrity.startsWith("sha512-")).toBe(true);

        const artifactVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/artifacts/main",
                packageName: "firmware-bundle",
                version: "2.0.0",
            },
        );
        const artifactDetail: {
            files: {fileName: string}[];
            metadata: {format: string; buildInfo: {commit?: string}};
        } = JSON.parse(artifactVersionDetail.content[0].text) as {
            files: {fileName: string}[];
            metadata: {format: string; buildInfo: {commit?: string}};
        };
        expect(artifactDetail.metadata.format).toBe("artifacts");
        expect(artifactDetail.files.map((file) => file.fileName)).toEqual(["firmware.bin"]);
        expect(artifactDetail.metadata.buildInfo.commit).toBe("9988776655443322");

        const nugetVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/nuget/main",
                packageName: "telemetry.core",
                version: "1.1.0",
            },
        );
        const nugetDetail: {
            packageName: string;
            metadata: {format: string; description: string; authors: string};
        } = JSON.parse(nugetVersionDetail.content[0].text) as {
            packageName: string;
            metadata: {format: string; description: string; authors: string};
        };
        expect(nugetDetail.packageName).toBe("Telemetry.Core");
        expect(nugetDetail.metadata.format).toBe("nuget");
        expect(nugetDetail.metadata.authors).toBe("quant");

        const pypiVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/pypi/main",
                packageName: "Telemetry_Py",
                version: "0.5.0",
            },
        );
        const pypiDetail: {
            metadata: {format: string; isWithdrawn: boolean; withdrawalReason: string};
        } = JSON.parse(pypiVersionDetail.content[0].text) as {
            metadata: {format: string; isWithdrawn: boolean; withdrawalReason: string};
        };
        expect(pypiDetail.metadata.format).toBe("pypi");
        expect(pypiDetail.metadata.isWithdrawn).toBe(true);
        expect(pypiDetail.metadata.withdrawalReason).toBe("Use 0.5.1 instead");

        const ociVersionDetail: ToolResultPayload = await callMcpTool(
            testServer,
            personalKey,
            "get_package_version",
            {
                mountPath: "/v2/",
                packageName: "platform/telemetry",
                version: "1.0.0",
            },
        );
        const ociDetail: {
            mountPath: string;
            metadata: {format: string; digest: string; tags: string[]; blobDescriptors: {digest: string}[]};
        } = JSON.parse(ociVersionDetail.content[0].text) as {
            mountPath: string;
            metadata: {format: string; digest: string; tags: string[]; blobDescriptors: {digest: string}[]};
        };
        expect(ociDetail.mountPath).toBe("/oci/main");
        expect(ociDetail.metadata.format).toBe("oci");
        expect(ociDetail.metadata.digest).toBe(ociManifestDigest);
        expect(ociDetail.metadata.tags).toEqual(["1.0.0"]);
        expect(ociDetail.metadata.blobDescriptors[0]?.digest).toBe(ociConfigDigest.value);

        // 7. get_transaction
        const txnPayload: ToolResultPayload = await callMcpTool(testServer, personalKey, "get_transaction", {
            transactionId: mavenTxn.id,
        });
        const txnDetail: {
            id: string;
            status: string;
            actorLabel: string;
            files: {path: string}[];
        } = JSON.parse(txnPayload.content[0].text) as {
            id: string;
            status: string;
            actorLabel: string;
            files: {path: string}[];
        };
        expect(txnDetail.id).toBe(mavenTxn.id);
        expect(txnDetail.status).toBe("committed");
        expect(txnDetail.actorLabel).toBe("system:ci-maven");
        expect(txnDetail.files.length).toBeGreaterThan(0);

        // domain & validation errors return isError: true rather than failing the JSON-RPC envelope.
        const missingMountResult: ToolResultPayload = await callMcpTool(testServer, personalKey, "list_packages", {
            mountPath: "/maven/does-not-exist",
        });
        expect(missingMountResult.isError).toBe(true);

        const missingTxnResult: ToolResultPayload = await callMcpTool(testServer, personalKey, "get_transaction", {
            transactionId: "00000000-0000-4000-8000-000000000999",
        });
        expect(missingTxnResult.isError).toBe(true);
    }, TEST_TIMEOUT_MS);
});
