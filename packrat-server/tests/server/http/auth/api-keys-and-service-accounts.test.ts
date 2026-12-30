// checks the unified API key, service-account, RBAC publish-role, and read-only ceiling workflows across
// /account/keys, /account/keys/new, /admin/users, /admin/roles, and /admin/auth.

import * as crypto from "node:crypto";
import type {EntityManager} from "@mikro-orm/sql";
import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";
import * as testUtils from "@/tests/support/test-utils";
import {TestServer} from "@/tests/support/test-server";

// maximum time allowed for a test that opens a server or uses the database.
const TEST_TIMEOUT_MS: number = 20000;

// =====================================================================================================================
// extract the newly minted API key revealed once in the /account/keys HTML banner.
function readMintedKey(html: string): string {
    const match: RegExpExecArray | null = /<code>(pr_[A-Za-z0-9_-]{30,})<\/code>/.exec(html);
    if (match === null) {
        throw new Error("expected minted pr_... key in /account/keys banner");
    }
    const result: string = match[1];
    return result;
}

// =====================================================================================================================
// extract the detail URL (/account/keys/<id>) associated with a named key row on /account/keys.
function readDetailPathForName(html: string, keyName: string): string {
    const escapedName: string = keyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern: RegExp = new RegExp(
        `href="(/account/keys/[0-9a-f-]+)"><strong>${escapedName}</strong>`,
    );
    const match: RegExpExecArray | null = pattern.exec(html);
    if (match === null) {
        throw new Error(`expected detail link for key "${keyName}"`);
    }
    const result: string = match[1];
    return result;
}

// =====================================================================================================================
// extract the key ID associated with a named row in /account/keys so tests can revoke a specific key.
function readRevokePathForName(html: string, keyName: string): string {
    const escapedName: string = keyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern: RegExp = new RegExp(
        `<strong>${escapedName}</strong>[\\s\\S]*?action="(/account/keys/[0-9a-f-]+/revoke)"`,
    );
    const match: RegExpExecArray | null = pattern.exec(html);
    if (match === null) {
        throw new Error(`expected revoke form for key "${keyName}"`);
    }
    const result: string = match[1];
    return result;
}

// =====================================================================================================================
// extract the regenerate action URL (/account/keys/<id>/regenerate) associated with a named key row on /account/keys.
function readRegeneratePathForName(html: string, keyName: string): string {
    const escapedName: string = keyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern: RegExp = new RegExp(
        `<strong>${escapedName}</strong>[\\s\\S]*?action="(/account/keys/[0-9a-f-]+/regenerate)"`,
    );
    const match: RegExpExecArray | null = pattern.exec(html);
    if (match === null) {
        throw new Error(`expected regenerate form for key "${keyName}"`);
    }
    const result: string = match[1];
    return result;
}

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("unified api keys, service accounts, and rbac publish scopes", () => {
    it("separates administrator privileges from publishing, defaults personal keys to read-only, and enforces ceilings", async () => {
        const {app}: TestServer = await TestServer.create(testUtils.testDatabase);
        const adminAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {
                loginName: "key-admin",
                isAdmin: true,
            },
        );
        const meBody: {user: {userId: string; csrfToken: string}} = (await adminAgent.get("/api/me").expect(200)).body;
        const adminUserId: string = meBody.user.userId;
        const adminCsrf: string = meBody.user.csrfToken;

        // personal key workbench pre-selects the read-only ceiling by default
        const newForm: request.Response = await adminAgent.get("/account/keys/new").expect(200);
        expect(newForm.text).toContain("New API key");
        expect(newForm.text).toContain("Permission ceiling");
        expect(newForm.text).toMatch(/name="ceiling" value="readonly" checked/);

        const fullCreated: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "admin-full-key",
                expiresInDays: "30",
                ceiling: "full",
            })
            .expect(200);
        const fullKey: string = readMintedKey(fullCreated.text);

        // omitting ceiling on a personal key also defaults safely to read-only
        const readOnlyCreated: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "admin-readonly-key",
                expiresInDays: "30",
            })
            .expect(200);
        const readOnlyKey: string = readMintedKey(readOnlyCreated.text);

        // holding administrators alone does NOT allow an API key to publish, even with ceiling="full"
        const ungrantedTx: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${fullKey}`)
            .expect(201);
        await request(app)
            .put(`/transactions/${ungrantedTx.body.id}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`)
            .set("Authorization", `Bearer ${fullKey}`)
            .send(Buffer.from("jar-bytes"))
            .expect(403);

        // explicitly assigning publish:maven:releases enables publishing on the full key, while the read-only key stays capped
        await adminAgent
            .post(`/admin/users/${adminUserId}/roles`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                roleNames: ["administrators", "publish:maven:releases"],
            })
            .expect(200);

        const fullTx: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${fullKey}`)
            .expect(201);
        await request(app)
            .put(`/transactions/${fullTx.body.id}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`)
            .set("Authorization", `Bearer ${fullKey}`)
            .send(Buffer.from("jar-bytes"))
            .expect(201);

        const readOnlyTx: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${readOnlyKey}`)
            .expect(201);
        await request(app)
            .put(`/transactions/${readOnlyTx.body.id}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`)
            .set("Authorization", `Bearer ${readOnlyKey}`)
            .send(Buffer.from("jar-bytes"))
            .expect(403);

        // the read-only key still reads catalog APIs and downloads the skills archive
        await request(app)
            .get("/api/skills")
            .set("Authorization", `Bearer ${readOnlyKey}`)
            .expect(200);

        const skillsDownload: request.Response = await adminAgent
            .get("/account/keys/skills.tar.gz")
            .expect(200);
        expect(skillsDownload.headers["content-type"]).toContain("application/gzip");

        // revoking one key leaves the user's other active key working
        const revokeFullPath: string = readRevokePathForName(readOnlyCreated.text, "admin-full-key");
        await adminAgent
            .post(revokeFullPath)
            .type("form")
            .send({_csrf: adminCsrf})
            .expect(200);

        await request(app)
            .get("/api/skills")
            .set("Authorization", `Bearer ${fullKey}`)
            .expect(401);

        await request(app)
            .get("/api/skills")
            .set("Authorization", `Bearer ${readOnlyKey}`)
            .expect(200);
    }, TEST_TIMEOUT_MS);

    it("shows post-creation API key permissions, ceiling suppression, key activity, and /api/whoami", async () => {
        const {app}: TestServer = await TestServer.create(testUtils.testDatabase);
        const adminAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {
                loginName: "inspect-admin",
                isAdmin: true,
            },
        );
        const adminMe: {user: {userId: string; csrfToken: string}} = (await adminAgent.get("/api/me").expect(200)).body;
        const adminUserId: string = adminMe.user.userId;
        const adminCsrf: string = adminMe.user.csrfToken;

        const memberAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {loginName: "inspect-member"},
        );
        const memberCsrf: string = (await memberAgent.get("/api/me").expect(200)).body.user.csrfToken;

        const adminFullPage: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "personal-full",
                expiresInDays: "30",
                ceiling: "full",
            })
            .expect(200);
        const adminFullToken: string = readMintedKey(adminFullPage.text);

        const adminCappedPage: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "personal-capped",
                expiresInDays: "30",
                ceiling: "readonly",
            })
            .expect(200);
        const adminCappedToken: string = readMintedKey(adminCappedPage.text);

        const memberKeyPage: request.Response = await memberAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: memberCsrf,
                name: "member-default",
                expiresInDays: "30",
                ceiling: "full",
            })
            .expect(200);
        const memberToken: string = readMintedKey(memberKeyPage.text);

        const fullDetailPath: string = readDetailPathForName(adminCappedPage.text, "personal-full");
        const cappedDetailPath: string = readDetailPathForName(adminCappedPage.text, "personal-capped");
        const memberDetailPath: string = readDetailPathForName(memberKeyPage.text, "member-default");

        // before any publish:* role is assigned, even an admin's full-ceiling key shows read & download only
        const adminOnlyDetail: request.Response = await adminAgent.get(fullDetailPath).expect(200);
        expect(adminOnlyDetail.text).toContain("read &amp; download only");
        expect(adminOnlyDetail.text).toContain("holds administrative access only; assign a publish:* role to allow publishing");
        expect(adminOnlyDetail.text).toContain("server administration (browser UI only; does not grant publishing)");

        const adminOnlyWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${adminFullToken}`)
            .expect(200);
        expect(adminOnlyWhoami.body.permissions.isAdmin).toBe(false);
        expect(adminOnlyWhoami.body.permissions.canPublish).toBe(false);
        expect(adminOnlyWhoami.body.permissions.repositoryPaths).toEqual([]);

        // now explicitly assign publish:all alongside administrators
        await adminAgent
            .post(`/admin/users/${adminUserId}/roles`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                roleNames: ["administrators", "publish:all"],
            })
            .expect(200);

        // /account/keys inventory now clearly distinguishes the publish-capable key from the read-only key
        const refreshedInventory: request.Response = await adminAgent.get("/account/keys").expect(200);
        expect(refreshedInventory.text).toContain("publish: all repositories (/)");
        expect(refreshedInventory.text).toContain("read-only ceiling");

        // perform a publish-staging request with personal-full so an audit event is recorded against that key
        const txResponse: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${adminFullToken}`)
            .expect(201);
        await request(app)
            .put(`/transactions/${String(txResponse.body.id)}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`)
            .set("Authorization", `Bearer ${adminFullToken}`)
            .send(Buffer.from("jar-bytes"))
            .expect(201);

        // wait briefly for asynchronous audit flush, then inspect the full-permission key detail page
        let hasRecordedKeyActivity: boolean = false;
        let fullDetailHtml: string = "";
        for (let attempt: number = 0; attempt < 20 && !hasRecordedKeyActivity; attempt += 1) {
            const detailResponse: request.Response = await adminAgent.get(fullDetailPath).expect(200);
            fullDetailHtml = detailResponse.text;
            hasRecordedKeyActivity = fullDetailHtml.includes("MAVEN_") || fullDetailHtml.includes("TRANSACTION_");
            if (!hasRecordedKeyActivity) {
                await new Promise<void>((resolve) => setTimeout(resolve, 25));
            }
        }
        expect(fullDetailHtml).toContain("can publish");
        expect(fullDetailHtml).toContain("publish on all repositories (/)");
        expect(hasRecordedKeyActivity).toBe(true);

        // the read-only key detail page shows that publish:all is suppressed by the ceiling (while administrators has no write grant)
        const cappedDetail: request.Response = await adminAgent.get(cappedDetailPath).expect(200);
        expect(cappedDetail.text).toContain("read &amp; download only");
        expect(cappedDetail.text).toContain("suppressed by read-only ceiling");
        expect(cappedDetail.text).toContain("capped by this key&#39;s read-only ceiling");

        // non-admins can inspect their own key's permissions, cannot inspect another user's key, and get 404 on unknown
        const memberOwnDetail: request.Response = await memberAgent.get(memberDetailPath).expect(200);
        expect(memberOwnDetail.text).toContain("holds no publish roles");
        await memberAgent.get(fullDetailPath).expect(403);
        await adminAgent.get("/account/keys/00000000-0000-0000-0000-000000000000").expect(404);

        // GET /api/whoami requires an API key (refusing browser cookies alone) and reports effective permissions
        await adminAgent.get("/api/whoami").expect(401);
        const fullWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${adminFullToken}`)
            .expect(200);
        expect(fullWhoami.body.key.name).toBe("personal-full");
        expect(fullWhoami.body.key.isReadOnly).toBe(false);
        expect(fullWhoami.body.permissions.isAdmin).toBe(false);
        expect(fullWhoami.body.permissions.canPublish).toBe(true);
        expect(fullWhoami.body.permissions.repositoryPaths).toEqual(["/"]);

        const cappedWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${adminCappedToken}`)
            .expect(200);
        expect(cappedWhoami.body.key.name).toBe("personal-capped");
        expect(cappedWhoami.body.key.isReadOnly).toBe(true);
        expect(cappedWhoami.body.permissions.canPublish).toBe(false);
        expect(cappedWhoami.body.permissions.repositoryPaths).toEqual([]);

        const memberWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${memberToken}`)
            .expect(200);
        expect(memberWhoami.body.permissions.canPublish).toBe(false);

        // monitoring logs filter by apiKeyId and include the human-readable actorApiKeyLabel
        const fullKeyId: string = String(fullWhoami.body.key.id);
        const keyLogs: request.Response = await adminAgent
            .get("/api/monitoring/logs")
            .query({apiKeyId: fullKeyId})
            .expect(200);
        expect(keyLogs.body.items.length).toBeGreaterThan(0);
        expect(keyLogs.body.items[0].actorApiKeyId).toBe(fullKeyId);
        expect(keyLogs.body.items[0].actorApiKeyLabel).toContain("personal-full (pr_");
    }, TEST_TIMEOUT_MS);

    it("manages service accounts, repository publish roles, custom subpath rules, and account disablement", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const app: TestServer["app"] = testServer.app;
        const adminAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {
                loginName: "ops-admin",
                isAdmin: true,
            },
        );
        const adminCsrf: string = (await adminAgent.get("/api/me").expect(200)).body.user.csrfToken;

        const memberAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {loginName: "regular-dev"},
        );
        const memberCsrf: string = (await memberAgent.get("/api/me").expect(200)).body.user.csrfToken;

        // non-administrators cannot access /admin/users, /admin/roles, or /admin/auth
        await memberAgent.get("/admin/users").expect(403);
        await memberAgent.get("/admin/roles").expect(403);
        await memberAgent.get("/admin/auth").expect(403);

        // administrators see auto-generated publish roles on /admin/roles and OIDC settings on /admin/auth
        const rolesPage: request.Response = await adminAgent.get("/admin/roles").expect(200);
        expect(rolesPage.text).toContain("publish:all");
        expect(rolesPage.text).toContain("publish:maven:releases");

        const authPage: request.Response = await adminAgent.get("/admin/auth").expect(200);
        expect(authPage.text).toContain("Authentication");

        // create a service account granted only publish:maven:releases
        const serviceAccountForm: request.Response = await adminAgent
            .get("/admin/users/service-accounts/new")
            .expect(200);
        expect(serviceAccountForm.text).toContain("New service account");
        expect(serviceAccountForm.text).toContain("publish:maven:releases");

        const afterCreateSa: request.Response = await adminAgent
            .post("/admin/users/service-accounts")
            .type("form")
            .send({
                _csrf: adminCsrf,
                username: "github-maven-ci",
                displayName: "GitHub Maven CI",
                roleNames: ["publish:maven:releases"],
            })
            .expect(200);
        expect(afterCreateSa.text).toContain("github-maven-ci");

        const serviceAccount: UserRecord | null = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => entityManager.findOne(
                UserRecord,
                {
                    issuer: UserRecord.SERVICE_ISSUER,
                    username: "github-maven-ci",
                },
            ),
        );
        if (serviceAccount === null) {
            throw new Error("expected github-maven-ci service account in database");
        }

        // a non-admin cannot mint a key on behalf of the service account
        await memberAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: memberCsrf,
                name: "unauthorized-sa-key",
                userId: serviceAccount.id,
            })
            .expect(400);

        // the admin inspects the service account detail workbench and issues an API key for it
        const detailPage: request.Response = await adminAgent
            .get(`/admin/users/${serviceAccount.id}/roles`)
            .expect(200);
        expect(detailPage.text).toContain("GitHub Maven CI");
        expect(detailPage.text).toContain("publish:maven:releases");

        const saKeyCreated: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "gh-actions-workflow",
                expiresInDays: "90",
                userId: serviceAccount.id,
                ceiling: "full",
            })
            .expect(200);
        const saToken: string = readMintedKey(saKeyCreated.text);

        // the service-account key can stage files in /maven/releases, but is refused on /artifacts/main
        const openedTx: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${saToken}`)
            .expect(201);
        const txId: string = String(openedTx.body.id);

        await request(app)
            .put(`/transactions/${txId}/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar`)
            .set("Authorization", `Bearer ${saToken}`)
            .send(Buffer.from("jar-bytes"))
            .expect(201);

        const artifactBytes: Buffer = Buffer.from("zip-bytes");
        const buildInfoJson: string = JSON.stringify({
            schema: "packrat.v1.buildinfo",
            builder: "github-actions",
            repo: "https://github.com/example/demo",
            commit: "0123456789abcdef0123456789abcdef01234567",
            tools: {node: "24"},
            builtAt: new Date().toISOString(),
            outputs: [
                {
                    name: "bundle.zip",
                    digest: `sha256:${crypto.createHash("sha256").update(artifactBytes).digest("hex")}`,
                    size: artifactBytes.length,
                    mediaType: "application/zip",
                },
            ],
        });

        await request(app)
            .post(`/transactions/${txId}/artifacts/main/demo-bundle/1.0.0`)
            .set("Authorization", `Bearer ${saToken}`)
            .attach("artifacts", Buffer.from(buildInfoJson), "buildinfo.json")
            .attach("artifacts", artifactBytes, "bundle.zip")
            .expect(403);

        // create a custom role with a sub-path publish rule and assign it to the service account
        await adminAgent
            .post("/admin/roles")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "artifacts-publisher",
                description: "Publishes demo-bundle under /artifacts/main/demo-bundle",
            })
            .expect(200);

        await adminAgent
            .post("/admin/roles/rules")
            .type("form")
            .send({
                _csrf: adminCsrf,
                roleName: "artifacts-publisher",
                permission: "publish",
                repositoryPath: "/artifacts/main",
                pathPrefix: "demo-bundle",
            })
            .expect(200);

        await adminAgent
            .post(`/admin/users/${serviceAccount.id}/roles`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                roleNames: ["publish:maven:releases", "artifacts-publisher"],
            })
            .expect(200);

        // the existing service-account key immediately reflects the updated sub-path publish rule
        await request(app)
            .post(`/transactions/${txId}/artifacts/main/demo-bundle/1.0.0`)
            .set("Authorization", `Bearer ${saToken}`)
            .attach("artifacts", Buffer.from(buildInfoJson), "buildinfo.json")
            .attach("artifacts", artifactBytes, "bundle.zip")
            .expect(200);

        // staging under a different sub-path (/artifacts/main/other-bundle) is still refused with 403
        await request(app)
            .post(`/transactions/${txId}/artifacts/main/other-bundle/1.0.0`)
            .set("Authorization", `Bearer ${saToken}`)
            .attach("artifacts", Buffer.from(buildInfoJson), "buildinfo.json")
            .attach("artifacts", artifactBytes, "bundle.zip")
            .expect(403);

        // disabling the service account immediately blocks all keys owned by it
        await adminAgent
            .post(`/admin/users/${serviceAccount.id}/disable`)
            .type("form")
            .send({_csrf: adminCsrf})
            .expect(200);

        await request(app)
            .get("/api/skills")
            .set("Authorization", `Bearer ${saToken}`)
            .expect(401);
    }, TEST_TIMEOUT_MS);

    it("regenerates personal and service-account keys in place on /account/keys and /account/keys/:id while preserving audit history", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const app: TestServer["app"] = testServer.app;
        const adminAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {
                loginName: "rotate-admin",
                isAdmin: true,
            },
        );
        const adminMe: {user: {userId: string; csrfToken: string}} = (await adminAgent.get("/api/me").expect(200)).body;
        const adminUserId: string = adminMe.user.userId;
        const adminCsrf: string = adminMe.user.csrfToken;

        const memberAgent: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            app,
            {loginName: "rotate-member"},
        );
        const memberCsrf: string = (await memberAgent.get("/api/me").expect(200)).body.user.csrfToken;

        await adminAgent
            .post(`/admin/users/${adminUserId}/roles`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                roleNames: ["administrators", "publish:maven:releases"],
            })
            .expect(200);

        // create an admin personal key, record audited activity with it, then regenerate it from /account/keys
        const createdPersonal: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "admin-rotatable",
                expiresInDays: "90",
                ceiling: "full",
            })
            .expect(200);
        const firstPersonalToken: string = readMintedKey(createdPersonal.text);
        const personalDetailPath: string = readDetailPathForName(createdPersonal.text, "admin-rotatable");
        const personalRegeneratePath: string = readRegeneratePathForName(createdPersonal.text, "admin-rotatable");

        const beforeWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${firstPersonalToken}`)
            .expect(200);
        const personalKeyId: string = String(beforeWhoami.body.key.id);

        const txResponse: request.Response = await request(app)
            .post("/transactions")
            .set("Authorization", `Bearer ${firstPersonalToken}`)
            .expect(201);
        await request(app)
            .put(`/transactions/${String(txResponse.body.id)}/maven/releases/com/example/rotate/1.0.0/rotate-1.0.0.jar`)
            .set("Authorization", `Bearer ${firstPersonalToken}`)
            .send(Buffer.from("jar-bytes"))
            .expect(201);

        let hasAuditBeforeRotate: boolean = false;
        for (let attempt: number = 0; attempt < 20 && !hasAuditBeforeRotate; attempt += 1) {
            const logsBefore: request.Response = await adminAgent
                .get("/api/monitoring/logs")
                .query({apiKeyId: personalKeyId})
                .expect(200);
            hasAuditBeforeRotate = logsBefore.body.items.length > 0;
            if (!hasAuditBeforeRotate) {
                await new Promise<void>((resolve) => setTimeout(resolve, 25));
            }
        }
        expect(hasAuditBeforeRotate).toBe(true);

        const regeneratedPersonalPage: request.Response = await adminAgent
            .post(personalRegeneratePath)
            .type("form")
            .send({_csrf: adminCsrf})
            .expect(200);
        expect(regeneratedPersonalPage.text).toContain("Regenerated");
        expect(regeneratedPersonalPage.text).toContain("A new secret was made for \"admin-rotatable\"");
        const secondPersonalToken: string = readMintedKey(regeneratedPersonalPage.text);
        expect(secondPersonalToken).not.toBe(firstPersonalToken);

        // old token fails immediately; new token keeps the same key ID, permissions, and historical audit events
        await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${firstPersonalToken}`)
            .expect(401);

        const afterWhoami: request.Response = await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${secondPersonalToken}`)
            .expect(200);
        expect(afterWhoami.body.key.id).toBe(personalKeyId);
        expect(afterWhoami.body.key.name).toBe("admin-rotatable");
        expect(afterWhoami.body.permissions.canPublish).toBe(true);

        const logsAfter: request.Response = await adminAgent
            .get("/api/monitoring/logs")
            .query({apiKeyId: personalKeyId})
            .expect(200);
        expect(logsAfter.body.items.length).toBeGreaterThan(0);
        expect(logsAfter.body.items[0].actorApiKeyId).toBe(personalKeyId);

        const personalDetailAfter: request.Response = await adminAgent.get(personalDetailPath).expect(200);
        const hasPreservedActivity: boolean = personalDetailAfter.text.includes("MAVEN_")
            || personalDetailAfter.text.includes("TRANSACTION_");
        expect(hasPreservedActivity).toBe(true);

        // create a service-account key and regenerate it from /account/keys/:id with a new lifetime override
        await adminAgent
            .post("/admin/users/service-accounts")
            .type("form")
            .send({
                _csrf: adminCsrf,
                username: "rotate-ci-bot",
                displayName: "Rotate CI Bot",
                roleNames: ["publish:maven:releases"],
            })
            .expect(200);
        const saRecord: UserRecord | null = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => entityManager.findOne(
                UserRecord,
                {
                    issuer: UserRecord.SERVICE_ISSUER,
                    username: "rotate-ci-bot",
                },
            ),
        );
        expect(saRecord).not.toBeNull();

        const createdSaKey: request.Response = await adminAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: adminCsrf,
                name: "ci-bot-key",
                expiresInDays: "30",
                userId: saRecord!.id,
                ceiling: "full",
            })
            .expect(200);
        const firstSaToken: string = readMintedKey(createdSaKey.text);
        const saDetailPath: string = readDetailPathForName(createdSaKey.text, "ci-bot-key");

        // non-administrators cannot regenerate a service-account key
        await memberAgent
            .post(`${saDetailPath}/regenerate`)
            .type("form")
            .send({
                _csrf: memberCsrf,
                returnTo: "detail",
            })
            .expect(403);

        const regeneratedSaDetail: request.Response = await adminAgent
            .post(`${saDetailPath}/regenerate`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                returnTo: "detail",
                expiresInDays: "365",
            })
            .expect(200);
        expect(regeneratedSaDetail.text).toContain("Regenerated");
        expect(regeneratedSaDetail.text).toContain("value=\"365\"");
        const secondSaToken: string = readMintedKey(regeneratedSaDetail.text);
        expect(secondSaToken).not.toBe(firstSaToken);

        await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${firstSaToken}`)
            .expect(401);
        await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${secondSaToken}`)
            .expect(200);

        // administrators cannot regenerate another human user's personal key (and the UI omits the regenerate form)
        const createdMemberKey: request.Response = await memberAgent
            .post("/account/keys")
            .type("form")
            .send({
                _csrf: memberCsrf,
                name: "member-private-key",
                expiresInDays: "90",
            })
            .expect(200);
        const memberToken: string = readMintedKey(createdMemberKey.text);
        const memberDetailPath: string = readDetailPathForName(createdMemberKey.text, "member-private-key");

        const adminInspectingMemberKey: request.Response = await adminAgent.get(memberDetailPath).expect(200);
        expect(adminInspectingMemberKey.text).not.toContain(`${memberDetailPath}/regenerate`);

        await adminAgent
            .post(`${memberDetailPath}/regenerate`)
            .type("form")
            .send({
                _csrf: adminCsrf,
                returnTo: "detail",
            })
            .expect(403);

        await request(app)
            .get("/api/whoami")
            .set("Authorization", `Bearer ${memberToken}`)
            .expect(200);
    }, TEST_TIMEOUT_MS);
});
