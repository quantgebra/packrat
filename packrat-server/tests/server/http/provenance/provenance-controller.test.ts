// verifies strictly transactional build provenance (confirming post-commit PUT /api/provenance is removed), exact
// lockfile-resolved dependency indexing across all six package formats (including automatic Maven flattened-POM
// extraction and transactional OCI /v2/transactions/:id/<repo>/... promotion), clickable internal PackRat dependency
// links and reverse Used By tables on Level 3 UI pages, and /mcp get_package_version + find_dependents inspection.

import request from "supertest";
import type {Express} from "express";
import {afterAll, describe, expect, it} from "vitest";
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

const TEST_TIMEOUT_MS: number = 25000;

// =====================================================================================================================
// parsed JSON-RPC 2.0 response envelope from POST /mcp.
type McpEnvelope = {
    result?: {
        content: Array<{type: string; text: string}>;
        isError?: boolean;
    };
    error?: {
        code: number;
        message: string;
    };
};

// =====================================================================================================================
// resolved dependency entry returned by MCP get_package_version.
type McpResolvedDependency = {
    ecosystem: string;
    name: string;
    version: string;
    isDirect: boolean;
    integrity: string | null;
    scope: string | null;
    internalUrl: string | null;
};

// =====================================================================================================================
// reverse dependent entry returned by MCP get_package_version.usedBy and find_dependents.
type McpDependentItem = {
    mountPath: string;
    format: string;
    packageName: string;
    version: string;
    displayVersion: string;
    dependencyVersion: string;
    isDirect: boolean;
    url: string;
};

// =====================================================================================================================
// stages an OCI config blob and image manifest under one or more tags inside transactionId and returns its digest.
async function stageOciImage(
    app: Express,
    apiKey: string,
    transactionId: string,
    repositoryName: string,
    tags: string[],
    annotations: Record<string, string> = {},
): Promise<string> {
    const configBytes: Buffer = Buffer.from(`{"architecture":"amd64","os":"linux","tags":${JSON.stringify(tags)}}`);
    const configDigest: OciDigest = OciDigest.fromBytes(configBytes);
    const startedUpload: request.Response = await request(app)
        .post(`/v2/transactions/${transactionId}/${repositoryName}/blobs/uploads/`)
        .auth("token", apiKey)
        .expect(202);
    await request(app)
        .put(startedUpload.headers.location)
        .query({digest: configDigest.value})
        .auth("token", apiKey)
        .set("Content-Type", "application/octet-stream")
        .send(configBytes)
        .expect(201);

    const manifestDocument: {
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
            digest: configDigest.value,
            size: configBytes.length,
        },
        layers: [],
        annotations,
    };
    const manifestBytes: Buffer = Buffer.from(JSON.stringify(manifestDocument));
    const manifestDigest: string = OciDigest.fromBytes(manifestBytes).value;
    for (const tag of tags) {
        await request(app)
            .put(`/v2/transactions/${transactionId}/${repositoryName}/manifests/${tag}`)
            .auth("token", apiKey)
            .set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
            .send(manifestBytes.toString("utf8"))
            .expect(201);
    }
    return manifestDigest;
}

// =====================================================================================================================
// calls a read-only MCP tool and parses its JSON text payload.
async function callMcpJson<T>(
    app: Express,
    apiKey: string,
    toolName: string,
    toolArguments: Record<string, unknown>,
): Promise<T> {
    const response: request.Response = await request(app)
        .post("/mcp")
        .set("Authorization", `Bearer ${apiKey}`)
        .send({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
                name: toolName,
                arguments: toolArguments,
            },
        })
        .expect(200);
    const body: McpEnvelope = response.body as McpEnvelope;
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBeUndefined();
    const parsed: T = JSON.parse(body.result?.content[0]?.text ?? "{}") as T;
    return parsed;
}

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("Transactional build provenance and exact resolved dependencies across UIs and MCP", () => {
    it("removes post-commit PUT /api/provenance, seals provenance & resolved dependencies at transaction commit across all six formats, and renders internal links + Used By", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {loginName: "provenance-viewer"},
        );
        const transactionClient: TransactionClient = new TransactionClient(
            testServer.packRatServer.entityManager,
            testServer.packRatServer.transactionService,
        );

        // Post-commit PUT /api/provenance is completely removed (404)
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                format: "npm",
                packageName: "@quant/core",
                version: "1.0.0",
                githubCommit: "11223344",
            })
            .expect(404);

        // 1. Maven: flattened POM automatically extracts concrete non-test dependencies at commit
        await mavenTestRelease.publishMavenRelease(transactionClient, "1.4.0", {
            pomExtra:
                "<dependencies>"
                + "<dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.12</version></dependency>"
                + "<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.10.2</version><scope>test</scope></dependency>"
                + "</dependencies>",
            source: {
                githubRepo: "https://github.com/quantgebra/telemetry-java",
                githubCommit: "1122334455667788",
                buildUrl: "https://github.com/quantgebra/telemetry-java/actions/runs/1001",
                buildLabel: "Maven CI #14",
            },
        });

        // 2. PyPI: initial provenance + uv.lock resolved dependencies supplied on POST /transactions
        const startedPypiTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                githubRepo: "https://github.com/quantgebra/telemetry-py",
                githubCommit: "abcdef0123456789",
                buildUrl: "https://github.com/quantgebra/telemetry-py/actions/runs/2002",
                buildLabel: "Python Build #22",
                dependencies: [
                    {
                        format: "pypi",
                        packageName: "telemetry-py",
                        version: "0.5.0",
                        dependencies: [
                            {
                                ecosystem: "pypi",
                                name: "httpx",
                                version: "0.27.2",
                                isDirect: true,
                                integrity: "sha256:aaaa1111",
                            },
                            {
                                ecosystem: "pypi",
                                name: "anyio",
                                version: "4.6.0",
                                isDirect: false,
                                integrity: "sha256:bbbb2222",
                            },
                        ],
                    },
                ],
            })
            .expect(201);
        const pypiTxnId: string = (startedPypiTxn.body as {id: string}).id;
        await new PypiTestPackage("telemetry-py", "0.5.0")
            .attach(request(testServer.app).post(`/transactions/${pypiTxnId}/pypi/main/`).auth("__token__", uploadKey))
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${pypiTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // 3. Generic Artifacts: buildinfo.json defaultSource populates catalog provenance
        await new GenericPackage(
            "firmware-bundle",
            "2.0.0",
            new Map([["firmware.bin", "binary-payload"]]),
            {
                repo: "https://github.com/quantgebra/firmware",
                commitSha: "9988776655443322",
            },
        ).publish(testServer.packRatServer);

        // 4. npm: workspace monorepo publishing @quant/workdog-core and @quant/telemetry-web together in one
        //    transaction, attaching provenance + pnpm-lock.yaml resolved dependencies via PATCH /transactions/:id/metadata
        const startedNpmTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        const npmTxnId: string = (startedNpmTxn.body as {id: string}).id;

        const coreManifest: NpmTestManifest = {
            name: "@quant/workdog-core",
            version: "3.1.0",
        };
        await request(testServer.app)
            .put(`/transactions/${npmTxnId}/npm/main/@quant%2fworkdog-core`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(
                npmTestPackage.publishDocument(
                    coreManifest,
                    npmTestPackage.npmTarball(
                        coreManifest,
                        JSON.stringify({
                            ...coreManifest,
                            description: "Core WorkDog runtime",
                        }),
                    ),
                ),
            )
            .expect(200);

        const webManifest: NpmTestManifest = {
            name: "@quant/telemetry-web",
            version: "3.1.0",
        };
        await request(testServer.app)
            .put(`/transactions/${npmTxnId}/npm/main/@quant%2ftelemetry-web`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(
                npmTestPackage.publishDocument(
                    webManifest,
                    npmTestPackage.npmTarball(
                        webManifest,
                        JSON.stringify({
                            ...webManifest,
                            description: "Browser telemetry exporter",
                            dependencies: {
                                "@quant/workdog-core": "^3.0.0",
                                zod: "^3.23.0",
                            },
                        }),
                    ),
                ),
            )
            .expect(200);

        // Verify unmatched_dependency_bundle refuses commit without closing the transaction
        await request(testServer.app)
            .patch(`/transactions/${npmTxnId}/metadata`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                githubRepo: "https://github.com/quantgebra/telemetry-web",
                githubCommit: "33445566778899aa",
                buildUrl: "https://github.com/quantgebra/telemetry-web/actions/runs/3003",
                buildLabel: "npm CI #31",
                dependencies: [
                    {
                        format: "npm",
                        packageName: "@quant/nonexistent-pkg",
                        version: "9.9.9",
                        dependencies: [],
                    },
                ],
            })
            .expect(200);
        const unmatchedCommit: request.Response = await request(testServer.app)
            .post(`/transactions/${npmTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(400);
        expect(unmatchedCommit.body.error).toBe("unmatched_dependency_bundle");

        // Replace with valid dependency bundles and commit
        await request(testServer.app)
            .patch(`/transactions/${npmTxnId}/metadata`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                dependencies: [
                    {
                        format: "npm",
                        packageName: "@quant/workdog-core",
                        version: "3.1.0",
                        dependencies: [
                            {
                                ecosystem: "npm",
                                name: "zod",
                                version: "3.23.8",
                                isDirect: true,
                                integrity: "sha512-zodhash==",
                            },
                        ],
                    },
                    {
                        format: "npm",
                        packageName: "@quant/telemetry-web",
                        version: "3.1.0",
                        dependencies: [
                            {
                                ecosystem: "npm",
                                name: "@quant/workdog-core",
                                version: "3.1.0",
                                isDirect: true,
                            },
                            {
                                ecosystem: "npm",
                                name: "zod",
                                version: "3.23.8",
                                isDirect: false,
                                integrity: "sha512-zodhash==",
                            },
                        ],
                    },
                ],
            })
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${npmTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // Once committed, PATCH /transactions/:id/metadata is sealed (409 transaction_not_open)
        const sealedPatch: request.Response = await request(testServer.app)
            .patch(`/transactions/${npmTxnId}/metadata`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({githubCommit: "deadbeef"})
            .expect(409);
        expect(sealedPatch.body.error).toBe("transaction_not_open");

        // 5. NuGet: transactional push + packages.lock.json resolved dependencies
        const startedNugetTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                githubRepo: "https://github.com/quantgebra/telemetry-dotnet",
                githubCommit: "445566778899aabb",
                buildUrl: "https://github.com/quantgebra/telemetry-dotnet/actions/runs/4004",
            })
            .expect(201);
        const nugetTxnId: string = (startedNugetTxn.body as {id: string}).id;
        const nugetBytes: Buffer = NugetPackage.create(
            new NugetManifest("Telemetry.Core", "1.1.0", ".NET telemetry primitives", "quant"),
            [new ArtifactFile("lib/net8.0/Telemetry.Core.dll", Buffer.from("dll-bytes"))],
        ).toBuffer();
        await request(testServer.app)
            .put(`/transactions/${nugetTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", uploadKey)
            .attach("package", nugetBytes, "telemetry.core.1.1.0.nupkg")
            .expect(201);
        await request(testServer.app)
            .patch(`/transactions/${nugetTxnId}/metadata`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                dependencies: [
                    {
                        format: "nuget",
                        packageName: "Telemetry.Core",
                        version: "1.1.0",
                        dependencies: [
                            {
                                ecosystem: "nuget",
                                name: "System.Text.Json",
                                version: "8.0.5",
                                isDirect: true,
                                integrity: "sha512-stjhash==",
                            },
                        ],
                    },
                ],
            })
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${nugetTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // 6. OCI: image staged under /v2/transactions/:id/platform/pacedog with version + main tags, depending on
        //    @quant/workdog-core@3.1.0 and com.example:demo@1.4.0, promoted atomically at commit!
        const startedOciTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                githubRepo: "https://github.com/quantgebra/pacedog",
                githubCommit: "96a97eb012345678",
                buildUrl: "https://github.com/quantgebra/pacedog/actions/runs/690069",
                buildLabel: "Verify and Publish #69",
            })
            .expect(201);
        const ociTxnId: string = (startedOciTxn.body as {id: string}).id;
        const ociDigest: string = await stageOciImage(
            testServer.app,
            uploadKey,
            ociTxnId,
            "platform/pacedog",
            ["0.1.0-69-96a97eb", "main"],
        );
        // Attach OCI dependencies referencing the staged tag ("0.1.0-69-96a97eb"); commit normalizes to sha256:... digest
        await request(testServer.app)
            .patch(`/transactions/${ociTxnId}/metadata`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                dependencies: [
                    {
                        format: "oci",
                        packageName: "platform/pacedog",
                        version: "0.1.0-69-96a97eb",
                        dependencies: [
                            {
                                ecosystem: "npm",
                                name: "@quant/workdog-core",
                                version: "3.1.0",
                                isDirect: true,
                            },
                            {
                                ecosystem: "maven",
                                name: "com.example:demo",
                                version: "1.4.0",
                                isDirect: true,
                            },
                            {
                                ecosystem: "npm",
                                name: "express",
                                version: "5.1.0",
                                isDirect: true,
                                integrity: "sha512-express==",
                            },
                        ],
                    },
                ],
            })
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${ociTxnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // Verify HTML UI rendering of provenance, Resolved Build Dependencies (with internal links), and Used By
        const mavenHtml: request.Response = await browser
            .get("/maven-ui/package/releases/com.example/demo/1.4.0")
            .expect(200);
        expect(mavenHtml.text).toContain('href="https://github.com/quantgebra/telemetry-java"');
        expect(mavenHtml.text).toContain('href="https://github.com/quantgebra/telemetry-java/actions/runs/1001"');
        expect(mavenHtml.text).toContain("Maven CI #14");
        expect(mavenHtml.text).toContain("slf4j-api");
        // Used By on com.example:demo@1.4.0 shows the OCI container platform/pacedog!
        expect(mavenHtml.text).toContain("Used By");
        expect(mavenHtml.text).toContain("platform/pacedog");
        expect(mavenHtml.text).toContain('href="/oci-ui/repository/platform%2Fpacedog/version/0.1.0-69-96a97eb"');

        const coreNpmHtml: request.Response = await browser
            .get("/npm-ui/package/@quant%2fworkdog-core/version/3.1.0")
            .expect(200);
        expect(coreNpmHtml.text).toContain("Used By");
        expect(coreNpmHtml.text).toContain("@quant/telemetry-web");
        expect(coreNpmHtml.text).toContain("platform/pacedog");

        const webNpmHtml: request.Response = await browser
            .get("/npm-ui/package/@quant%2ftelemetry-web/version/3.1.0")
            .expect(200);
        expect(webNpmHtml.text).toContain('href="https://github.com/quantgebra/telemetry-web/actions/runs/3003"');
        expect(webNpmHtml.text).toContain("Resolved Lockfile Dependencies");
        // Internal dependency links directly to @quant/workdog-core's PackRat UI page!
        expect(webNpmHtml.text).toContain('href="/npm-ui/package/@quant/workdog-core/version/3.1.0"');

        const nugetHtml: request.Response = await browser
            .get("/nuget-ui/package/Telemetry.Core/version/1.1.0")
            .expect(200);
        expect(nugetHtml.text).toContain('href="https://github.com/quantgebra/telemetry-dotnet/actions/runs/4004"');
        expect(nugetHtml.text).toContain("System.Text.Json");

        const pypiHtml: request.Response = await browser
            .get("/pypi-ui/project/telemetry-py/version/0.5.0")
            .expect(200);
        expect(pypiHtml.text).toContain("Python Build #22");
        expect(pypiHtml.text).toContain("httpx");
        expect(pypiHtml.text).toContain("anyio");

        const artifactsHtml: request.Response = await browser
            .get("/artifacts-ui/package/firmware-bundle/version/2.0.0")
            .expect(200);
        expect(artifactsHtml.text).toContain('href="https://github.com/quantgebra/firmware/commit/9988776655443322"');

        const ociVersionHtml: request.Response = await browser
            .get("/oci-ui/repository/platform%2Fpacedog/version/0.1.0-69-96a97eb")
            .expect(200);
        expect(ociVersionHtml.text).toContain('href="https://github.com/quantgebra/pacedog/actions/runs/690069"');
        expect(ociVersionHtml.text).toContain("Verify and Publish #69");
        expect(ociVersionHtml.text).toContain("Resolved Lockfile Dependencies");
        expect(ociVersionHtml.text).toContain('href="/npm-ui/package/@quant/workdog-core/version/3.1.0"');
        expect(ociVersionHtml.text).toContain('href="/maven-ui/package/releases/com.example/demo/1.4.0"');

        // Verify MCP get_package_version and find_dependents
        const mcpOciDetail: {
            source: Record<string, string>;
            resolvedDependencies: McpResolvedDependency[];
        } = await callMcpJson(testServer.app, personalKey, "get_package_version", {
            mountPath: "/oci/main",
            packageName: "platform/pacedog",
            version: ociDigest,
        });
        expect(mcpOciDetail.source).toEqual({
            githubRepo: "https://github.com/quantgebra/pacedog",
            githubCommit: "96a97eb012345678",
            buildUrl: "https://github.com/quantgebra/pacedog/actions/runs/690069",
            buildLabel: "Verify and Publish #69",
        });
        expect(mcpOciDetail.resolvedDependencies).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ecosystem: "npm",
                    name: "@quant/workdog-core",
                    version: "3.1.0",
                    isDirect: true,
                    internalUrl: "/npm-ui/package/@quant/workdog-core/version/3.1.0",
                }),
                expect.objectContaining({
                    ecosystem: "maven",
                    name: "com.example:demo",
                    version: "1.4.0",
                    isDirect: true,
                    internalUrl: "/maven-ui/package/releases/com.example/demo/1.4.0",
                }),
            ]),
        );

        // Maven POM test-scoped junit-jupiter was excluded from resolvedDependencies
        const mcpMavenDetail: {
            resolvedDependencies: McpResolvedDependency[];
            usedBy: McpDependentItem[];
        } = await callMcpJson(testServer.app, personalKey, "get_package_version", {
            mountPath: "/maven/releases",
            packageName: "com.example:demo",
            version: "1.4.0",
        });
        expect(mcpMavenDetail.resolvedDependencies.map((dep) => dep.name)).toEqual(["org.slf4j:slf4j-api"]);
        expect(mcpMavenDetail.usedBy.map((dep) => dep.packageName)).toEqual(["platform/pacedog"]);

        const dependentsBeforeDelete: {
            totalMatches: number;
            dependents: McpDependentItem[];
        } = await callMcpJson(testServer.app, personalKey, "find_dependents", {
            ecosystem: "npm",
            packageName: "@quant/workdog-core",
            version: "3.1.0",
        });
        expect(dependentsBeforeDelete.totalMatches).toBe(2);
        expect(dependentsBeforeDelete.dependents.map((item) => item.packageName).sort()).toEqual([
            "@quant/telemetry-web",
            "platform/pacedog",
        ]);

        // Soft-deleting the unpulled OCI repository cleans up its artifact_dependencies rows
        await request(testServer.app)
            .delete("/api/oci/repositories/platform/pacedog")
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        const dependentsAfterDelete: {
            totalMatches: number;
            dependents: McpDependentItem[];
        } = await callMcpJson(testServer.app, personalKey, "find_dependents", {
            ecosystem: "npm",
            packageName: "@quant/workdog-core",
            version: "3.1.0",
        });
        expect(dependentsAfterDelete.totalMatches).toBe(1);
        expect(dependentsAfterDelete.dependents.map((item) => item.packageName)).toEqual(["@quant/telemetry-web"]);
    }, TEST_TIMEOUT_MS);

    it("falls back to Docker/OCI config.Labels across image manifests and OCI indexes when transaction provenance was omitted", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {loginName: "oci-config-labels-viewer"},
        );

        const startedTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        const txnId: string = (startedTxn.body as {id: string}).id;

        const configBytes: Buffer = Buffer.from(
            JSON.stringify({
                architecture: "amd64",
                os: "linux",
                config: {
                    Labels: {
                        "org.opencontainers.image.source": "https://github.com/quantgebra/bearpond",
                        "org.opencontainers.image.revision": "93f810a1234567890abcdef1234567890abcdef1",
                        "org.opencontainers.image.description": "BearPond versioned dataset server",
                    },
                },
            }),
        );
        const configDigest: OciDigest = OciDigest.fromBytes(configBytes);
        const startedBlob: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${txnId}/bearpond/blobs/uploads/`)
            .auth("token", uploadKey)
            .expect(202);
        await request(testServer.app)
            .put(startedBlob.headers.location)
            .query({digest: configDigest.value})
            .auth("token", uploadKey)
            .set("Content-Type", "application/octet-stream")
            .send(configBytes)
            .expect(201);

        const childManifestBytes: Buffer = Buffer.from(
            JSON.stringify({
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                config: {
                    mediaType: "application/vnd.oci.image.config.v1+json",
                    digest: configDigest.value,
                    size: configBytes.length,
                },
                layers: [],
            }),
        );
        const childManifestDigest: OciDigest = OciDigest.fromBytes(childManifestBytes);
        await request(testServer.app)
            .put(`/v2/transactions/${txnId}/bearpond/manifests/${childManifestDigest.value}`)
            .auth("token", uploadKey)
            .set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
            .send(childManifestBytes.toString("utf8"))
            .expect(201);

        const indexBytes: Buffer = Buffer.from(
            JSON.stringify({
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.index.v1+json",
                manifests: [
                    {
                        mediaType: "application/vnd.oci.image.manifest.v1+json",
                        digest: childManifestDigest.value,
                        size: childManifestBytes.length,
                    },
                ],
            }),
        );
        await request(testServer.app)
            .put(`/v2/transactions/${txnId}/bearpond/manifests/0.1.0-70-93f810a`)
            .auth("token", uploadKey)
            .set("Content-Type", "application/vnd.oci.image.index.v1+json")
            .send(indexBytes.toString("utf8"))
            .expect(201);

        await request(testServer.app)
            .post(`/transactions/${txnId}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        const ociIndexPage: request.Response = await browser.get("/oci-ui").expect(200);
        expect(ociIndexPage.text).toContain("BearPond versioned dataset server");
        expect(ociIndexPage.text).toContain('href="https://github.com/quantgebra/bearpond"');
        expect(ociIndexPage.text).toContain(
            'href="https://github.com/quantgebra/bearpond/commit/93f810a1234567890abcdef1234567890abcdef1"',
        );

        const mcpDetail: {source: Record<string, string>} = await callMcpJson(
            testServer.app,
            personalKey,
            "get_package_version",
            {
                mountPath: "/oci/main",
                packageName: "bearpond",
                version: "0.1.0-70-93f810a",
            },
        );
        expect(mcpDetail.source).toEqual({
            githubRepo: "https://github.com/quantgebra/bearpond",
            githubCommit: "93f810a1234567890abcdef1234567890abcdef1",
        });
    }, TEST_TIMEOUT_MS);
});
