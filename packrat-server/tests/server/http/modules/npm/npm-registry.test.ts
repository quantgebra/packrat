// this file checks the npm registry over HTTP: bare pushes to /npm/main are rejected with 405 transaction_required; a
// version staged into /transactions/:id/npm/main and committed appears in its package document with a tarball URL and
// hashes that match the downloaded bytes; scoped names work encoded and plain; a published version is sealed; the
// manifest comes from the tarball, and a tarball that is not what the document says is refused; and every path needs a
// key, which npm sends as a bearer token.
import * as crypto from "node:crypto";
import request from "supertest";
import {afterAll, beforeEach, describe, expect, it} from "vitest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import * as npmTestPackage from "@/tests/support/npm/npm-test-package";
import type {NpmTestPublishDocument} from "@/tests/support/npm/npm-test-package";

// the server under test.
let server: TestServer;
// an upload key that may publish everywhere, sent as npm sends its _authToken.
let token: string;

beforeEach(async () => {
    server = await TestServer.create(testUtils.testDatabase);
    token = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
});
afterAll(async () => {
    await testUtils.testDatabase.close();
});

// =====================================================================================================================
// open a transaction, stage a publish document to /transactions/:id/npm/main/:urlName, and commit if staging succeeded.
async function publish(
    urlName: string,
    document: NpmTestPublishDocument | Record<string, unknown>,
    apiKey: string = token,
): Promise<request.Response> {
    const opened: request.Response = await request(server.app)
        .post("/transactions")
        .set("Authorization", `Bearer ${apiKey}`)
        .send({})
        .expect(201);
    const txnId: string = (opened.body as {id: string}).id;
    const staged: request.Response = await request(server.app)
        .put(`/transactions/${txnId}/npm/main/${urlName}`)
        .set("Authorization", `Bearer ${apiKey}`)
        .send(document);
    if (staged.status === 200) {
        await request(server.app)
            .post(`/transactions/${txnId}/commit`)
            .set("Authorization", `Bearer ${apiKey}`)
            .expect(200);
    }
    return staged;
}

// =====================================================================================================================
// read a path of the registry with the token, through one host name, so tarball URLs compare equal.
function get(urlPath: string): request.Test {
    const result: request.Test = request(server.app)
        .get(`/npm/main/${urlPath}`)
        .set("Host", "registry.test")
        .set("Authorization", `Bearer ${token}`);
    return result;
}

describe("npm registry", () => {
    it("refuses bare non-transactional PUT /npm/main/:name pushes with 405 transaction_required", async () => {
        const bare: request.Response = await request(server.app)
            .put("/npm/main/demo")
            .set("Authorization", `Bearer ${token}`)
            .send(npmTestPackage.publishDocument({name: "demo", version: "1.0.0"}))
            .expect(405);
        expect(bare.body.code).toBe("transaction_required");
        await get("demo").expect(404);
    });

    it("publishes a version transactionally and serves its package document and tarball", async () => {
        const manifest: npmTestPackage.NpmTestManifest = {
            name: "demo",
            version: "1.0.0",
            description: "A demo",
            dependencies: {
                "left-pad": "^1.0.0",
            },
        };
        const tarball: Buffer = npmTestPackage.npmTarball(manifest);
        await get("demo").expect(404);
        expect((await publish("demo", npmTestPackage.publishDocument(manifest, tarball))).status).toBe(200);
        expect(
            (
                await publish(
                    "demo",
                    npmTestPackage.publishDocument({
                        name: "demo",
                        version: "1.1.0-rc.1",
                    }),
                )
            ).status,
        ).toBe(200);

        const packument: request.Response = await get("demo").expect(200);
        expect(packument.body).toMatchObject({
            name: "demo",
            description: "A demo",
            "dist-tags": {
                latest: "1.0.0",
            },
        });
        expect(Object.keys(packument.body.versions)).toEqual(["1.0.0", "1.1.0-rc.1"]);
        const version: {dist: {tarball: string; shasum: string; integrity: string}; dependencies: object} =
            packument.body.versions["1.0.0"];
        expect(version.dependencies).toEqual({"left-pad": "^1.0.0"});
        expect(version.dist.shasum).toBe(crypto.createHash("sha1").update(tarball).digest("hex"));
        expect(version.dist.integrity).toBe(`sha512-${crypto.createHash("sha512").update(tarball).digest("base64")}`);
        const tarballPath: string = new URL(version.dist.tarball).pathname;
        expect(tarballPath).toBe("/npm/main/demo/-/demo-1.0.0.tgz");
        const downloaded: request.Response = await request(server.app)
            .get(tarballPath)
            .set("Authorization", `Bearer ${token}`)
            .buffer(true)
            .expect(200);
        expect(Buffer.compare(downloaded.body, tarball)).toBe(0);
        await get("demo/-/demo-9.9.9.tgz").expect(404);
    });

    it("serves a scoped package whether its name is encoded or not", async () => {
        const response: request.Response = await publish(
            "@example%2fdemo",
            npmTestPackage.publishDocument({
                name: "@example/demo",
                version: "2.0.0",
            }),
        );
        expect(response.status).toBe(200);
        const encoded: request.Response = await get("@example%2fdemo").expect(200);
        const plain: request.Response = await get("@example/demo").expect(200);
        expect(plain.body).toEqual(encoded.body);
        expect(new URL(encoded.body.versions["2.0.0"].dist.tarball).pathname).toBe(
            "/npm/main/@example/demo/-/demo-2.0.0.tgz",
        );
        await get("@example/demo/-/demo-2.0.0.tgz").expect(200);
    });

    it("refuses a second publish of a version and keeps the first", async () => {
        const first: request.Response = await publish(
            "demo",
            npmTestPackage.publishDocument({
                name: "demo",
                version: "1.0.0",
                description: "first",
            }),
        );
        expect(first.status).toBe(200);
        const again: request.Response = await publish(
            "demo",
            npmTestPackage.publishDocument({
                name: "demo",
                version: "1.0.0",
                description: "second",
            }),
        );
        expect(again.status).toBe(409);
        expect(again.body).toEqual({
            error: "You cannot publish over the previously published version 1.0.0.",
            code: "version_exists",
        });
        expect((await get("demo").expect(200)).body.description).toBe("first");
    });

    it("refuses a tarball that is not what the document says", async () => {
        const manifest: npmTestPackage.NpmTestManifest = {
            name: "demo",
            version: "1.0.0",
        };
        const tampered: NpmTestPublishDocument = npmTestPackage.publishDocument(manifest);
        tampered._attachments["demo-1.0.0.tgz"].data = npmTestPackage
            .npmTarball({
                name: "demo",
                version: "1.0.1",
            })
            .toString("base64");
        const tamperedRes: request.Response = await publish("demo", tampered);
        expect(tamperedRes.status).toBe(400);
        expect(tamperedRes.body.code).toBe("checksum_mismatch");

        const otherVersion: Buffer = npmTestPackage.npmTarball({
            name: "demo",
            version: "1.0.1",
        });
        const wrongFileRes: request.Response = await publish("demo", npmTestPackage.publishDocument(manifest, otherVersion));
        expect(wrongFileRes.status).toBe(400);
        expect(wrongFileRes.body.code).toBe("invalid_file_name");

        const broken: Buffer = npmTestPackage.npmTarball(manifest, "not json");
        const brokenRes: request.Response = await publish("demo", npmTestPackage.publishDocument(manifest, broken));
        expect(brokenRes.status).toBe(400);
        expect(brokenRes.body.code).toBe("invalid_package");

        const mismatchRes: request.Response = await publish("other", npmTestPackage.publishDocument(manifest));
        expect(mismatchRes.status).toBe(400);
        expect(mismatchRes.body.code).toBe("package_identity_mismatch");

        const invalidNameRes: request.Response = await publish("Demo", npmTestPackage.publishDocument(manifest));
        expect(invalidNameRes.status).toBe(400);
        expect(invalidNameRes.body.code).toBe("invalid_package_name");
        await get("demo").expect(404);
    });

    it("refuses a deprecation, which sends the package document back without a tarball", async () => {
        const initial: request.Response = await publish(
            "demo",
            npmTestPackage.publishDocument({
                name: "demo",
                version: "1.0.0",
            }),
        );
        expect(initial.status).toBe(200);
        const packument: request.Response = await get("demo").expect(200);
        const refused: request.Response = await publish("demo", packument.body as Record<string, unknown>);
        expect(refused.status).toBe(400);
        expect(refused.body.code).toBe("unsupported_publish");
    });

    it("stages publishes to a transaction's npm URL and publishes them together at commit", async () => {
        const opened: request.Response = await request(server.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${token}`)
            .expect(201);
        const registry: string = `/transactions/${opened.body.id}/npm/main`;
        for (const name of ["first", "@example/second"]) {
            await request(server.app)
                .put(`${registry}/${name.replace("/", "%2f")}`)
                .set("Authorization", `Bearer ${token}`)
                .send(
                    npmTestPackage.publishDocument({
                        name,
                        version: "1.0.0",
                    }),
                )
                .expect(200);
        }
        const broken: request.Response = await request(server.app)
            .put(`${registry}/third`)
            .set("Authorization", `Bearer ${token}`)
            .send(
                npmTestPackage.publishDocument(
                    {
                        name: "third",
                        version: "1.0.0",
                    },
                    npmTestPackage.npmTarball(
                        {
                            name: "third",
                            version: "1.0.0",
                        },
                        "not json",
                    ),
                ),
            )
            .expect(400);
        expect(broken.body.code).toBe("invalid_package");
        await get("first").expect(404);
        await request(server.app)
            .post(`/transactions/${opened.body.id}/commit`)
            .set("Authorization", `Bearer ${token}`)
            .expect(200);
        await get("first").expect(200);
        await get("@example%2fsecond").expect(200);
        await get("third").expect(404);
    });

    it("needs a key, and publishes only with a key that may write to the registry", async () => {
        await request(server.app).get("/npm/main/demo").expect(401);
        expect((await get("-/whoami").expect(200)).body).toEqual({
            username: expect.stringMatching(/^service:test-upload-[0-9a-f]{8}$/),
        });
        await get("-/ping").expect(200);
        const mavenOnly: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "maven-only", [
            "/maven/releases",
        ]);
        const refused: request.Response = await publish(
            "demo",
            npmTestPackage.publishDocument({
                name: "demo",
                version: "1.0.0",
            }),
            mavenOnly,
        );
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe("upload_forbidden");
    });

    it("accepts a publish document larger than the limit of other JSON requests", async () => {
        const document: NpmTestPublishDocument = npmTestPackage.publishDocument({
            name: "large",
            version: "1.0.0",
        });
        // npm sends the readme beside the tarball; 4 MB of it is past the 2 MB other JSON requests may have.
        const padded: NpmTestPublishDocument & {readme: string} = {
            ...document,
            readme: crypto.randomBytes(3 * 1024 * 1024).toString("base64"),
        };
        expect((await publish("large", padded)).status).toBe(200);
    });
});
