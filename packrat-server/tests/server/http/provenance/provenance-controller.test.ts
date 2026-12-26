// verifies build provenance across transactional publishes, post-publish PUT /api/provenance, write-once RBAC and
// administrator override rules, server-rendered UI links across all six package formats, and /mcp version inspection.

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

const TEST_TIMEOUT_MS: number = 20000;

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
// uploads an OCI config blob and image manifest under a tag and returns the immutable manifest digest.
async function publishOciImage(
    app: Express,
    apiKey: string,
    repositoryName: string,
    tag: string,
    annotations: Record<string, string> = {},
): Promise<string> {
    const configBytes: Buffer = Buffer.from(`{"architecture":"amd64","os":"linux","tag":"${tag}"}`);
    const configDigest: OciDigest = OciDigest.fromBytes(configBytes);
    const startedUpload: request.Response = await request(app)
        .post(`/v2/${repositoryName}/blobs/uploads/`)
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
    await request(app)
        .put(`/v2/${repositoryName}/manifests/${tag}`)
        .auth("token", apiKey)
        .set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
        .send(manifestBytes.toString("utf8"))
        .expect(201);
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

describe("Build provenance across transactions, PUT /api/provenance, UIs, and MCP", () => {
    it("records and renders clickable source, commit, and CI build links across all six package formats", async () => {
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

        // 1. Maven: provenance supplied on the publishing transaction (including buildUrl + buildLabel)
        await mavenTestRelease.publishMavenRelease(
            transactionClient,
            "1.4.0",
            {
                source: {
                    githubRepo: "https://github.com/quantgebra/telemetry-java",
                    githubCommit: "1122334455667788",
                    buildUrl: "https://github.com/quantgebra/telemetry-java/actions/runs/1001",
                    buildLabel: "Maven CI #14",
                },
            },
        );

        // 2. PyPI: initial provenance supplied directly in POST /transactions
        const startedPypiTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                githubRepo: "https://github.com/quantgebra/telemetry-py",
                githubCommit: "abcdef0123456789",
                buildUrl: "https://github.com/quantgebra/telemetry-py/actions/runs/2002",
                buildLabel: "Python Build #22",
            })
            .expect(201);
        expect(startedPypiTxn.body.source).toEqual({
            githubRepo: "https://github.com/quantgebra/telemetry-py",
            githubCommit: "abcdef0123456789",
            buildUrl: "https://github.com/quantgebra/telemetry-py/actions/runs/2002",
            buildLabel: "Python Build #22",
        });
        const pypiTxnId: string = (startedPypiTxn.body as {id: string}).id;
        await new PypiTestPackage("telemetry-py", "0.5.0")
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

        // 3. Generic Artifacts: buildinfo.json automatically populates repo + commit defaultSource, then PUT /api/provenance
        //    is refused for non-admins if transaction source is already set, or works when no transaction source was set.
        //    Verify buildinfo.json defaultSource populates catalog provenance automatically!
        await new GenericPackage(
            "firmware-bundle",
            "2.0.0",
            new Map([["firmware.bin", "binary-payload"]]),
            {
                repo: "https://github.com/quantgebra/firmware",
                commitSha: "9988776655443322",
            },
        ).publish(testServer.packRatServer);

        // 4. npm: published via native npm PUT, then provenance attached via PUT /api/provenance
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
        await request(testServer.app)
            .put("/npm/main/@quant%2ftelemetry-web")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(npmTestPackage.publishDocument(npmManifest, npmTarball))
            .expect(200);
        const npmProvenanceResponse: request.Response = await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                format: "npm",
                packageName: "@quant/telemetry-web",
                version: "3.1.0",
                githubRepo: "https://github.com/quantgebra/telemetry-web",
                githubCommit: "33445566778899aa",
                buildUrl: "https://github.com/quantgebra/telemetry-web/actions/runs/3003",
                buildLabel: "npm CI #31",
            })
            .expect(200);
        expect(npmProvenanceResponse.body).toEqual({
            status: "recorded",
            format: "npm",
            mountPath: "/npm/main",
            packageName: "@quant/telemetry-web",
            version: "3.1.0",
            digest: null,
            source: {
                githubRepo: "https://github.com/quantgebra/telemetry-web",
                githubCommit: "33445566778899aa",
                buildUrl: "https://github.com/quantgebra/telemetry-web/actions/runs/3003",
                buildLabel: "npm CI #31",
            },
        });

        // 5. NuGet: published via native v2 package push, then provenance attached via PUT /api/provenance (using default GitHub Actions label derivation)
        const nugetBytes: Buffer = NugetPackage.create(
            new NugetManifest("Telemetry.Core", "1.1.0", ".NET telemetry primitives", "quant"),
            [new ArtifactFile("lib/net8.0/Telemetry.Core.dll", Buffer.from("dll-bytes"))],
        ).toBuffer();
        await request(testServer.app)
            .put("/nuget/main/api/v2/package")
            .set("X-NuGet-ApiKey", uploadKey)
            .attach("package", nugetBytes, "telemetry.core.1.1.0.nupkg")
            .expect(201);
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                format: "nuget",
                packageName: "Telemetry.Core",
                version: "1.1.0",
                githubRepo: "https://github.com/quantgebra/telemetry-dotnet",
                githubCommit: "445566778899aabb",
                buildUrl: "https://github.com/quantgebra/telemetry-dotnet/actions/runs/4004",
            })
            .expect(200);

        // 6. OCI: manifest pushed with OCI source/revision annotations falls back to those annotations until explicit
        //    PUT /api/provenance attaches full repo + commit + CI build URL by tag!
        const ociDigest: string = await publishOciImage(
            testServer.app,
            uploadKey,
            "platform/telemetry",
            "0.1.0-69-96a97eb",
            {
                "org.opencontainers.image.source": "https://github.com/quantgebra/packrat",
                "org.opencontainers.image.revision": "96a97eb012345678",
            },
        );
        const beforeExplicitOci: {source: Record<string, string>} = await callMcpJson(
            testServer.app,
            personalKey,
            "get_package_version",
            {
                mountPath: "/oci/main",
                packageName: "platform/telemetry",
                version: "0.1.0-69-96a97eb",
            },
        );
        expect(beforeExplicitOci.source).toEqual({
            githubRepo: "https://github.com/quantgebra/packrat",
            githubCommit: "96a97eb012345678",
        });

        const ociProvenanceResponse: request.Response = await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                format: "oci",
                packageName: "platform/telemetry",
                version: "0.1.0-69-96a97eb",
                githubRepo: "https://github.com/quantgebra/packrat",
                githubCommit: "96a97eb012345678",
                buildUrl: "https://github.com/quantgebra/packrat/actions/runs/690069",
                buildLabel: "Verify and Publish #69",
            })
            .expect(200);
        expect(ociProvenanceResponse.body).toEqual({
            status: "recorded",
            format: "oci",
            mountPath: "/oci/main",
            packageName: "platform/telemetry",
            version: "0.1.0-69-96a97eb",
            digest: ociDigest,
            source: {
                githubRepo: "https://github.com/quantgebra/packrat",
                githubCommit: "96a97eb012345678",
                buildUrl: "https://github.com/quantgebra/packrat/actions/runs/690069",
                buildLabel: "Verify and Publish #69",
            },
        });

        // Verify HTML UI rendering across all six formats
        const mavenHtml: request.Response = await browser
            .get("/maven-ui/package/releases/com.example/demo/1.4.0")
            .expect(200);
        expect(mavenHtml.text).toContain('href="https://github.com/quantgebra/telemetry-java"');
        expect(mavenHtml.text).toContain('href="https://github.com/quantgebra/telemetry-java/commit/1122334455667788"');
        expect(mavenHtml.text).toContain('href="https://github.com/quantgebra/telemetry-java/actions/runs/1001"');
        expect(mavenHtml.text).toContain("Maven CI #14");

        const npmHtml: request.Response = await browser
            .get("/npm-ui/package/@quant%2ftelemetry-web")
            .expect(200);
        expect(npmHtml.text).toContain('href="https://github.com/quantgebra/telemetry-web"');
        expect(npmHtml.text).toContain('href="https://github.com/quantgebra/telemetry-web/commit/33445566778899aa"');
        expect(npmHtml.text).toContain('href="https://github.com/quantgebra/telemetry-web/actions/runs/3003"');
        expect(npmHtml.text).toContain("npm CI #31");

        const nugetHtml: request.Response = await browser
            .get("/nuget-ui/package/Telemetry.Core")
            .expect(200);
        expect(nugetHtml.text).toContain('href="https://github.com/quantgebra/telemetry-dotnet"');
        expect(nugetHtml.text).toContain('href="https://github.com/quantgebra/telemetry-dotnet/commit/445566778899aabb"');
        expect(nugetHtml.text).toContain('href="https://github.com/quantgebra/telemetry-dotnet/actions/runs/4004"');
        expect(nugetHtml.text).toContain("Actions run #4004");

        const pypiHtml: request.Response = await browser
            .get("/pypi-ui/project/telemetry-py")
            .expect(200);
        expect(pypiHtml.text).toContain('href="https://github.com/quantgebra/telemetry-py"');
        expect(pypiHtml.text).toContain('href="https://github.com/quantgebra/telemetry-py/commit/abcdef0123456789"');
        expect(pypiHtml.text).toContain('href="https://github.com/quantgebra/telemetry-py/actions/runs/2002"');
        expect(pypiHtml.text).toContain("Python Build #22");

        const artifactsHtml: request.Response = await browser
            .get("/artifacts-ui/package/firmware-bundle")
            .query({version: "2.0.0"})
            .expect(200);
        expect(artifactsHtml.text).toContain('href="https://github.com/quantgebra/firmware"');
        expect(artifactsHtml.text).toContain('href="https://github.com/quantgebra/firmware/commit/9988776655443322"');

        const ociHtml: request.Response = await browser
            .get("/oci-ui/repository/platform%2Ftelemetry")
            .expect(200);
        expect(ociHtml.text).toContain('href="https://github.com/quantgebra/packrat"');
        expect(ociHtml.text).toContain('href="https://github.com/quantgebra/packrat/commit/96a97eb012345678"');
        expect(ociHtml.text).toContain('href="https://github.com/quantgebra/packrat/actions/runs/690069"');
        expect(ociHtml.text).toContain("Verify and Publish #69");

        // Verify MCP get_package_version and list_package_versions report full provenance
        const mcpOciDetail: {source: Record<string, string>} = await callMcpJson(
            testServer.app,
            personalKey,
            "get_package_version",
            {
                mountPath: "/oci/main",
                packageName: "platform/telemetry",
                version: ociDigest,
            },
        );
        expect(mcpOciDetail.source).toEqual({
            githubRepo: "https://github.com/quantgebra/packrat",
            githubCommit: "96a97eb012345678",
            buildUrl: "https://github.com/quantgebra/packrat/actions/runs/690069",
            buildLabel: "Verify and Publish #69",
        });

        const mcpMavenVersions: {versions: Array<{version: string; source: Record<string, string>}>} = await callMcpJson(
            testServer.app,
            personalKey,
            "list_package_versions",
            {
                mountPath: "/maven/releases",
                packageName: "com.example:demo",
            },
        );
        expect(mcpMavenVersions.versions[0]?.source).toEqual({
            githubRepo: "https://github.com/quantgebra/telemetry-java",
            githubCommit: "1122334455667788",
            buildUrl: "https://github.com/quantgebra/telemetry-java/actions/runs/1001",
            buildLabel: "Maven CI #14",
        });
    }, TEST_TIMEOUT_MS);

    it("enforces scoped write permissions, write-once immutability for non-admins, Origin checks, and admin overrides", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const ociTeamAKey: string = await uploadKeyFixture.createUploadKey(
            testServer.packRatServer.database,
            "oci-team-a",
            ["/oci/main/team-a"],
        );
        const npmOnlyKey: string = await uploadKeyFixture.createUploadKey(
            testServer.packRatServer.database,
            "npm-only",
            ["/npm/main"],
        );
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const adminBrowser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {
                loginName: "provenance-admin",
                isAdmin: true,
            },
        );

        const digest: string = await publishOciImage(testServer.app, ociTeamAKey, "team-a/worker", "1.0.0");

        // Personal read-only/non-publisher key and wrong-scope publisher key are rejected with 403 provenance_forbidden
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${personalKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                githubCommit: "12345678",
            })
            .expect(403, {error: "provenance_forbidden"});

        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                githubCommit: "12345678",
            })
            .expect(403, {error: "provenance_forbidden"});

        // Validation errors and missing targets return 400 / 404 before mutating anything
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${ociTeamAKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
            })
            .expect(400, {error: "provenance_fields_required"});

        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${ociTeamAKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                buildUrl: "http://insecure.example/builds/1",
            })
            .expect(400, {error: "invalid_build_url"});

        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${ociTeamAKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "9.9.9",
                githubCommit: "12345678",
            })
            .expect(404, {error: "package_version_not_found"});

        // First write by scoped publisher succeeds (by digest)
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${ociTeamAKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: digest,
                githubRepo: "https://github.com/quantgebra/worker",
                githubCommit: "12345678",
            })
            .expect(200);

        // Second write by the same non-admin publisher is rejected with 409 provenance_already_set
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${ociTeamAKey}`)
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                githubRepo: "https://github.com/quantgebra/worker",
                githubCommit: "87654321",
            })
            .expect(409, {error: "provenance_already_set"});

        // Transactional npm publish that already carried provenance also blocks non-admin PUT /api/provenance
        const startedNpmTxn: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .send({githubCommit: "aaaa1111"})
            .expect(201);
        const npmTxnId: string = (startedNpmTxn.body as {id: string}).id;
        const npmManifest: NpmTestManifest = {
            name: "@quant/locked-pkg",
            version: "1.0.0",
        };
        const npmTarball: Buffer = npmTestPackage.npmTarball(npmManifest, JSON.stringify(npmManifest));
        await request(testServer.app)
            .put(`/transactions/${npmTxnId}/npm/main/@quant%2flocked-pkg`)
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .send(npmTestPackage.publishDocument(npmManifest, npmTarball))
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${npmTxnId}/commit`)
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .expect(200);

        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .send({
                format: "npm",
                packageName: "@quant/locked-pkg",
                version: "1.0.0",
                githubCommit: "bbbb2222",
            })
            .expect(409, {error: "provenance_already_set"});

        // Browser administrator requires matching Origin header, and once supplied can override existing provenance
        await adminBrowser
            .put("/api/provenance")
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                githubRepo: "https://github.com/quantgebra/worker",
                githubCommit: "87654321",
                buildUrl: "https://github.com/quantgebra/worker/actions/runs/555",
            })
            .expect(403, {error: "page_origin_required"});

        const adminOverrideResponse: request.Response = await adminBrowser
            .put("/api/provenance")
            .set("Host", "packrat.test")
            .set("Origin", "http://packrat.test")
            .send({
                format: "oci",
                packageName: "team-a/worker",
                version: "1.0.0",
                githubRepo: "https://github.com/quantgebra/worker",
                githubCommit: "87654321",
                buildUrl: "https://github.com/quantgebra/worker/actions/runs/555",
                buildLabel: "Corrected Build #55",
            })
            .expect(200);
        expect(adminOverrideResponse.body.source).toEqual({
            githubRepo: "https://github.com/quantgebra/worker",
            githubCommit: "87654321",
            buildUrl: "https://github.com/quantgebra/worker/actions/runs/555",
            buildLabel: "Corrected Build #55",
        });

        await testServer.packRatServer.auditService.drain();
        const updatedLogs: request.Response = await adminBrowser
            .get("/api/monitoring/logs")
            .query({action: "PROVENANCE_UPDATED"})
            .expect(200);
        expect(updatedLogs.body.items.length).toBe(2);

        const failedLogs: request.Response = await adminBrowser
            .get("/api/monitoring/logs")
            .query({action: "PROVENANCE_REQUEST_FAILED"})
            .expect(200);
        expect(failedLogs.body.items.length).toBeGreaterThanOrEqual(6);
    }, TEST_TIMEOUT_MS);

    it("falls back to Docker/OCI config.Labels across image manifests and OCI indexes, and renders provenance on /oci-ui list rows", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {loginName: "oci-config-labels-viewer"},
        );

        // Push a Docker Buildx-style OCI Image Index whose outer annotations are empty ({}) and whose child image
        // manifest stores org.opencontainers.image.* inside the config JSON blob's config.Labels.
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
            .post("/v2/bearpond/blobs/uploads/")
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
            .put(`/v2/bearpond/manifests/${childManifestDigest.value}`)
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
        const indexDigest: string = OciDigest.fromBytes(indexBytes).value;
        await request(testServer.app)
            .put("/v2/bearpond/manifests/0.1.0-70-93f810a")
            .auth("token", uploadKey)
            .set("Content-Type", "application/vnd.oci.image.index.v1+json")
            .send(indexBytes.toString("utf8"))
            .expect(201);

        // Before PUT /api/provenance: /oci-ui list page, /oci-ui/repository/bearpond, and /mcp all resolve repo,
        // commit, and description retroactively from config.Labels!
        const ociIndexBefore: request.Response = await browser.get("/oci-ui").expect(200);
        expect(ociIndexBefore.text).toContain("BearPond versioned dataset server");
        expect(ociIndexBefore.text).toContain('href="https://github.com/quantgebra/bearpond"');
        expect(ociIndexBefore.text).toContain(
            'href="https://github.com/quantgebra/bearpond/commit/93f810a1234567890abcdef1234567890abcdef1"',
        );

        const ociRepoBefore: request.Response = await browser.get("/oci-ui/repository/bearpond").expect(200);
        expect(ociRepoBefore.text).toContain("BearPond versioned dataset server");
        expect(ociRepoBefore.text).toContain(
            'href="https://github.com/quantgebra/bearpond/commit/93f810a1234567890abcdef1234567890abcdef1"',
        );

        const mcpBefore: {source: Record<string, string>} = await callMcpJson(
            testServer.app,
            personalKey,
            "get_package_version",
            {
                mountPath: "/oci/main",
                packageName: "bearpond",
                version: "0.1.0-70-93f810a",
            },
        );
        expect(mcpBefore.source).toEqual({
            githubRepo: "https://github.com/quantgebra/bearpond",
            githubCommit: "93f810a1234567890abcdef1234567890abcdef1",
        });

        // Write-once PUT /api/provenance is NOT blocked by config.Labels and adds the GitHub Actions workflow run link!
        await request(testServer.app)
            .put("/api/provenance")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({
                format: "oci",
                packageName: "bearpond",
                version: indexDigest,
                githubRepo: "https://github.com/quantgebra/bearpond",
                githubCommit: "93f810a1234567890abcdef1234567890abcdef1",
                buildUrl: "https://github.com/quantgebra/bearpond/actions/runs/998877",
                buildLabel: "CI and Publish #70",
            })
            .expect(200);

        const ociIndexAfter: request.Response = await browser.get("/oci-ui").expect(200);
        expect(ociIndexAfter.text).toContain('href="https://github.com/quantgebra/bearpond/actions/runs/998877"');
        expect(ociIndexAfter.text).toContain("CI and Publish #70");
    }, TEST_TIMEOUT_MS);
});
