// the OCI registry contract, exercised through real HTTP requests, transactional /v2/transactions/:id/<repo>/...
// staging, generated credentials, and content digests.
import * as crypto from "node:crypto";
import * as http from "node:http";
import type {AddressInfo} from "node:net";
import request from "supertest";
import type {Express} from "express";
import {afterAll, describe, expect, it} from "vitest";
import {OciDigest} from "@/modules/oci/oci-digest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// =====================================================================================================================
// summary of an HTTP response returned by a raw streamed OCI blob request.
type StreamedHttpResponse = {
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    bodyBytes: number;
    bodySha256: string;
    bodyText: string;
};

// =====================================================================================================================
// open a new transaction using the given API key and return its transaction ID.
async function openTransaction(app: Express, key: string): Promise<string> {
    const started: request.Response = await request(app)
        .post("/transactions")
        .set("Authorization", `Bearer ${key}`)
        .send({})
        .expect(201);
    const result: string = (started.body as {id: string}).id;
    return result;
}

// =====================================================================================================================
// commit an open transaction using the given API key.
async function commitTransaction(app: Express, key: string, transactionId: string): Promise<void> {
    await request(app)
        .post(`/transactions/${transactionId}/commit`)
        .set("Authorization", `Bearer ${key}`)
        .expect(200);
}

// =====================================================================================================================
// push bytes through a real resumable upload inside an open transaction and return their digest.
async function uploadBlobInTransaction(
    app: Express,
    key: string,
    transactionId: string,
    repositoryName: string,
    bytes: Buffer,
    splitAt: number = Math.floor(bytes.length / 2),
): Promise<OciDigest> {
    const digest: OciDigest = OciDigest.fromBytes(bytes);
    const started: request.Response = await request(app)
        .post(`/v2/transactions/${transactionId}/${repositoryName}/blobs/uploads/`)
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

// =====================================================================================================================
// stage manifest bytes into an open transaction with a client-supplied media type and return their digest.
async function stageManifestInTransaction(
    app: Express,
    key: string,
    transactionId: string,
    repositoryName: string,
    reference: string,
    document: unknown,
    mediaType: string,
): Promise<string> {
    const bytes: Buffer = Buffer.from(JSON.stringify(document));
    const digest: string = OciDigest.fromBytes(bytes).value;
    const response: request.Response = await request(app)
        .put(`/v2/transactions/${transactionId}/${repositoryName}/manifests/${reference}`)
        .auth("token", key)
        .set("Content-Type", mediaType)
        .send(bytes.toString("utf8"));
    expect(response.status, response.text).toBe(201);
    expect(response.headers["docker-content-digest"]).toBe(digest);
    return digest;
}

// =====================================================================================================================
// open a transaction, stage one manifest, commit it, and return the manifest digest.
async function publishManifest(
    app: Express,
    key: string,
    repositoryName: string,
    reference: string,
    document: unknown,
    mediaType: string,
): Promise<string> {
    const txnId: string = await openTransaction(app, key);
    const digest: string = await stageManifestInTransaction(
        app,
        key,
        txnId,
        repositoryName,
        reference,
        document,
        mediaType,
    );
    await commitTransaction(app, key, txnId);
    return digest;
}

// =====================================================================================================================
// read the protocol error code from an OCI error envelope.
function errorCode(response: request.Response): string {
    const result: string = response.body.errors[0].code;
    return result;
}

// =====================================================================================================================
// stream totalBytes in chunkBytes slices over HTTP Transfer-Encoding: chunked without holding the full blob in memory.
async function streamChunkedUpload(
    port: number,
    method: "PATCH" | "POST" | "PUT",
    requestPath: string,
    apiKey: string,
    totalBytes: number,
    chunkBytes: number,
): Promise<{sentDigest: OciDigest; response: StreamedHttpResponse}> {
    const chunkTemplate: Buffer = Buffer.alloc(chunkBytes);
    for (let index = 0; index < chunkTemplate.length; index += 1) {
        chunkTemplate[index] = (index * 31 + 7) & 0xff;
    }
    const sentHash: crypto.Hash = crypto.createHash("sha256");
    const response: StreamedHttpResponse = await new Promise<StreamedHttpResponse>((resolve, reject) => {
        const basicAuth: string = Buffer.from(`token:${apiKey}`, "utf8").toString("base64");
        const outgoing: http.ClientRequest = http.request(
            {
                host: "127.0.0.1",
                port,
                method,
                path: requestPath,
                headers: {
                    "Authorization": `Basic ${basicAuth}`,
                    "Content-Type": "application/octet-stream",
                },
            },
            (incoming: http.IncomingMessage) => {
                const bodyHash: crypto.Hash = crypto.createHash("sha256");
                const textParts: Buffer[] = [];
                let bodyBytes: number = 0;
                incoming.on("data", (rawChunk: Buffer | string) => {
                    const chunk: Buffer = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                    bodyBytes += chunk.length;
                    bodyHash.update(chunk);
                    if (bodyBytes <= 65536) {
                        textParts.push(chunk);
                    }
                });
                incoming.on("end", () => {
                    resolve({
                        statusCode: incoming.statusCode ?? 0,
                        headers: incoming.headers,
                        bodyBytes,
                        bodySha256: bodyHash.digest("hex"),
                        bodyText: Buffer.concat(textParts).toString("utf8"),
                    });
                });
                incoming.on("error", reject);
            },
        );
        outgoing.on("error", reject);

        const writeMore = (): void => {
            let isPausedForDrain: boolean = false;
            while (remaining > 0 && !isPausedForDrain) {
                const sliceLength: number = Math.min(remaining, chunkTemplate.length);
                const slice: Buffer = sliceLength === chunkTemplate.length
                    ? chunkTemplate
                    : chunkTemplate.subarray(0, sliceLength);
                sentHash.update(slice);
                remaining -= sliceLength;
                const canContinue: boolean = outgoing.write(slice);
                if (!canContinue && remaining > 0) {
                    isPausedForDrain = true;
                    outgoing.once("drain", writeMore);
                }
            }
            if (remaining === 0) {
                outgoing.end();
            }
        };

        let remaining: number = totalBytes;
        writeMore();
    });
    const sentDigest: OciDigest = OciDigest.fromSha256(sentHash.digest("hex"));
    return {sentDigest, response};
}

// =====================================================================================================================
// stream a GET download over HTTP and hash it incrementally without holding the response body in memory.
async function streamDownloadDigest(
    port: number,
    requestPath: string,
    apiKey: string,
    extraHeaders: Record<string, string> = {},
): Promise<StreamedHttpResponse> {
    const result: StreamedHttpResponse = await new Promise<StreamedHttpResponse>((resolve, reject) => {
        const basicAuth: string = Buffer.from(`token:${apiKey}`, "utf8").toString("base64");
        const outgoing: http.ClientRequest = http.request(
            {
                host: "127.0.0.1",
                port,
                method: "GET",
                path: requestPath,
                headers: {
                    "Authorization": `Basic ${basicAuth}`,
                    ...extraHeaders,
                },
            },
            (incoming: http.IncomingMessage) => {
                const bodyHash: crypto.Hash = crypto.createHash("sha256");
                const smallChunks: Buffer[] = [];
                let bodyBytes: number = 0;
                incoming.on("data", (rawChunk: Buffer | string) => {
                    const chunk: Buffer = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                    bodyBytes += chunk.length;
                    bodyHash.update(chunk);
                    if (bodyBytes <= 65536) {
                        smallChunks.push(chunk);
                    }
                });
                incoming.on("end", () => {
                    resolve({
                        statusCode: incoming.statusCode ?? 0,
                        headers: incoming.headers,
                        bodyBytes,
                        bodySha256: bodyHash.digest("hex"),
                        bodyText: Buffer.concat(smallChunks).toString("utf8"),
                    });
                });
                incoming.on("error", reject);
            },
        );
        outgoing.on("error", reject);
        outgoing.end();
    });
    return result;
}

afterAll(async () => {
    await testUtils.testDatabase.close();
});

describe("OCI distribution registry", () => {
    it("requires authentication, refuses bare non-transactional writes with 405, reserves transactions/*, and limits writes to the OCI upload-key scope", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const wrongScopeKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "npm-only",
            ["/npm/main"],
        );
        const ociKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "oci-only",
            ["/oci/main"],
        );

        await request(testServer.app).get("/v2/").expect(401).expect("WWW-Authenticate", /Basic/);
        await request(testServer.app).get("/v2/").auth("token", personalKey).expect(200, {});

        // bare pushes directly to /v2/<repo>/... are refused with 405 UNSUPPORTED
        const bareUpload: request.Response = await request(testServer.app)
            .post("/v2/team/app/blobs/uploads/")
            .auth("token", ociKey)
            .expect(405);
        expect(errorCode(bareUpload)).toBe("UNSUPPORTED");
        const bareManifest: request.Response = await request(testServer.app)
            .put("/v2/team/app/manifests/latest")
            .auth("token", ociKey)
            .set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
            .send("{}")
            .expect(405);
        expect(errorCode(bareManifest)).toBe("UNSUPPORTED");

        // "transactions" is a reserved top-level OCI namespace segment and cannot be used as a real repository name
        const reservedRead: request.Response = await request(testServer.app)
            .get("/v2/transactions/tags/list")
            .auth("token", ociKey)
            .expect(400);
        expect(errorCode(reservedRead)).toBe("NAME_INVALID");

        const personalTxnId: string = await openTransaction(testServer.app, personalKey);
        const denied: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${personalTxnId}/team/app/blobs/uploads/`)
            .auth("token", personalKey)
            .expect(403);
        expect(errorCode(denied)).toBe("DENIED");

        const wrongScopeTxnId: string = await openTransaction(testServer.app, wrongScopeKey);
        await request(testServer.app)
            .post(`/v2/transactions/${wrongScopeTxnId}/team/app/blobs/uploads/`)
            .auth("token", wrongScopeKey)
            .expect(403);

        const ociTxnId: string = await openTransaction(testServer.app, ociKey);

        // non-owners cannot stage into another key's OCI transaction
        const nonOwner: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${ociTxnId}/team/app/blobs/uploads/`)
            .auth("token", wrongScopeKey)
            .expect(403);
        expect(errorCode(nonOwner)).toBe("DENIED");

        // reserved "transactions" first segment inside a transaction repo name is also rejected with 400 NAME_INVALID
        const reservedStage: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${ociTxnId}/transactions/app/blobs/uploads/`)
            .auth("token", ociKey)
            .expect(400);
        expect(errorCode(reservedStage)).toBe("NAME_INVALID");

        const started: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${ociTxnId}/team/app/blobs/uploads/`)
            .auth("token", ociKey)
            .expect(202)
            .expect("Docker-Distribution-API-Version", "registry/2.0");
        const location: string = started.headers.location;
        expect(location).toMatch(
            new RegExp(`^/v2/transactions/${ociTxnId}/team/app/blobs/uploads/[0-9a-f-]{36}$`),
        );
        expect(started.headers["docker-upload-uuid"]).toBe(location.split("/").pop());
        await request(testServer.app).get(location).auth("token", ociKey).expect(204).expect("Range", "0-0");
        await request(testServer.app).delete(location).auth("token", ociKey).expect(204);
        const cancelled: request.Response = await request(testServer.app).get(location).auth("token", ociKey).expect(404);
        expect(errorCode(cancelled)).toBe("BLOB_UPLOAD_UNKNOWN");
    });

    it("resumes blob uploads, serves intra-transaction reads while keeping canonical /v2 invisible until commit, and discards on cancel", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const txnId: string = await openTransaction(testServer.app, key);
        const bytes: Buffer = Buffer.from("oci-layer-content");
        const digest: OciDigest = OciDigest.fromBytes(bytes);
        const started: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${txnId}/team/app/blobs/uploads/`)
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
            .expect("Location", `/v2/transactions/${txnId}/team/app/blobs/${digest.value}`)
            .expect("Docker-Content-Digest", digest.value);
        await request(testServer.app).get(location).auth("token", key).expect(404);

        // readable inside the open transaction, but NOT yet visible on canonical /v2/team/app
        await request(testServer.app)
            .head(`/v2/transactions/${txnId}/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Length", String(bytes.length));
        await request(testServer.app)
            .get(`/v2/transactions/${txnId}/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(200)
            .expect(bytes);
        await request(testServer.app)
            .get(`/v2/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(404);

        await commitTransaction(testServer.app, key, txnId);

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

        // second transaction can mount the already-committed blob cross-repo and deduplicate existing blobs, and
        // cancelling discards staged manifests/tags without affecting canonical /v2
        const cancelTxnId: string = await openTransaction(testServer.app, key);
        await request(testServer.app)
            .head(`/v2/transactions/${cancelTxnId}/team/app/blobs/${digest.value}`)
            .auth("token", key)
            .expect(200);
        await request(testServer.app)
            .post(`/v2/transactions/${cancelTxnId}/team/mounted/blobs/uploads/`)
            .query({mount: digest.value, from: "team/app"})
            .auth("token", key)
            .expect(201)
            .expect("Location", `/v2/transactions/${cancelTxnId}/team/mounted/blobs/${digest.value}`);
        const stagedManifestDoc: unknown = {
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            layers: [
                {
                    mediaType: "application/vnd.oci.image.layer.v1.tar",
                    digest: digest.value,
                    size: bytes.length,
                },
            ],
        };
        await stageManifestInTransaction(
            testServer.app,
            key,
            cancelTxnId,
            "team/mounted",
            "discarded-tag",
            stagedManifestDoc,
            "application/vnd.oci.image.manifest.v1+json",
        );
        await request(testServer.app)
            .get(`/v2/transactions/${cancelTxnId}/team/mounted/manifests/discarded-tag`)
            .auth("token", key)
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${cancelTxnId}/cancel`)
            .set("Authorization", `Bearer ${key}`)
            .expect(200);
        await request(testServer.app)
            .get("/v2/team/mounted/manifests/discarded-tag")
            .auth("token", key)
            .expect(404);
    });

    it("publishes manifests, multi-architecture indexes and mutable tags with checked references across transactions", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const repositoryName: string = "team/application";
        const firstTxnId: string = await openTransaction(testServer.app, key);
        const layer: Buffer = Buffer.from("shared-layer");
        const layerDigest: OciDigest = await uploadBlobInTransaction(
            testServer.app,
            key,
            firstTxnId,
            repositoryName,
            layer,
        );
        const firstConfig: Buffer = Buffer.from(JSON.stringify({architecture: "amd64", os: "linux"}));
        const secondConfig: Buffer = Buffer.from(JSON.stringify({architecture: "arm64", os: "linux"}));
        const firstConfigDigest: OciDigest = await uploadBlobInTransaction(
            testServer.app,
            key,
            firstTxnId,
            repositoryName,
            firstConfig,
        );
        const secondConfigDigest: OciDigest = await uploadBlobInTransaction(
            testServer.app,
            key,
            firstTxnId,
            repositoryName,
            secondConfig,
        );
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
        const firstDigest: string = await stageManifestInTransaction(
            testServer.app,
            key,
            firstTxnId,
            repositoryName,
            "latest",
            firstManifest,
            imageMediaType,
        );
        await commitTransaction(testServer.app, key, firstTxnId);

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

        // second transaction moves mutable "latest" tag, stages a multi-arch index referencing both committed and
        // newly-staged manifests, and stages an OCI referrer signature
        const secondTxnId: string = await openTransaction(testServer.app, key);
        const secondDigest: string = await stageManifestInTransaction(
            testServer.app,
            key,
            secondTxnId,
            repositoryName,
            "latest",
            secondManifest,
            imageMediaType,
        );
        const secondBytes: Buffer = Buffer.from(JSON.stringify(secondManifest));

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
        await stageManifestInTransaction(
            testServer.app,
            key,
            secondTxnId,
            repositoryName,
            "multi",
            index,
            indexMediaType,
        );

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
        const signatureDigest: string = await stageManifestInTransaction(
            testServer.app,
            key,
            secondTxnId,
            repositoryName,
            "signature",
            signature,
            imageMediaType,
        );

        // validation errors inside the open transaction leave it open so it can still commit cleanly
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
            .put(`/v2/transactions/${secondTxnId}/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(JSON.stringify(unknownLayer))
            .expect(400);
        expect(errorCode(missing)).toBe("MANIFEST_BLOB_UNKNOWN");
        const wrongSize: request.Response = await request(testServer.app)
            .put(`/v2/transactions/${secondTxnId}/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(
                JSON.stringify({
                    schemaVersion: 2,
                    layers: [{mediaType: "application/octet-stream", digest: layerDigest.value, size: layer.length + 1}],
                }),
            )
            .expect(400);
        expect(errorCode(wrongSize)).toBe("MANIFEST_INVALID");
        await request(testServer.app)
            .put(`/v2/transactions/${secondTxnId}/${repositoryName}/manifests/broken`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send("not-json")
            .expect(400);
        const mismatch: request.Response = await request(testServer.app)
            .put(`/v2/transactions/${secondTxnId}/${repositoryName}/manifests/sha256:${"0".repeat(64)}`)
            .auth("token", key)
            .set("Content-Type", imageMediaType)
            .send(firstBytes.toString("utf8"))
            .expect(400);
        expect(errorCode(mismatch)).toBe("DIGEST_INVALID");

        await commitTransaction(testServer.app, key, secondTxnId);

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

        const indexResponse: request.Response = await request(testServer.app)
            .get(`/v2/${repositoryName}/manifests/multi`)
            .auth("token", key)
            .expect(200);
        expect(indexResponse.body).toEqual(index);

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
    });

    it("lists OCI content in the browser and shows tag and manifest pull instructions", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            testServer.app,
            {
                loginName: "oci-browser",
            },
        );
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
        const txnId: string = await openTransaction(testServer.app, key);
        const digest: string = await stageManifestInTransaction(
            testServer.app,
            key,
            txnId,
            repositoryName,
            "stable",
            manifest,
            mediaType,
        );
        await stageManifestInTransaction(testServer.app, key, txnId, repositoryName, "latest", manifest, mediaType);
        const untaggedManifest: unknown = {
            schemaVersion: 2,
            mediaType,
            layers: [],
        };
        const untaggedBytes: Buffer = Buffer.from(JSON.stringify(untaggedManifest));
        const untaggedDigest: OciDigest = OciDigest.fromBytes(untaggedBytes);
        await stageManifestInTransaction(
            testServer.app,
            key,
            txnId,
            "untagged",
            untaggedDigest.value,
            untaggedManifest,
            mediaType,
        );
        await commitTransaction(testServer.app, key, txnId);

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
        await browser
            .get("/oci-ui/repositories")
            .expect(200)
            .expect((response) => {
                expect(response.text).toContain("OCI repositories");
                expect(response.text).toContain('href="/oci-ui"');
            });

        const page: request.Response = await browser
            .get("/oci-ui/repository/team%2Fapplication")
            .query({reference: "stable"})
            .expect(200);
        expect(page.text).toContain("Example &lt;image&gt;");
        expect(page.text).toContain("org.opencontainers.image.source");
        expect(page.text).toContain("/team/application:stable");
        expect(page.text).toContain(`/team/application@${digest}`);
        expect(page.text).toContain('<span class="rail-label">Tags</span><span class="kv-val mono-small">2</span>');
        expect(page.text).toContain('<span class="rail-label">Manifests</span><span class="kv-val mono-small">1</span>');
        expect(page.headers["cache-control"]).toBe("private, no-store");
        await browser
            .get("/oci-ui/repository/team%2Fapplication")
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
        const newerTxnId: string = await openTransaction(testServer.app, key);
        const newerDigest: string = await stageManifestInTransaction(
            testServer.app,
            key,
            newerTxnId,
            "bearpond",
            "0.1.0-69-96a97eb",
            newerManifest,
            mediaType,
        );
        await stageManifestInTransaction(testServer.app, key, newerTxnId, "bearpond", "main", newerManifest, mediaType);
        await stageManifestInTransaction(
            testServer.app,
            key,
            newerTxnId,
            "bearpond",
            "latest",
            newerManifest,
            mediaType,
        );
        await stageManifestInTransaction(
            testServer.app,
            key,
            newerTxnId,
            "bearpond",
            "sha-96a97eb",
            newerManifest,
            mediaType,
        );
        await commitTransaction(testServer.app, key, newerTxnId);

        // /oci-ui overview shows full <time data-local> timestamps, 6 tags · 2 manifests, and pulls the concrete version tag
        const indexPage: request.Response = await browser.get("/oci-ui").expect(200);
        expect(indexPage.text).toContain("6 tags · 2 manifests");
        expect(indexPage.text).toContain('/bearpond:0.1.0-69-96a97eb"');
        expect(indexPage.text).toContain('<time data-local datetime="');
        expect(indexPage.text).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/time>/);

        // /oci-ui/repository/bearpond defaults to 0.1.0-69-96a97eb (not sha-96a97eb) and groups 6 tags into 2 version rows
        const repoPage: request.Response = await browser.get("/oci-ui/repository/bearpond").expect(200);
        expect(repoPage.text).toContain("/bearpond:0.1.0-69-96a97eb</pre>");
        expect(repoPage.text).toContain('Tagged versions <span class="tab-count">2</span>');
        expect(repoPage.text).toContain(
            '<span class="rail-label">Tagged versions</span><span class="kv-val mono-small">2</span>',
        );
        expect(repoPage.text).toContain('<span class="rail-label">Tags</span><span class="kv-val mono-small">6</span>');
        expect(repoPage.text).toContain(
            '<span class="rail-label">Manifests</span><span class="kv-val mono-small">2</span>',
        );
        expect(repoPage.text).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/time>/);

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

        const latestPillIndex: number = taggedPanelHtml.indexOf('is-latest">latest</a>');
        const versionPillIndex: number = taggedPanelHtml.indexOf(">0.1.0-69-96a97eb</a>");
        const mainPillIndex: number = taggedPanelHtml.indexOf(">main</a>");
        const shaPillIndex: number = taggedPanelHtml.indexOf('is-muted">sha-96a97eb</a>');
        expect(latestPillIndex).toBeGreaterThan(-1);
        expect(versionPillIndex).toBeGreaterThan(latestPillIndex);
        expect(mainPillIndex).toBeGreaterThan(versionPillIndex);
        expect(shaPillIndex).toBeGreaterThan(mainPillIndex);
        expect(repoPage.text).not.toContain('class="detail-layout"');
        expect(repoPage.text).toContain('href="/oci-ui/repository/bearpond/version/0.1.0-69-96a97eb"');

        // Level 3 version detail route renders dedicated version header, pull commands, layers, dependencies, annotations, and metadata tab
        const versionPage: request.Response = await browser
            .get("/oci-ui/repository/bearpond/version/0.1.0-69-96a97eb")
            .expect(200);
        expect(versionPage.text).toContain('href="/oci-ui/repository/bearpond"');
        expect(versionPage.text).toContain(
            '<code class="pkg-version" title="0.1.0-69-96a97eb">0.1.0-69-96a97eb</code>',
        );
        expect(versionPage.text).toContain("/bearpond:0.1.0-69-96a97eb</pre>");
        expect(versionPage.text).toContain(`/bearpond@${newerDigest}</pre>`);
        expect(versionPage.text).toContain("Config &amp; Layers");
        expect(versionPage.text).toContain("Dependencies");
        expect(versionPage.text).toContain("Annotations &amp; Labels");
        expect(versionPage.text).toContain("Metadata &amp; Provenance");
        expect(versionPage.text).toContain("96a97eb");
        expect(versionPage.text).not.toContain('class="detail-layout"');
    });

    it("keeps repository access records separate while sharing equal blob bytes", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const teamKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "team-only", [
            "/oci/main/team",
        ]);
        const bytes: Buffer = Buffer.from("team-content");
        const txnId: string = await openTransaction(testServer.app, teamKey);
        const digest: OciDigest = await uploadBlobInTransaction(testServer.app, teamKey, txnId, "team/app", bytes);
        await commitTransaction(testServer.app, teamKey, txnId);

        const secondTxnId: string = await openTransaction(testServer.app, teamKey);
        await request(testServer.app)
            .post(`/v2/transactions/${secondTxnId}/other/app/blobs/uploads/`)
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
            .post(`/v2/transactions/${secondTxnId}/Team/app/blobs/uploads/`)
            .auth("token", teamKey)
            .expect(400);
        expect(errorCode(invalidName)).toBe("NAME_INVALID");
    });

    it("streams >64 MiB monolithic Buildx PATCH uploads and downloads without hitting an in-memory body limit", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const txnId: string = await openTransaction(testServer.app, key);
        const repositoryName: string = "quantelligent/ops-worker-norgate";

        const started: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${txnId}/${repositoryName}/blobs/uploads/`)
            .auth("token", key)
            .expect(202);
        const uploadLocation: string = started.headers.location;

        const listener: http.Server = await new Promise<http.Server>((resolve) => {
            const server: http.Server = testServer.app.listen(0, "127.0.0.1", () => resolve(server));
        });
        try {
            const port: number = (listener.address() as AddressInfo).port;
            // 68 MiB exceeds the former 64 MiB express.raw ceiling while streaming in 1 MiB slices
            const totalLayerBytes: number = 68 * 1024 * 1024;
            const patchOutcome: {sentDigest: OciDigest; response: StreamedHttpResponse} = await streamChunkedUpload(
                port,
                "PATCH",
                uploadLocation,
                key,
                totalLayerBytes,
                1024 * 1024,
            );
            expect(patchOutcome.response.statusCode, patchOutcome.response.bodyText).toBe(202);
            expect(patchOutcome.response.headers.range).toBe(`0-${totalLayerBytes - 1}`);

            // Buildx completes a streamed monolithic PATCH with an empty-body PUT ?digest=sha256:...
            await request(testServer.app)
                .put(uploadLocation)
                .query({digest: patchOutcome.sentDigest.value})
                .auth("token", key)
                .expect(201)
                .expect("Docker-Content-Digest", patchOutcome.sentDigest.value);

            await commitTransaction(testServer.app, key, txnId);

            // full streamed GET download matches exact byte length and SHA-256 digest
            const downloaded: StreamedHttpResponse = await streamDownloadDigest(
                port,
                `/v2/${repositoryName}/blobs/${patchOutcome.sentDigest.value}`,
                key,
            );
            expect(downloaded.statusCode).toBe(200);
            expect(downloaded.bodyBytes).toBe(totalLayerBytes);
            expect(`sha256:${downloaded.bodySha256}`).toBe(patchOutcome.sentDigest.value);

            // byte-range read past the 64 MiB boundary succeeds cleanly
            const highOffsetStart: number = 66 * 1024 * 1024;
            const highOffsetEnd: number = highOffsetStart + 15;
            const ranged: StreamedHttpResponse = await streamDownloadDigest(
                port,
                `/v2/${repositoryName}/blobs/${patchOutcome.sentDigest.value}`,
                key,
                {Range: `bytes=${highOffsetStart}-${highOffsetEnd}`},
            );
            expect(ranged.statusCode).toBe(206);
            expect(ranged.bodyBytes).toBe(16);
            expect(ranged.headers["content-range"]).toBe(`bytes ${highOffsetStart}-${highOffsetEnd}/${totalLayerBytes}`);
        }
        finally {
            await new Promise<void>((resolve, reject) => {
                listener.close((error) => {
                    if (error) {
                        reject(error);
                    }
                    else {
                        resolve();
                    }
                });
            });
        }
    });

    it("supports single-POST ?digest uploads, rolls back .part files on 413 SIZE_INVALID and 416 range mismatches, and allows resumption", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase, {
            ociMaxBlobBytes: 2048,
        });
        const key: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const txnId: string = await openTransaction(testServer.app, key);
        const repositoryName: string = "team/bounded";

        // single-POST monolithic upload with ?digest= succeeds within the configured maxBlobBytes ceiling
        const singlePostBytes: Buffer = Buffer.alloc(1024, 0x41);
        const singlePostDigest: OciDigest = OciDigest.fromBytes(singlePostBytes);
        await request(testServer.app)
            .post(`/v2/transactions/${txnId}/${repositoryName}/blobs/uploads/`)
            .query({digest: singlePostDigest.value})
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(singlePostBytes)
            .expect(201)
            .expect("Docker-Content-Digest", singlePostDigest.value);

        // open a resumable upload session and write an initial 1024-byte chunk
        const started: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${txnId}/${repositoryName}/blobs/uploads/`)
            .auth("token", key)
            .expect(202);
        const location: string = started.headers.location;
        const firstHalf: Buffer = Buffer.alloc(1024, 0x52);
        await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(firstHalf)
            .expect(202)
            .expect("Range", "0-1023");

        // Content-Range declaring bytes beyond maxBlobBytes fails fast with 413 SIZE_INVALID
        const declaredTooLarge: request.Response = await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Range", "bytes 1024-2523")
            .send(Buffer.alloc(1500, 0x7a))
            .expect(413);
        expect(errorCode(declaredTooLarge)).toBe("SIZE_INVALID");

        // un-ranged streamed PATCH exceeding maxBlobBytes mid-stream returns 413 SIZE_INVALID and truncates .part back to 1024
        const streamedTooLarge: request.Response = await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(Buffer.alloc(1500, 0x7a))
            .expect(413);
        expect(errorCode(streamedTooLarge)).toBe("SIZE_INVALID");

        // Content-Range whose declared length disagrees with actual streamed bytes fails with 416 and rolls back to 1024
        const mismatchedLength: request.Response = await request(testServer.app)
            .patch(location)
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .set("Content-Range", "bytes 1024-1123")
            .send(Buffer.alloc(50, 0x33))
            .expect(416);
        expect(errorCode(mismatchedLength)).toBe("BLOB_UPLOAD_INVALID");

        // upload offset remains intact at 1024 bytes so the client can resume and finish cleanly
        await request(testServer.app)
            .get(location)
            .auth("token", key)
            .expect(204)
            .expect("Range", "0-1023");

        const secondHalf: Buffer = Buffer.alloc(512, 0x63);
        const combined: Buffer = Buffer.concat([firstHalf, secondHalf]);
        const combinedDigest: OciDigest = OciDigest.fromBytes(combined);
        await request(testServer.app)
            .put(location)
            .query({digest: combinedDigest.value})
            .auth("token", key)
            .set("Content-Type", "application/octet-stream")
            .send(secondHalf)
            .expect(201)
            .expect("Docker-Content-Digest", combinedDigest.value);

        await commitTransaction(testServer.app, key, txnId);
        await request(testServer.app)
            .get(`/v2/${repositoryName}/blobs/${combinedDigest.value}`)
            .auth("token", key)
            .expect(200)
            .expect("Content-Length", String(combined.length))
            .expect(combined);
    });
});
