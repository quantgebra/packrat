// the OCI registry contract, exercised through real HTTP requests, generated credentials and content digests.
import request from "supertest";
import type {Express} from "express";
import {afterAll, describe, expect, it} from "vitest";
import {OciDigest} from "@/modules/oci/oci-digest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// ---------------------------------------------------------------------------------------------------------------------
// push bytes through a real resumable upload and return their digest.
async function uploadBlob(
    app: Express,
    key: string,
    repositoryName: string,
    bytes: Buffer,
    splitAt: number = Math.floor(bytes.length / 2),
): Promise<OciDigest> {
    const digest: OciDigest = OciDigest.fromBytes(bytes);
    const started: request.Response = await request(app)
        .post(`/v2/${repositoryName}/blobs/uploads/`)
        .auth("token", key)
        .expect(202);
    const location: string = started.headers.location;
    const firstChunk: Buffer = bytes.subarray(0, splitAt);
    if (firstChunk.length > 0) {
        await request(app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Range", `bytes 0-${firstChunk.length - 1}`)
            .send(firstChunk)
            .expect(202);
    }
    await request(app)
        .put(location)
        .query({digest: digest.value})
        .auth("token", key)
        .set("Content-Type", "application/octet-stream")
        .send(bytes.subarray(splitAt))
        .expect(201);
    return digest;
}

// ---------------------------------------------------------------------------------------------------------------------
// publish manifest bytes with a client-supplied media type and return their digest.
async function publishManifest(
    app: Express,
    key: string,
    repositoryName: string,
    reference: string,
    document: unknown,
    mediaType: string,
): Promise<string> {
    const bytes: Buffer = Buffer.from(JSON.stringify(document));
    const digest: string = OciDigest.fromBytes(bytes).value;
    const response: request.Response = await request(app)
        .put(`/v2/${repositoryName}/manifests/${reference}`)
        .auth("token", key)
        .set("Content-Type", mediaType)
        .send(bytes.toString("utf8"));
    expect(response.status, response.text).toBe(201);
    expect(response.headers["docker-content-digest"]).toBe(digest);
    return digest;
}

// ---------------------------------------------------------------------------------------------------------------------
// read the protocol error code from an OCI error envelope.
function errorCode(response: request.Response): string {
    const result: string = response.body.errors[0].code;
    return result;
}

afterAll(async () => {
    await testUtils.testDatabase.close();
});

describe("OCI distribution registry", () => {
    it("requires authentication and limits writes to the OCI upload-key scope", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const wrongScopeKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "npm-only", ["/npm/main"]);
        const ociKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "oci-only", ["/oci/main"]);

        await request(testServer.app).get("/v2/").expect(401).expect("WWW-Authenticate", /Basic/);
        await request(testServer.app).get("/v2/").auth("token", personalKey).expect(200, {});
        const denied: request.Response = await request(testServer.app)
            .post("/v2/team/app/blobs/uploads/")
            .auth("token", personalKey)
            .expect(403);
        expect(errorCode(denied)).toBe("DENIED");
        await request(testServer.app).post("/v2/team/app/blobs/uploads/").auth("token", wrongScopeKey).expect(403);

        const started: request.Response = await request(testServer.app)
            .post("/v2/team/app/blobs/uploads/")
            .auth("token", ociKey)
            .expect(202)
            .expect("Docker-Distribution-API-Version", "registry/2.0");
        const location: string = started.headers.location;
        expect(location).toMatch(/^\/v2\/team\/app\/blobs\/uploads\/[0-9a-f-]{36}$/);
        expect(started.headers["docker-upload-uuid"]).toBe(location.split("/").pop());
        await request(testServer.app).get(location).auth("token", ociKey).expect(204).expect("Range", "0-0");
        await request(testServer.app).delete(location).auth("token", ociKey).expect(204);
        const cancelled: request.Response = await request(testServer.app).get(location).auth("token", ociKey).expect(404);
        expect(errorCode(cancelled)).toBe("BLOB_UPLOAD_UNKNOWN");
    });

    it("resumes blob uploads, checks offsets and digests, and serves byte ranges", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const bytes: Buffer = Buffer.from("oci-layer-content");
        const digest: OciDigest = OciDigest.fromBytes(bytes);
        const started: request.Response = await request(testServer.app)
            .post("/v2/team/app/blobs/uploads/")
            .auth("token", key)
            .expect(202);
        const location: string = started.headers.location;

        const wrongOffset: request.Response = await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Range", "bytes 2-4")
            .send(bytes.subarray(0, 3))
            .expect(416);
        expect(errorCode(wrongOffset)).toBe("BLOB_UPLOAD_INVALID");
        await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Range", "bytes 0-8")
            .send(bytes.subarray(0, 9))
            .expect(202)
            .expect("Range", "0-8");
        await request(testServer.app)
            .put(location)
            .query({digest: `sha256:${"0".repeat(64)}`})
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(bytes.subarray(9))
            .expect(400);
        await request(testServer.app)
            .put(location)
            .query({digest: digest.value})
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .expect(201)
            .expect("Location", `/v2/team/app/blobs/${digest.value}`)
            .expect("Docker-Content-Digest", digest.value);
        await request(testServer.app).get(location).auth("token", key).expect(404);

        await request(testServer.app)
            .get(`/v2/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Length", String(bytes.length))
            .expect("Accept-Ranges", "bytes")
            .expect("Docker-Content-Digest", digest.value)
            .expect(bytes);
        await request(testServer.app)
            .head(`/v2/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Length", String(bytes.length));
        const range: request.Response = await request(testServer.app)
            .get(`/v2/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .set("Range", "bytes=4-8")
            .expect(206)
            .expect("Content-Range", `bytes 4-8/${bytes.length}`)
            .expect(bytes.subarray(4, 9));
        expect(range.body).toEqual(bytes.subarray(4, 9));
        await request(testServer.app)
            .get(`/v2/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .set("Range", `bytes=${bytes.length}-`)
            .expect(416);
        const unknown: request.Response = await request(testServer.app)
            .get(`/v2/team/app/blobs/sha256:${"1".repeat(64)}`)
            .auth("token", key)
            .expect(404);
        expect(errorCode(unknown)).toBe("BLOB_UNKNOWN");

        await request(testServer.app)
            .post("/v2/team/app/blobs/uploads/")
            .query({digest: digest.value})
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(201);
    });

    it("publishes manifests, multi-architecture indexes and mutable tags with checked references", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const repositoryName: string = "team/application";
        const layer: Buffer = Buffer.from("shared-layer");
        const layerDigest: OciDigest = await uploadBlob(testServer.app, key, repositoryName, layer);
        const firstConfig: Buffer = Buffer.from(JSON.stringify({architecture: "amd64", os: "linux"}));
        const secondConfig: Buffer = Buffer.from(JSON.stringify({architecture: "arm64", os: "linux"}));
        const firstConfigDigest: OciDigest = await uploadBlob(testServer.app, key, repositoryName, firstConfig);
        const secondConfigDigest: OciDigest = await uploadBlob(testServer.app, key, repositoryName, secondConfig);
        const imageMediaType: string = "application/vnd.oci.image.manifest.v1+json";
        const firstManifest: unknown = {
            schemaVersion: 2,
            mediaType: imageMediaType,
            config: {
                mediaType: "application/vnd.oci.image.config.v1+json",
                digest: firstConfigDigest.value,
                size: firstConfig.length,
            },
            layers: [
                {
                    mediaType: "application/vnd.oci.image.layer.v1.tar",
                    digest: layerDigest.value,
                    size: layer.length,
                },
            ],
        };
        const secondManifest: unknown = {
            schemaVersion: 2,
            mediaType: imageMediaType,
            config: {
                mediaType: "application/vnd.oci.image.config.v1+json",
                digest: secondConfigDigest.value,
                size: secondConfig.length,
            },
            layers: [
                {
                    mediaType: "application/vnd.oci.image.layer.v1.tar",
                    digest: layerDigest.value,
                    size: layer.length,
                },
            ],
        };
        const firstDigest: string = await publishManifest(testServer.app, key, repositoryName, "latest", firstManifest, imageMediaType);
        const firstBytes: Buffer = Buffer.from(JSON.stringify(firstManifest));
        const firstResponse: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/manifests/latest`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Type", imageMediaType)
            .expect("Docker-Content-Digest", firstDigest);
        expect(firstResponse.body).toEqual(firstManifest);
        await request(testServer.app)
            .head(`/v2/${repositoryName}/manifests/${firstDigest}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Length", String(firstBytes.length));

        const secondDigest: string = await publishManifest(testServer.app, key, repositoryName, "latest", secondManifest, imageMediaType);
        const secondBytes: Buffer = Buffer.from(JSON.stringify(secondManifest));
        const movedResponse: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/manifests/latest`)
            .auth("token", key)
            .expect(200);
        expect(movedResponse.body).toEqual(secondManifest);
        const immutableResponse: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/manifests/${firstDigest}`)
            .auth("token", key)
            .expect(200);
        expect(immutableResponse.body).toEqual(firstManifest);

        const indexMediaType: string = "application/vnd.oci.image.index.v1+json";
        const index: unknown = {
            schemaVersion: 2,
            mediaType: indexMediaType,
            manifests: [
                {
                    mediaType: imageMediaType,
                    digest: firstDigest,
                    size: firstBytes.length,
                    platform: {architecture: "amd64", os: "linux"},
                },
                {
                    mediaType: imageMediaType,
                    digest: secondDigest,
                    size: secondBytes.length,
                    platform: {architecture: "arm64", os: "linux"},
                },
            ],
        };
        await publishManifest(testServer.app, key, repositoryName, "multi", index, indexMediaType);
        const indexResponse: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/manifests/multi`)
            .auth("token", key)
            .expect(200);
        expect(indexResponse.body).toEqual(index);

        const signature: unknown = {
            schemaVersion: 2,
            mediaType: imageMediaType,
            artifactType: "application/vnd.example.signature.v1",
            config: {
                mediaType: "application/vnd.oci.image.config.v1+json",
                digest: firstConfigDigest.value,
                size: firstConfig.length,
            },
            layers: [],
            subject: {
                mediaType: imageMediaType,
                digest: firstDigest,
                size: firstBytes.length,
            },
        };
        const signatureDigest: string = await publishManifest(
            testServer.app,
            key,
            repositoryName,
            "signature",
            signature,
            imageMediaType,
        );
        const referrers: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/referrers/${firstDigest}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Type", "application/vnd.oci.image.index.v1+json");
        expect(referrers.body.manifests).toHaveLength(1);
        expect(referrers.body.manifests[0]).toMatchObject({
            digest: signatureDigest,
            artifactType: "application/vnd.example.signature.v1",
        });
        await request(testServer.app)
            .get(`/v2/${repositoryName}/referrers/${firstDigest}`)
            .query({artifactType: "application/vnd.example.signature.v1"})
            .auth("token", key)
            .expect(200)
            .expect("OCI-Filters-Applied", "artifactType");
        await request(testServer.app)
            .get(`/v2/${repositoryName}/referrers/${firstDigest}`)
            .query({artifactType: "application/vnd.example.other.v1"})
            .auth("token", key)
            .expect(200, {
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.index.v1+json",
                manifests: [],
            });
        await request(testServer.app)
            .get(`/v2/${repositoryName}/referrers/sha256:${"f".repeat(64)}`)
            .auth("token", key)
            .expect(200, {
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.index.v1+json",
                manifests: [],
            });

        const firstPage: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/tags/list`)
            .query({n: 1})
            .auth("token", key)
            .expect(200, {name: repositoryName, tags: ["latest"]});
        expect(firstPage.headers.link).toContain("last=latest");
        await request(testServer.app)
            .get(`/v2/${repositoryName}/tags/list`)
            .query({n: 1, last: "latest"})
            .auth("token", key)
            .expect(200, {name: repositoryName, tags: ["multi"]});

        const unknownLayer: unknown = {
            schemaVersion: 2,
            mediaType: imageMediaType,
            layers: [
                {
                    mediaType: "application/vnd.oci.image.layer.v1.tar",
                    digest: `sha256:${"2".repeat(64)}`,
                    size: 1,
                },
            ],
        };
        const missing: request.Response = await request(testServer.app)
            .put(`/v2/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(JSON.stringify(unknownLayer))
            .expect(400);
        expect(errorCode(missing)).toBe("MANIFEST_BLOB_UNKNOWN");
        const wrongSize: request.Response = await request(testServer.app)
            .put(`/v2/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(JSON.stringify({
                schemaVersion: 2,
                layers: [{mediaType: "application/octet-stream", digest: layerDigest.value, size: layer.length + 1}],
            }))
            .expect(400);
        expect(errorCode(wrongSize)).toBe("MANIFEST_INVALID");
        await request(testServer.app)
            .put(`/v2/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send("not-json")
            .expect(400);
        const mismatch: request.Response = await request(testServer.app)
            .put(`/v2/${repositoryName}/manifests/sha256:${"0".repeat(64)}`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(firstBytes.toString("utf8"))
            .expect(400);
        expect(errorCode(mismatch)).toBe("DIGEST_INVALID");
    });

    it("lists OCI content in the browser and shows tag and manifest pull instructions", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(testServer.app, {
            loginName: "oci-browser",
        });
        await request(testServer.app).get("/oci-ui").expect(303).expect("Location", /\/auth\/login/);
        const empty: request.Response = await browser.get("/oci-ui").expect(200);
        expect(empty.text).toContain("No OCI repositories found");
        expect(empty.text).toContain('href="/oci-ui" aria-current="page"');
        expect(empty.text).toContain("icon-oci");

        const repositoryName: string = "team/application";
        const mediaType: string = "application/vnd.oci.image.manifest.v1+json";
        const manifest: unknown = {
            schemaVersion: 2,
            mediaType,
            annotations: {
                "org.opencontainers.image.description": "Example <image>",
                "org.opencontainers.image.source": "https://example.test/team/application",
            },
            layers: [],
        };
        const digest: string = await publishManifest(testServer.app, key, repositoryName, "stable", manifest, mediaType);
        await publishManifest(testServer.app, key, repositoryName, "latest", manifest, mediaType);
        const untaggedManifest: unknown = {
            schemaVersion: 2,
            mediaType,
            layers: [],
        };
        const untaggedBytes: Buffer = Buffer.from(JSON.stringify(untaggedManifest));
        const untaggedDigest: OciDigest = OciDigest.fromBytes(untaggedBytes);
        await publishManifest(testServer.app, key, "untagged", untaggedDigest.value, untaggedManifest, mediaType);

        const index: request.Response = await browser.get("/oci-ui").expect(200);
        expect(index.text).toContain("team/application");
        expect(index.text).toContain("/oci-ui/repository/team%2Fapplication");
        expect(index.text).toContain("2 tags · 1 manifest");
        expect(index.text).toContain("Example &lt;image&gt;");
        expect(index.text).not.toContain("Example <image>");
        expect(index.text).toContain("untagged");
        const search: request.Response = await browser.get("/oci-ui").query({q: "application"}).expect(200);
        expect(search.text).toContain("team/application");
        expect(search.text).not.toContain("No OCI repositories found");
        const noMatch: request.Response = await browser.get("/oci-ui").query({q: "missing"}).expect(200);
        expect(noMatch.text).toContain("No OCI repositories found");
        await browser.get("/oci-ui/repositories").expect(200).expect((response) => {
            expect(response.text).toContain("OCI repositories");
            expect(response.text).toContain('href="/oci-ui"');
        });

        const page: request.Response = await browser.get("/oci-ui/repository/team%2Fapplication")
            .query({reference: "stable"})
            .expect(200);
        expect(page.text).toContain("Example &lt;image&gt;");
        expect(page.text).toContain("org.opencontainers.image.source");
        expect(page.text).toContain("/team/application:stable");
        expect(page.text).toContain(`/team/application@${digest}`);
        expect(page.text).toContain('<span class="rail-label">Tags</span><span class="kv-val mono-small">2</span>');
        expect(page.text).toContain('<span class="rail-label">Manifests</span><span class="kv-val mono-small">1</span>');
        expect(page.headers["cache-control"]).toBe("private, no-store");
        await browser.get("/oci-ui/repository/team%2Fapplication")
            .query({reference: digest})
            .expect(200)
            .expect((response) => {
                expect(response.text).toContain(`/team/application@${digest}`);
                expect(response.text).not.toContain("Pull this tag");
            });
        const untagged: request.Response = await browser.get("/oci-ui/repository/untagged").expect(200);
        expect(untagged.text).toContain("This repository has no tags");
        expect(untagged.text).toContain(`/untagged@${untaggedDigest.value}`);
        await browser.get("/oci-ui/repository/missing").expect(404);
        await browser.get("/oci-ui/repository/team%2Fapplication").query({reference: "missing"}).expect(404);
        await browser.get("/oci-ui/repository/INVALID").expect(400);
    });

    it("consolidates multiple tags per manifest digest into one row with full timestamps and prioritizes version tags over sha aliases", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {loginName: "oci-consolidated-browser"},
        );
        const mediaType: string = "application/vnd.oci.image.manifest.v1+json";

        // publish build 68 with version + sha tags
        const olderManifest: unknown = {
            schemaVersion: 2,
            mediaType,
            annotations: {"org.opencontainers.image.revision": "4574ea7"},
            layers: [],
        };
        const olderDigest: string = await publishManifest(
            testServer.app,
            key,
            "bearpond",
            "0.1.0-68-4574ea7",
            olderManifest,
            mediaType,
        );
        await publishManifest(testServer.app, key, "bearpond", "sha-4574ea7", olderManifest, mediaType);

        // publish build 69 in CI tag push order: version first, then main, latest, and sha-* last
        const newerManifest: unknown = {
            schemaVersion: 2,
            mediaType,
            annotations: {"org.opencontainers.image.revision": "96a97eb"},
            layers: [],
        };
        const newerDigest: string = await publishManifest(
            testServer.app,
            key,
            "bearpond",
            "0.1.0-69-96a97eb",
            newerManifest,
            mediaType,
        );
        await publishManifest(testServer.app, key, "bearpond", "main", newerManifest, mediaType);
        await publishManifest(testServer.app, key, "bearpond", "latest", newerManifest, mediaType);
        await publishManifest(testServer.app, key, "bearpond", "sha-96a97eb", newerManifest, mediaType);

        // /oci-ui overview shows full <time data-local> timestamps, 6 tags · 2 manifests, and pulls the concrete version tag
        const indexPage: request.Response = await browser.get("/oci-ui").expect(200);
        expect(indexPage.text).toContain("6 tags · 2 manifests");
        expect(indexPage.text).toContain("/bearpond:0.1.0-69-96a97eb\"");
        expect(indexPage.text).toContain("<time data-local datetime=\"");
        expect(indexPage.text).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/time>/);

        // /oci-ui/repository/bearpond defaults to 0.1.0-69-96a97eb (not sha-96a97eb) and groups 6 tags into 2 version rows
        const repoPage: request.Response = await browser.get("/oci-ui/repository/bearpond").expect(200);
        expect(repoPage.text).toContain("/bearpond:0.1.0-69-96a97eb</pre>");
        expect(repoPage.text).toContain("Tagged versions <span class=\"tab-count\">2</span>");
        expect(repoPage.text).toContain("<span class=\"rail-label\">Tagged versions</span><span class=\"kv-val mono-small\">2</span>");
        expect(repoPage.text).toContain("<span class=\"rail-label\">Tags</span><span class=\"kv-val mono-small\">6</span>");
        expect(repoPage.text).toContain("<span class=\"rail-label\">Manifests</span><span class=\"kv-val mono-small\">2</span>");
        expect(repoPage.text).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/time>/);

        // extract the Tagged versions table panel and verify each manifest digest appears once and pills are ordered
        // [latest] -> [0.1.0-69-96a97eb] -> [main] -> [sha-96a97eb]
        const taggedPanelMatch: RegExpExecArray | null =
            /<div class="tab-panel tab-tags">([\s\S]*?)<\/div>\s*<div class="tab-panel tab-manifests">/.exec(
                repoPage.text,
            );
        expect(taggedPanelMatch).not.toBeNull();
        const taggedPanelHtml: string = taggedPanelMatch?.[1] ?? "";
        const newerDigestOccurrences: number = taggedPanelHtml.split(`data-copy-text="${newerDigest}"`).length - 1;
        const olderDigestOccurrences: number = taggedPanelHtml.split(`data-copy-text="${olderDigest}"`).length - 1;
        expect(newerDigestOccurrences).toBe(1);
        expect(olderDigestOccurrences).toBe(1);

        const latestPillIndex: number = taggedPanelHtml.indexOf("is-latest\">latest</a>");
        const versionPillIndex: number = taggedPanelHtml.indexOf(">0.1.0-69-96a97eb</a>");
        const mainPillIndex: number = taggedPanelHtml.indexOf(">main</a>");
        const shaPillIndex: number = taggedPanelHtml.indexOf("is-muted\">sha-96a97eb</a>");
        expect(latestPillIndex).toBeGreaterThan(-1);
        expect(versionPillIndex).toBeGreaterThan(latestPillIndex);
        expect(mainPillIndex).toBeGreaterThan(versionPillIndex);
        expect(shaPillIndex).toBeGreaterThan(mainPillIndex);
        expect(repoPage.text).not.toContain('class="detail-layout"');
        expect(repoPage.text).toContain('href="/oci-ui/repository/bearpond/version/0.1.0-69-96a97eb"');

        // Level 3 version detail route renders dedicated version header, pull commands, layers, annotations, and metadata tab
        const versionPage: request.Response = await browser
            .get("/oci-ui/repository/bearpond/version/0.1.0-69-96a97eb")
            .expect(200);
        expect(versionPage.text).toContain('href="/oci-ui/repository/bearpond"');
        expect(versionPage.text).toContain('<code class="pkg-version" title="0.1.0-69-96a97eb">0.1.0-69-96a97eb</code>');
        expect(versionPage.text).toContain("/bearpond:0.1.0-69-96a97eb</pre>");
        expect(versionPage.text).toContain(`/bearpond@${newerDigest}</pre>`);
        expect(versionPage.text).toContain("Config &amp; Layers");
        expect(versionPage.text).toContain("Annotations &amp; Labels");
        expect(versionPage.text).toContain("Metadata &amp; Provenance");
        expect(versionPage.text).toContain("96a97eb");
        expect(versionPage.text).not.toContain('class="detail-layout"');
    });

    it("keeps repository access records separate while sharing equal blob bytes", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const teamKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "team-only", ["/oci/main/team"]);
        const bytes: Buffer = Buffer.from("team-content");
        const digest: OciDigest = await uploadBlob(testServer.app, teamKey, "team/app", bytes);
        await request(testServer.app)
            .post("/v2/other/app/blobs/uploads/")
            .auth("token", teamKey)
            .expect(403);
        await request(testServer.app)
            .get(`/v2/other/app/blobs/${digest.value}`)
            .auth("token", teamKey)
            .expect(404);
        await request(testServer.app)
            .get("/v2/other/app/tags/list")
            .auth("token", teamKey)
            .expect(200, {name: "other/app", tags: []});
        const invalidName: request.Response = await request(testServer.app)
            .post("/v2/Team/app/blobs/uploads/")
            .auth("token", teamKey)
            .expect(400);
        expect(errorCode(invalidName)).toBe("NAME_INVALID");
    });
});
