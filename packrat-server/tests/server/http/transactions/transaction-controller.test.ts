// these tests use the same root lifecycle for every package format and check the actual HTTP contract.
import * as crypto from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import {PypiTestPackage} from "@/tests/support/pypi/pypi-test-package";
afterAll(async () => {
    await testUtils.testDatabase.close();
});
describe("root transaction HTTP API", () => {
    it("requires authentication even when the rest of the app is public", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        await request(testServer.app).post("/transactions").expect(401);
        await request(testServer.app).get("/transactions/invalid").expect(401);
        await request(testServer.app).post("/transactions/invalid/artifacts/main").expect(401);
        await request(testServer.app).post("/transactions/invalid/npm/main/demo").auth("token", uploadKey).expect(404);
        await request(testServer.app).post("/nuget/upload").auth("token", uploadKey).expect(404);
    });
    it("ignores X-Forwarded-* headers by default when PACKRAT_TRUST_PROXY is disabled", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const started: request.Response = await request(testServer.app)
            .post("/transactions")
            .auth("token", uploadKey)
            .set("Host", "internal.test:3000")
            .set("X-Forwarded-Host", "spoofed.example.test")
            .set("X-Forwarded-Proto", "https")
            .expect(201);
        expect(started.body.uploadUrl).toBe(`http://internal.test:3000/transactions/${started.body.id}`);
    });
    it("publishes generic files only after an explicit commit, and no NuGet package with them", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase, {trustProxy: 1});
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const buildInfo: string = JSON.stringify({
            schema: "packrat.v1.buildinfo",
            builder: "test",
            repo: "https://github.com/example/sample",
            commit: "abcdef0",
            tools: {test: "1"},
            builtAt: new Date().toISOString(),
            outputs: [
                {
                    name: "data.zip",
                    digest: `sha256:${crypto.createHash("sha256").update("zip").digest("hex")}`,
                    size: 3,
                    mediaType: "application/zip",
                },
            ],
        });
        const started: request.Response = await request(testServer.app).post("/transactions")
            .auth("token", uploadKey)
            .set("Host", "internal.test:3000")
            .set("X-Forwarded-Host", "packages.example.test")
            .set("X-Forwarded-Proto", "https")
            .expect(201);
        expect(started.body.uploadUrl).toBe(`https://packages.example.test/transactions/${started.body.id}`);
        const upload: string = `/transactions/${started.body.id}/artifacts/main/sample/1.0.0`;
        await request(testServer.app).post(upload).auth("token", uploadKey)
            .attach("artifacts", Buffer.from(buildInfo), "buildinfo.json")
            .attach("artifacts", Buffer.from("zip"), "data.zip")
            .expect(200);
        const downloadPath: string = "/artifacts/main/packages/sample/versions/1.0.0/artifacts/data.zip";
        await request(testServer.app).get(downloadPath).auth("token", uploadKey).expect(404);
        const committed: request.Response = await request(testServer.app).post(`/transactions/${started.body.id}/commit`).auth("token", uploadKey).expect(200);
        expect(committed.body.status).toBe("committed");
        await request(testServer.app).post(`/transactions/${started.body.id}/commit`).auth("token", uploadKey).expect(200);
        const downloaded: request.Response = await request(testServer.app).get(downloadPath).auth("token", uploadKey).expect(200);
        expect(Buffer.from(downloaded.body).toString()).toBe("zip");
        await request(testServer.app).get("/nuget/main/v3-flatcontainer/sample/index.json").auth("token", uploadKey).expect(404);
        // repositories are never readable anonymously, even when the rest of the app is public.
        await request(testServer.app).get("/nuget/main/v3/index.json").expect(401);
        await request(testServer.app).get("/artifacts/main/packages").expect(302).expect("Location", /\/auth\/login/);
        await request(testServer.app).get("/nuget/main/v3/index.json").auth("token", uploadKey).expect(200);
    });
    it("rejects native uploads without a transaction, and a personal key writing anywhere", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        await request(testServer.app).put(`/transactions/${crypto.randomUUID()}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`).auth("token", uploadKey).send("jar").expect(404);
        await request(testServer.app).post(`/transactions/${crypto.randomUUID()}/pypi/main/`).auth("token", uploadKey).expect(404);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const started: request.Response = await request(testServer.app).post("/transactions").auth("token", personalKey).expect(201);
        await request(testServer.app).put(`/transactions/${started.body.id}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`).auth("token", personalKey).send("jar").expect(403);
        await request(testServer.app).post(`/transactions/${started.body.id}/artifacts/main/demo/1.0.0`).auth("token", personalKey).attach("artifacts", Buffer.from("zip"), "data.zip").expect(403);
    });
    it("hides a staged Python wheel until commit and keeps cancelled uploads private", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const sample: PypiTestPackage = new PypiTestPackage();
        const started: request.Response = await request(testServer.app).post("/transactions").auth("token", uploadKey).expect(201);
        await sample.attach(request(testServer.app).post(`/transactions/${started.body.id}/pypi/main/`).auth("token", uploadKey)).expect(200);
        await request(testServer.app).get("/pypi/main/simple/packrat-sample/").auth("token", uploadKey).expect(404);
        await request(testServer.app).post(`/transactions/${started.body.id}/cancel`).auth("token", uploadKey).expect(200);
        await request(testServer.app).post(`/transactions/${started.body.id}/commit`).auth("token", uploadKey).expect(409);
        await request(testServer.app).get("/pypi/main/simple/packrat-sample/").auth("token", uploadKey).expect(404);
    });
});
