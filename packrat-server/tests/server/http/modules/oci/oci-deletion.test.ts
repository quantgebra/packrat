// soft-deletion of unused OCI repositories across the browser UI and REST API: pointer records get deletedAt while
// shared CAS bytes and other repositories pointing to the same digests stay intact, recorded pulls block deletion, and
// re-pushing revives soft-deleted pointer rows.

import type {EntityManager} from "@mikro-orm/sql";
import type {Express} from "express";
import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import type {PackageVersionDownloads} from "@/core/stats/download-stats";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciModule} from "@/modules/oci/oci-module";
import {OciBlobEntity} from "@/modules/oci/persistence/oci-blob-entity";
import {OciManifestEntity} from "@/modules/oci/persistence/oci-manifest-entity";
import {OciTagEntity} from "@/modules/oci/persistence/oci-tag-entity";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

const IMAGE_MEDIA_TYPE: string = "application/vnd.oci.image.manifest.v1+json";
const CONFIG_MEDIA_TYPE: string = "application/vnd.oci.image.config.v1+json";
const LAYER_MEDIA_TYPE: string = "application/vnd.oci.image.layer.v1.tar";

// =====================================================================================================================
// digests and raw bytes of one published test OCI image.
type PublishedTestImage = {
    configBytes: Buffer;
    configDigest: OciDigest;
    layerBytes: Buffer;
    layerDigest: OciDigest;
    manifestBytes: Buffer;
    manifestDigest: string;
    manifestDocument: Record<string, unknown>;
};

// =====================================================================================================================
// opens a transaction for staging OCI blobs and manifests.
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
// commits an open transaction.
async function commitTransaction(app: Express, key: string, transactionId: string): Promise<void> {
    await request(app)
        .post(`/transactions/${transactionId}/commit`)
        .set("Authorization", `Bearer ${key}`)
        .expect(200);
}

// =====================================================================================================================
// uploads a blob via the single-request POST /v2/transactions/:id/<name>/blobs/uploads/?digest=... endpoint.
async function pushBlobInTransaction(
    app: Express,
    key: string,
    transactionId: string,
    repositoryName: string,
    bytes: Buffer,
): Promise<OciDigest> {
    const result: OciDigest = OciDigest.fromBytes(bytes);
    await request(app)
        .post(`/v2/transactions/${transactionId}/${repositoryName}/blobs/uploads/`)
        .query({digest: result.value})
        .auth("token", key)
        .set("Content-Type", "application/octet-stream")
        .send(bytes)
        .expect(201);
    return result;
}

// =====================================================================================================================
// stages and commits a manifest document to <name>:<reference> and returns its sha256:... digest.
async function pushManifest(
    app: Express,
    key: string,
    repositoryName: string,
    reference: string,
    document: Record<string, unknown>,
): Promise<string> {
    const txnId: string = await openTransaction(app, key);
    const bytes: Buffer = Buffer.from(JSON.stringify(document));
    const result: string = OciDigest.fromBytes(bytes).value;
    await request(app)
        .put(`/v2/transactions/${txnId}/${repositoryName}/manifests/${reference}`)
        .auth("token", key)
        .set("Content-Type", IMAGE_MEDIA_TYPE)
        .send(bytes.toString("utf8"))
        .expect(201);
    await commitTransaction(app, key, txnId);
    return result;
}

// =====================================================================================================================
// pushes a complete test image (config blob, layer blob, and tagged manifest) to repositoryName inside a transaction.
async function pushImage(
    app: Express,
    key: string,
    repositoryName: string,
    tag: string = "latest",
    layerLabel: string = "shared-oci-cas-layer",
): Promise<PublishedTestImage> {
    const txnId: string = await openTransaction(app, key);
    const configBytes: Buffer = Buffer.from(
        JSON.stringify({
            architecture: "amd64",
            os: "linux",
        }),
    );
    const layerBytes: Buffer = Buffer.from(layerLabel);
    const configDigest: OciDigest = await pushBlobInTransaction(app, key, txnId, repositoryName, configBytes);
    const layerDigest: OciDigest = await pushBlobInTransaction(app, key, txnId, repositoryName, layerBytes);
    const manifestDocument: Record<string, unknown> = {
        schemaVersion: 2,
        mediaType: IMAGE_MEDIA_TYPE,
        config: {
            mediaType: CONFIG_MEDIA_TYPE,
            digest: configDigest.value,
            size: configBytes.length,
        },
        layers: [
            {
                mediaType: LAYER_MEDIA_TYPE,
                digest: layerDigest.value,
                size: layerBytes.length,
            },
        ],
    };
    const manifestBytes: Buffer = Buffer.from(JSON.stringify(manifestDocument));
    const manifestDigest: string = OciDigest.fromBytes(manifestBytes).value;
    await request(app)
        .put(`/v2/transactions/${txnId}/${repositoryName}/manifests/${tag}`)
        .auth("token", key)
        .set("Content-Type", IMAGE_MEDIA_TYPE)
        .send(manifestBytes.toString("utf8"))
        .expect(201);
    await commitTransaction(app, key, txnId);
    const result: PublishedTestImage = {
        configBytes,
        configDigest,
        layerBytes,
        layerDigest,
        manifestBytes,
        manifestDigest,
        manifestDocument,
    };
    return result;
}

// =====================================================================================================================
// signs in a browser user with or without administrator rights.
async function loginBrowser(app: Express, isAdmin: boolean): Promise<ReturnType<typeof request.agent>> {
    const loginName: string = isAdmin ? "oci-delete-admin" : "oci-delete-viewer";
    const result: ReturnType<typeof request.agent> = await testUtils.loginTestUser(app, {
        subject: loginName,
        loginName,
        isAdmin,
    });
    return result;
}

// =====================================================================================================================
// extracts the CSRF token rendered in the OCI repository deletion form.
async function readCsrfToken(browser: ReturnType<typeof request.agent>, repositoryName: string): Promise<string> {
    const page: request.Response = await browser
        .get(`/oci-ui/repository/${encodeURIComponent(repositoryName)}`)
        .expect(200);
    const result: string = /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? "";
    expect(result).not.toBe("");
    return result;
}

// =====================================================================================================================
// waits for asynchronous download counter persistence to reach expectedCount for repositoryName.
async function waitForOciPulls(
    testServer: TestServer,
    repositoryName: string,
    expectedCount: number,
): Promise<void> {
    let total: number = -1;
    for (let attempt: number = 0; attempt < 40 && total !== expectedCount; attempt += 1) {
        const counts: PackageVersionDownloads[] = await testServer.packRatServer.entityManager.transactional(
            (entityManager: EntityManager) =>
                testServer.packRatServer.downloadStats.countsForPackage(
                    entityManager,
                    OciModule.mount,
                    repositoryName,
                ),
        );
        total = counts.reduce((sum, entry) => sum + entry.downloadCount, 0);
        if (total !== expectedCount) {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 25);
            });
        }
    }
    expect(total).toBe(expectedCount);
}

afterAll(async () => {
    await testUtils.testDatabase.close();
});

describe("OCI repository soft-deletion", () => {
    it("shows browser deletion only to administrators, enforces CSRF, soft-deletes pointers, and preserves shared CAS bytes", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const publishKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "oci-publisher",
            ["/oci/main"],
        );

        // push identical config, layer, and manifest bytes into two separate OCI repositories
        const firstImage: PublishedTestImage = await pushImage(testServer.app, publishKey, "team/app", "latest");
        await pushManifest(testServer.app, publishKey, "team/app", "v1.0.0", firstImage.manifestDocument);
        await pushImage(testServer.app, publishKey, "other/app", "latest");

        // open an in-progress resumable upload inside an open transaction on team/app to verify it is cancelled on deletion
        const pendingTxnId: string = await openTransaction(testServer.app, publishKey);
        const pendingUpload: request.Response = await request(testServer.app)
            .post(`/v2/transactions/${pendingTxnId}/team/app/blobs/uploads/`)
            .auth("token", publishKey)
            .expect(202);
        const pendingUploadLocation: string = pendingUpload.headers.location;

        // non-administrators do not see the delete form and are refused with 403 even with their session CSRF token
        const viewer: ReturnType<typeof request.agent> = await loginBrowser(testServer.app, false);
        const viewerPage: request.Response = await viewer.get("/oci-ui/repository/team%2Fapp").expect(200);
        expect(viewerPage.text).not.toContain("Delete OCI repository");
        const viewerMe: request.Response = await viewer.get("/api/me").expect(200);
        await viewer
            .post("/oci-ui/repository/team%2Fapp/delete")
            .type("form")
            .send({_csrf: viewerMe.body.user.csrfToken})
            .expect(403);

        // administrators see the delete form, must supply _csrf, and soft-delete team/app
        const administrator: ReturnType<typeof request.agent> = await loginBrowser(testServer.app, true);
        const adminPage: request.Response = await administrator.get("/oci-ui/repository/team%2Fapp").expect(200);
        expect(adminPage.text).toContain("Delete OCI repository");
        expect(adminPage.text).toContain('class="oci-delete"');
        await administrator.post("/oci-ui/repository/team%2Fapp/delete").type("form").send({}).expect(403);

        const csrfToken: string = await readCsrfToken(administrator, "team/app");
        const deletedResponse: request.Response = await administrator
            .post("/oci-ui/repository/team%2Fapp/delete")
            .type("form")
            .send({_csrf: csrfToken})
            .expect(303);
        expect(decodeURIComponent(deletedResponse.headers.location)).toContain(
            "Deleted OCI repository team/app (2 tags, 1 manifest).",
        );

        const indexAfterDelete: request.Response = await administrator
            .get(deletedResponse.headers.location)
            .expect(200);
        expect(indexAfterDelete.text).toContain("Deleted OCI repository team/app (2 tags, 1 manifest).");
        expect(indexAfterDelete.text).not.toContain("/oci-ui/repository/team%2Fapp");
        expect(indexAfterDelete.text).toContain("/oci-ui/repository/other%2Fapp");

        // team/app is gone from browser pages, /v2 endpoints, and pending uploads
        await administrator.get("/oci-ui/repository/team%2Fapp").expect(404);
        await request(testServer.app).get("/v2/team/app/manifests/latest").auth("token", publishKey).expect(404);
        await request(testServer.app)
            .get(`/v2/team/app/manifests/${firstImage.manifestDigest}`)
            .auth("token", publishKey)
            .expect(404);
        await request(testServer.app)
            .get(`/v2/team/app/blobs/${firstImage.layerDigest.value}`)
            .auth("token", publishKey)
            .expect(404);
        await request(testServer.app).get("/v2/team/app/tags/list").auth("token", publishKey).expect(200, {
            name: "team/app",
            tags: [],
        });
        await request(testServer.app).get(pendingUploadLocation).auth("token", publishKey).expect(404);

        // database pointer rows for team/app remain marked with deletedAt, while CAS bytes and other/app stay intact
        await testServer.packRatServer.entityManager.transactional(async (entityManager: EntityManager) => {
            const deletedTag: OciTagEntity | null = await OciTagEntity.findAnyByRepositoryAndName(
                entityManager,
                "team/app",
                "latest",
            );
            const activeTag: OciTagEntity | null = await OciTagEntity.findByRepositoryAndName(
                entityManager,
                "team/app",
                "latest",
            );
            expect(deletedTag).not.toBeNull();
            expect(deletedTag?.deletedAt).toBeInstanceOf(Date);
            expect(activeTag).toBeNull();

            const deletedManifest: OciManifestEntity | null = await OciManifestEntity.findAnyByRepositoryAndDigest(
                entityManager,
                "team/app",
                firstImage.manifestDigest,
            );
            expect(deletedManifest?.deletedAt).toBeInstanceOf(Date);

            const deletedBlob: OciBlobEntity | null = await OciBlobEntity.findAnyByRepositoryAndDigest(
                entityManager,
                "team/app",
                firstImage.layerDigest.value,
            );
            expect(deletedBlob?.deletedAt).toBeInstanceOf(Date);
        });

        const casBytes: Buffer = await testServer.packRatServer.oci!.ociRepository.readBlob(firstImage.layerDigest);
        expect(casBytes.equals(firstImage.layerBytes)).toBe(true);

        // other/app sharing the exact same CAS blobs and manifest digest continues to serve normally
        await request(testServer.app)
            .get("/v2/other/app/manifests/latest")
            .auth("token", publishKey)
            .expect(200)
            .expect("Docker-Content-Digest", firstImage.manifestDigest);
        await request(testServer.app)
            .get(`/v2/other/app/blobs/${firstImage.layerDigest.value}`)
            .auth("token", publishKey)
            .expect(200)
            .expect(firstImage.layerBytes);
        await administrator.get("/oci-ui/repository/other%2Fapp").expect(200);
    });

    it("authorizes DELETE /api/oci/repositories/* for scoped OCI keys and admin sessions, and records audit logs", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalReadOnlyKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const npmOnlyKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "npm-only",
            ["/npm/main"],
        );
        const teamOciKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "team-oci",
            ["/oci/main/team"],
        );
        const allOciKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "all-oci",
            ["/oci/main"],
        );

        await pushImage(testServer.app, allOciKey, "team/service", "v1");
        await pushImage(testServer.app, allOciKey, "team/encoded", "v1");
        await pushImage(testServer.app, allOciKey, "other/service", "v1");

        // unauthenticated, read-only, and wrong-scope keys are rejected
        await request(testServer.app).delete("/api/oci/repositories/team/service").expect(401);
        await request(testServer.app)
            .delete("/api/oci/repositories/team/service")
            .set("Authorization", `Bearer ${personalReadOnlyKey}`)
            .expect(403, {error: "repository_delete_forbidden"});
        await request(testServer.app)
            .delete("/api/oci/repositories/team/service")
            .set("Authorization", `Bearer ${npmOnlyKey}`)
            .expect(403, {error: "repository_delete_forbidden"});
        await request(testServer.app)
            .delete("/api/oci/repositories/other/service")
            .set("Authorization", `Bearer ${teamOciKey}`)
            .expect(403, {error: "repository_delete_forbidden"});

        // invalid repository names (including reserved "transactions") return 400
        await request(testServer.app)
            .delete("/api/oci/repositories/Team/Invalid")
            .set("Authorization", `Bearer ${allOciKey}`)
            .expect(400, {error: "invalid_oci_repository_name"});
        await request(testServer.app)
            .delete("/api/oci/repositories/transactions/service")
            .set("Authorization", `Bearer ${allOciKey}`)
            .expect(400, {error: "invalid_oci_repository_name"});
        await request(testServer.app)
            .delete("/api/oci/repositories")
            .set("Authorization", `Bearer ${allOciKey}`)
            .expect(400, {error: "invalid_oci_repository_name"});

        // scoped key (/oci/main/team) deletes team/service (multi-segment path) and team%2Fencoded (encoded path)
        const deletedMultiSegment: request.Response = await request(testServer.app)
            .delete("/api/oci/repositories/team/service")
            .set("Authorization", `Bearer ${teamOciKey}`)
            .expect(200);
        expect(deletedMultiSegment.body).toEqual({
            status: "deleted",
            repositoryName: "team/service",
            deletedTagCount: 1,
            deletedManifestCount: 1,
            deletedBlobCount: 2,
        });

        // deleting an already-deleted repository returns 404
        await request(testServer.app)
            .delete("/api/oci/repositories/team/service")
            .set("Authorization", `Bearer ${teamOciKey}`)
            .expect(404, {error: "oci_repository_not_found"});

        await request(testServer.app)
            .delete("/api/oci/repositories/team%2Fencoded")
            .set("Authorization", `Bearer ${teamOciKey}`)
            .expect(200);

        // cookie-authenticated browser admin requires matching Origin header on the JSON API
        const administrator: ReturnType<typeof request.agent> = await loginBrowser(testServer.app, true);
        await administrator.delete("/api/oci/repositories/other/service").expect(403, {error: "page_origin_required"});

        await administrator
            .delete("/api/oci/repositories/other/service")
            .set("Host", "packrat.test")
            .set("Origin", "http://packrat.test")
            .expect(200);

        await testServer.packRatServer.auditService.drain();
        const auditResponse: request.Response = await administrator
            .get("/api/monitoring/logs")
            .query({action: "OCI_REPOSITORY_DELETED"})
            .expect(200);
        expect(auditResponse.body.items.length).toBe(3);
    });

    it("refuses deletion when a repository has recorded pulls, while allowing deletion of unpulled repositories sharing CAS blobs", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const ociKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "oci-pulls-key",
            ["/oci/main"],
        );
        const sharedImage: PublishedTestImage = await pushImage(testServer.app, ociKey, "team/pulled", "latest");
        await pushImage(testServer.app, ociKey, "team/unpulled", "latest");

        // HEAD checks do not record pulls
        await request(testServer.app).head("/v2/team/unpulled/manifests/latest").auth("token", ociKey).expect(200);
        await request(testServer.app)
            .head(`/v2/team/unpulled/blobs/${sharedImage.layerDigest.value}`)
            .auth("token", ociKey)
            .expect(200);

        // GET manifest on team/pulled records a pull
        await request(testServer.app).get("/v2/team/pulled/manifests/latest").auth("token", ociKey).expect(200);
        await waitForOciPulls(testServer, "team/pulled", 1);

        // team/unpulled shares the exact same CAS blobs, has 0 pulls, and can still be deleted
        await request(testServer.app)
            .delete("/api/oci/repositories/team/unpulled")
            .set("Authorization", `Bearer ${ociKey}`)
            .expect(200);

        // team/pulled is refused with 409 on the REST API and 303 error banner in the browser UI
        await request(testServer.app)
            .delete("/api/oci/repositories/team/pulled")
            .set("Authorization", `Bearer ${ociKey}`)
            .expect(409, {error: "oci_repository_has_downloads"});

        const administrator: ReturnType<typeof request.agent> = await loginBrowser(testServer.app, true);
        const csrfToken: string = await readCsrfToken(administrator, "team/pulled");
        const browserRefusal: request.Response = await administrator
            .post("/oci-ui/repository/team%2Fpulled/delete")
            .type("form")
            .send({_csrf: csrfToken})
            .expect(303);
        expect(decodeURIComponent(browserRefusal.headers.location)).toContain("recorded pulls");
        const refusalPage: request.Response = await administrator.get(browserRefusal.headers.location).expect(200);
        expect(refusalPage.text).toContain("An OCI repository with recorded pulls cannot be deleted.");

        // team/pulled remains readable after refusal
        await request(testServer.app).get("/v2/team/pulled/manifests/latest").auth("token", ociKey).expect(200);
    });

    it("requires re-uploading blobs before republishing to a soft-deleted repository and revives its pointer rows cleanly", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const ociKey: string = await uploadKeyFixture.createUploadKey(
            testUtils.testDatabase,
            "oci-repush-key",
            ["/oci/main"],
        );
        const initialImage: PublishedTestImage = await pushImage(testServer.app, ociKey, "team/repush", "latest");

        await request(testServer.app)
            .delete("/api/oci/repositories/team/repush")
            .set("Authorization", `Bearer ${ociKey}`)
            .expect(200);

        // soft-deleted blob pointers cannot be referenced by a new manifest without re-uploading the blobs
        const prematureTxnId: string = await openTransaction(testServer.app, ociKey);
        const prematurePublish: request.Response = await request(testServer.app)
            .put(`/v2/transactions/${prematureTxnId}/team/repush/manifests/latest`)
            .auth("token", ociKey)
            .set("Content-Type", IMAGE_MEDIA_TYPE)
            .send(initialImage.manifestBytes.toString("utf8"))
            .expect(400);
        expect(prematurePublish.body.errors[0].code).toBe("MANIFEST_BLOB_UNKNOWN");

        // re-pushing blobs, manifest, and tag revives the soft-deleted pointer rows without unique-key conflicts
        const revivedImage: PublishedTestImage = await pushImage(testServer.app, ociKey, "team/repush", "latest");
        expect(revivedImage.manifestDigest).toBe(initialImage.manifestDigest);

        await request(testServer.app)
            .get("/v2/team/repush/manifests/latest")
            .auth("token", ociKey)
            .expect(200)
            .expect("Docker-Content-Digest", revivedImage.manifestDigest);
        await request(testServer.app)
            .get(`/v2/team/repush/blobs/${revivedImage.layerDigest.value}`)
            .auth("token", ociKey)
            .expect(200)
            .expect(revivedImage.layerBytes);

        const viewer: ReturnType<typeof request.agent> = await loginBrowser(testServer.app, false);
        await viewer.get("/oci-ui/repository/team%2Frepush").expect(200);
    });
});
