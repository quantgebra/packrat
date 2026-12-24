// administrator OIDC settings and the RBAC role snapshot used by a provider login.

import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import type {EntityManager} from "@mikro-orm/sql";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as testUsers from "@/tests/support/test-users";
import type {ActorAndLoginSession} from "@/core/auth/authentication-service";
import type {LoginSessionRecord} from "@quantgebra/barnowl-auth/LoginSessionRecord.js";
import {OidcProviderRecord} from "@quantgebra/barnowl-auth/oidc/OidcProviderRecord.js";
import {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";

// ---------------------------------------------------------------------------------------------------------------------
function csrfTokenIn(page: string): string {
    const result: string = /name="_csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
    return result;
}

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("OIDC provider settings", () => {
    it("lets only administrators use the settings and protects changes with CSRF", async () => {
        const {app}: TestServer = await TestServer.create(testUtils.testDatabase);
        const user: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(app, {loginName: "plain-user"});
        await user.get("/auth/settings").expect(403);
        const admin: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            app,
            {
                loginName: "admin-user",
                isAdmin: true,
            },
        );
        await admin.post("/auth/settings/providers").type("form").send({name: "authentik"}).expect(403);
        await request(app).get("/auth/oidc/missing/login").expect(404);

        const settings: request.Response = await admin.get("/auth/settings").expect(200);
        expect(settings.text).toContain("Authentication");
        const providerForm: request.Response = await admin.get("/auth/settings/providers/new").expect(200);
        const csrfToken: string = csrfTokenIn(providerForm.text);
        const plainRecord: UserRecord | null = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => UserRecord.findByIssuerAndUsername(entityManager, "test", "plain-user"),
        );
        expect(plainRecord).not.toBeNull();
        await admin.post(`/auth/settings/users/${plainRecord?.id ?? ""}/roles`).type("form").send({
            _csrf: csrfToken,
            roleNames: "administrators",
        }).expect(303);
        await user.get("/auth/settings").expect(200);
        await user.get("/admin/auth").expect(200);
    });

    it("saves a provider without revealing its secret and maps a provider group to administrators", async () => {
        const {app, packRatServer}: TestServer = await TestServer.create(testUtils.testDatabase);
        const admin: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(
            app,
            {
                loginName: "admin-user",
                isAdmin: true,
            },
        );
        const page: request.Response = await admin.get("/admin/auth/providers/new").expect(200);
        const csrfToken: string = csrfTokenIn(page.text);
        expect(csrfToken).not.toBe("");
        await admin.post("/auth/settings/providers").type("form").send({
            _csrf: csrfToken,
            name: "authentik",
            label: "Authentik",
            issuer: "https://identity.example.test/application/o/packrat/",
            clientId: "packrat-client",
            secret: "a-secret-that-must-not-appear",
            scopes: "openid profile email",
            groupsClaim: "groups",
            usernameClaim: "preferred_username",
            nameClaim: "name",
            emailClaim: "email",
            logout: "none",
            authorizeParameters: "audience=packrat",
        }).expect(303);

        const settings: request.Response = await admin.get("/auth/settings").expect(200);
        expect(settings.text).toContain("Authentik");
        expect(settings.text).toContain("packrat-client");
        expect(settings.text).not.toContain("a-secret-that-must-not-appear");
        const login: request.Response = await request(app).get("/auth/login").expect(200);
        expect(login.text).toContain("Continue with Authentik");
        expect(login.text).toContain("/auth/oidc/authentik/login");

        await admin.post("/auth/settings/mappings").type("form").send({
            _csrf: csrfToken,
            providerName: "authentik",
            providerGroup: "packrat-admins",
            roleName: "administrators",
        }).expect(303);
        const mapped: request.Response = await admin.get("/auth/settings").expect(200);
        expect(mapped.text).toContain("packrat-admins");
        expect(mapped.text).toContain("administrators");

        const editPage: request.Response = await admin
            .get("/admin/auth/providers/authentik/edit")
            .expect(200);
        expect(editPage.text).toContain("Edit OIDC provider");
        expect(editPage.text).toContain("client secret stored");
        expect(editPage.text).not.toContain("a-secret-that-must-not-appear");
        expect(editPage.text).toContain("/auth/oidc/authentik/callback");
        expect(editPage.text).toContain("/auth/oidc/authentik/login");
        expect(editPage.text).toContain("packrat-admins");
        expect(editPage.text).toContain("administrators");
        expect(editPage.text).toContain('<details class="form-disclosure" open>');

        const user: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "https://identity.example.test/application/o/packrat/",
                subject: "oidc-admin",
                username: "oidc-admin",
            },
        );
        const loginSession: LoginSessionRecord = await testUtils.testDatabase.entityManager().transactional(
            async (entityManager: EntityManager): Promise<LoginSessionRecord> => {
                const provider: OidcProviderRecord | null = await OidcProviderRecord.findByName(entityManager, "authentik");
                if (provider === null) {
                    throw new Error("provider was not saved");
                }
                return packRatServer.authService.createLoginSession(entityManager, user, provider.id, ["packrat-admins"]);
            },
        );
        const recognized: ActorAndLoginSession = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => packRatServer.authenticationService.resolveLogin(entityManager, loginSession.token),
        );
        expect(recognized.actor?.roleNames).toEqual(["administrators"]);
        expect(recognized.actor?.isAdmin).toBe(true);
    });
});
