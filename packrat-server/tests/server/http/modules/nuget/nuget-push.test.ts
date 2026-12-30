// this file checks transactional NuGet push behavior. Canonical /nuget/main/v3/index.json omits PackagePublish/2.0.0
// and bare PUT /nuget/main/api/v2/package is rejected with 405 transaction_required; /transactions/:id/nuget/main/...
// stages multipart and raw-body pushes and publishes them atomically on commit while rejecting duplicates, invalid
// archives, personal keys, and missing or wrong credentials.

import {ArtifactFile} from "@/modules/artifacts/artifact-file";
import {NugetManifest} from "@/modules/nuget/nuget-manifest";
import * as nugetTestAppModule from "@/tests/support/nuget-test-app";
import type {NugetTestApp} from "@/tests/support/nuget-test-app";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import * as testUtils from "@/tests/support/test-utils";
import AdmZip from "adm-zip";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import {afterAll, afterEach, beforeEach, describe, expect, it} from "vitest";
import {Mount} from "@/core/namespace/mount";
import {RepositoryEntity} from "@/core/namespace/repository-entity";
import type {EntityManager} from "@mikro-orm/sql";

// upload client key generated per test and accepted by the test app through the test database.
let pushKey: string;
// temporary test folder removed after the test finishes.
let root: string;

beforeEach(async () => {
    testUtils.applyTestEnv();
    await testUtils.testDatabase.reset();
    root = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-nuget-push-"));
    pushKey = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
});
afterEach(async () => {
    await fs.rm(root, {recursive: true, force: true});
});
afterAll(async () => {
    await testUtils.testDatabase.close();
});

// =====================================================================================================================
// build a real NuGet archive with the requested identity and one payload file.
function packageBytes(id: string, version: string): Buffer {
    const nugetPackage: NugetPackage = NugetPackage.create(
        new NugetManifest(id, version, "test package", "tester"),
        [new ArtifactFile("lib/net8.0/demo.dll", Buffer.from("dll-bytes"))],
    );
    const result: Buffer = nugetPackage.toBuffer();
    return result;
}

// =====================================================================================================================
// open a new transaction using the given API key and return its transaction ID.
async function openTransaction(fixture: NugetTestApp, apiKey: string): Promise<string> {
    const started: request.Response = await request(fixture.app)
        .post("/transactions")
        .set("X-NuGet-ApiKey", apiKey)
        .send({})
        .expect(201);
    const result: string = (started.body as {id: string}).id;
    return result;
}

// =====================================================================================================================
// commit an open transaction using the given API key.
async function commitTransaction(fixture: NugetTestApp, transactionId: string, apiKey: string): Promise<void> {
    await request(fixture.app)
        .post(`/transactions/${transactionId}/commit`)
        .set("X-NuGet-ApiKey", apiKey)
        .expect(200);
}

describe("NuGet push", () => {
    it("omits PackagePublish on the canonical index, rejects bare pushes with 405, and advertises transactional publish on /transactions/:id", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const canonicalIndex: request.Response = await request(fixture.app)
            .get("/nuget/main/v3/index.json")
            .set("Host", "internal.test:3000")
            .set("X-Forwarded-Host", "packages.example.test")
            .set("X-Forwarded-Proto", "https")
            .expect(200);
        const canonicalResources: {"@id": string; "@type": string}[] = canonicalIndex.body.resources;
        const canonicalPublish: {"@id": string; "@type": string} | undefined = canonicalResources.find(
            (resource) => resource["@type"] === "PackagePublish/2.0.0",
        );
        expect(canonicalPublish).toBeUndefined();

        const barePush: request.Response = await request(fixture.app)
            .put("/nuget/main/api/v2/package")
            .set("X-NuGet-ApiKey", pushKey)
            .attach("package", packageBytes("Demo.Bare", "1.0.0"), "demobare.1.0.0.nupkg")
            .expect(405);
        expect(barePush.body.error).toBe("transaction_required");

        const txnId: string = await openTransaction(fixture, pushKey);
        const txnIndex: request.Response = await request(fixture.app)
            .get(`/transactions/${txnId}/nuget/main/v3/index.json`)
            .set("X-NuGet-ApiKey", pushKey)
            .set("Host", "internal.test:3000")
            .set("X-Forwarded-Host", "packages.example.test")
            .set("X-Forwarded-Proto", "https")
            .expect(200);
        const txnResources: {"@id": string; "@type": string}[] = txnIndex.body.resources;
        const txnPublish: {"@id": string; "@type": string} | undefined = txnResources.find(
            (resource) => resource["@type"] === "PackagePublish/2.0.0",
        );
        expect(txnPublish).toBeDefined();
        expect(txnPublish?.["@id"]).toBe(
            `https://packages.example.test/transactions/${txnId}/nuget/main/api/v2/package`,
        );
    });

    it("stages a multipart push into an open transaction and serves it after commit", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const txnId: string = await openTransaction(fixture, pushKey);
        const bytes: Buffer = packageBytes("Demo.Push", "1.0.0");
        const pushed: request.Response = await request(fixture.app)
            .put(`/transactions/${txnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .attach("package", bytes, "demopush.1.0.0.nupkg")
            .expect(201);
        expect(pushed.body).toMatchObject({id: "Demo.Push", version: "1.0.0"});

        // invisible before commit
        expect(await fixture.nugetRepository.list(fixture.entityManager.fork())).toEqual([]);

        await commitTransaction(fixture, txnId, pushKey);

        const listed: string[] = (await fixture.nugetRepository.list(fixture.entityManager.fork())).map(
            (pkg) => `${pkg.manifest.id}:${pkg.manifest.version}`,
        );
        expect(listed).toEqual(["Demo.Push:1.0.0"]);
        const version: PublishedVersion | null = await fixture.nugetRepository.version(
            fixture.entityManager.fork(),
            "demo.push",
            "1.0.0",
        );
        expect(version?.transactionId).toBe(txnId);

        const served: request.Response = await request(fixture.app)
            .get("/nuget/main/v3-flatcontainer/demo.push/1.0.0/demo.push.1.0.0.nupkg")
            .set("X-NuGet-ApiKey", pushKey)
            .buffer(true)
            .parse((response, callback) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer) => chunks.push(chunk));
                response.on("end", () => callback(null, Buffer.concat(chunks)));
            })
            .expect(200);
        expect(served.body).toEqual(bytes);
    });

    it("accepts a raw application/octet-stream transactional push", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const txnId: string = await openTransaction(fixture, pushKey);
        const bytes: Buffer = packageBytes("Demo.Raw", "2.1.0");
        const pushed: request.Response = await request(fixture.app)
            .put(`/transactions/${txnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(201);
        expect(pushed.body).toMatchObject({id: "Demo.Raw", version: "2.1.0"});
        await commitTransaction(fixture, txnId, pushKey);
        expect(await fixture.nugetRepository.find(fixture.entityManager.fork(), "Demo.Raw", "2.1.0")).not.toBeNull();
    });

    it("rejects a duplicate package version with 409", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const firstTxnId: string = await openTransaction(fixture, pushKey);
        const bytes: Buffer = packageBytes("Demo.Dupe", "1.0.0");
        await request(fixture.app)
            .put(`/transactions/${firstTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .attach("package", bytes, "demodupe.1.0.0.nupkg")
            .expect(201);
        await commitTransaction(fixture, firstTxnId, pushKey);

        const secondTxnId: string = await openTransaction(fixture, pushKey);
        const duplicate: request.Response = await request(fixture.app)
            .put(`/transactions/${secondTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .attach("package", bytes, "demodupe.1.0.0.nupkg")
            .expect(409);
        expect(duplicate.body.error).toBe("version_exists");
        expect(await fixture.nugetRepository.list(fixture.entityManager.fork())).toHaveLength(1);
    });

    it("rejects garbage bytes and archives without a readable Nuspec with 400", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const txnId: string = await openTransaction(fixture, pushKey);
        const garbage: request.Response = await request(fixture.app)
            .put(`/transactions/${txnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .set("Content-Type", "application/octet-stream")
            .send(Buffer.from("this is not a zip archive"))
            .expect(400);
        expect(garbage.body.error).toBe("invalid_package");

        const zip: AdmZip = new AdmZip();
        zip.addFile("readme.txt", Buffer.from("no nuspec here"));
        const nuspecless: request.Response = await request(fixture.app)
            .put(`/transactions/${txnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", pushKey)
            .attach("package", zip.toBuffer(), "nonuspec.1.0.0.nupkg")
            .expect(400);
        expect(nuspecless.body.error).toBe("invalid_package");
        expect(await fixture.nugetRepository.list(fixture.entityManager.fork())).toEqual([]);
    });

    it("requires an upload key allowed to publish the package and rejects personal keys", async () => {
        const fixture: NugetTestApp = await nugetTestAppModule.createNugetTestApp(root, testUtils.testDatabase);
        const bytes: Buffer = packageBytes("Demo.Auth", "1.0.0");
        const ownerTxnId: string = await openTransaction(fixture, pushKey);

        await request(fixture.app)
            .put(`/transactions/${ownerTxnId}/nuget/main/api/v2/package`)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(401);
        await request(fixture.app)
            .put(`/transactions/${ownerTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", "wrong-key")
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(401);

        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const personalTxnId: string = await openTransaction(fixture, personalKey);
        const personalDenied: request.Response = await request(fixture.app)
            .put(`/transactions/${personalTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", personalKey)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(403);
        expect(personalDenied.body.error).toBe("upload_forbidden");

        await fixture.entityManager.transactional(
            (entityManager: EntityManager) => RepositoryEntity.createMissing(entityManager, [new Mount("maven", "releases")]),
        );
        const mavenOnly: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "maven-only",
            ["/maven/releases"],
        );
        const mavenTxnId: string = await openTransaction(fixture, mavenOnly);
        await request(fixture.app)
            .put(`/transactions/${mavenTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", mavenOnly)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(403);

        const otherPackage: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "other-package",
            ["/nuget/main/demo.other"],
        );
        const otherTxnId: string = await openTransaction(fixture, otherPackage);
        await request(fixture.app)
            .put(`/transactions/${otherTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", otherPackage)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(403);
        expect(await fixture.nugetRepository.list(fixture.entityManager.fork())).toEqual([]);

        const thisPackage: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "this-package",
            ["/nuget/main/demo.auth"],
        );
        const allowedTxnId: string = await openTransaction(fixture, thisPackage);
        await request(fixture.app)
            .put(`/transactions/${allowedTxnId}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", thisPackage)
            .set("Content-Type", "application/octet-stream")
            .send(bytes)
            .expect(201);
        await commitTransaction(fixture, allowedTxnId, thisPackage);
        expect(await fixture.nugetRepository.list(fixture.entityManager.fork())).toHaveLength(1);
    });
});
