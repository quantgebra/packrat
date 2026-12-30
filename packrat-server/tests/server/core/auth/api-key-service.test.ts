// tests multi-key API keys for users and service accounts: multiple named keys coexist without revoking one another,
// individual keys can be revoked, service-account keys require administrator rights, and disabling an account blocks
// authentication across all keys issued to it.

import {afterAll, beforeEach, describe, expect, it} from "vitest";
import type {EntityManager} from "@mikro-orm/sql";
import {AuthError} from "@quantgebra/barnowl-auth/AuthError.js";
import type {NewApiKey} from "@quantgebra/barnowl-auth/apikey/ApiKeyAuthentication.js";
import {ApiKeyRecord} from "@quantgebra/barnowl-auth/apikey/ApiKeyRecord.js";
import {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";
import {ApiKeyService} from "@/core/auth/api-key-service";
import * as testUsers from "@/tests/support/test-users";
import * as testUtils from "@/tests/support/test-utils";

beforeEach(async () => {
    await testUtils.testDatabase.reset();
});
afterAll(async () => {
    await testUtils.testDatabase.close();
});

describe("ApiKeyService", () => {
    it("allows multiple named keys per user with independent revocation and optional read-only ceiling", async () => {
        const user: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "https://issuer.test/",
                subject: "api-key-test",
                username: "alice",
                name: "Alice",
                email: null,
            },
        );
        const apiKeyService: ApiKeyService = new ApiKeyService();

        const first: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.createKey(
                entityManager,
                user,
                user,
                false,
                {
                    name: "workstation-mcp",
                    expiresInDays: 90,
                    isReadOnly: true,
                },
            ),
        );
        const second: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.createKey(
                entityManager,
                user,
                user,
                false,
                {
                    name: "laptop-cli",
                    expiresInDays: null,
                    isReadOnly: false,
                },
            ),
        );

        expect(first.token).toMatch(/^pr_/);
        expect(second.token).toMatch(/^pr_/);
        expect(first.key.isReadOnly).toBe(true);
        expect(second.key.isReadOnly).toBe(false);

        // both keys remain active simultaneously
        const authFirst = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, first.token),
        );
        const authSecond = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, second.token),
        );
        expect(authFirst?.owner.id).toBe(user.id);
        expect(authFirst?.apiKey.isReadOnly).toBe(true);
        expect(authSecond?.owner.id).toBe(user.id);
        expect(authSecond?.apiKey.isReadOnly).toBe(false);

        const storedKeys: ApiKeyRecord[] = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => ApiKeyRecord.listByUser(entityManager, user.id),
        );
        expect(storedKeys).toHaveLength(2);
        expect(storedKeys[0]?.tokenHash).not.toBe(second.token);

        // revoking the first key leaves the second key working
        await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.revokeKey(entityManager, user, false, first.key.id),
        );
        expect(await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, first.token),
        )).toBeNull();
        expect((await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, second.token),
        ))?.owner.id).toBe(user.id);
    });

    it("lets only administrators issue and revoke keys for service accounts", async () => {
        const plainUser: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "local",
                subject: "plain-1",
                username: "plain",
            },
        );
        const adminUser: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "local",
                subject: "admin-1",
                username: "admin",
            },
        );
        const serviceAccount: UserRecord = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => UserRecord.createServiceAccount(
                entityManager,
                {
                    username: "github-ci",
                    displayName: "GitHub Actions CI",
                },
            ),
        );
        const apiKeyService: ApiKeyService = new ApiKeyService();

        await expect(
            testUtils.testDatabase.entityManager().transactional(
                (entityManager: EntityManager) => Promise.resolve(apiKeyService.createKey(
                    entityManager,
                    plainUser,
                    serviceAccount,
                    false,
                    {
                        name: "unauthorized-ci",
                        expiresInDays: 30,
                    },
                )),
            ),
        ).rejects.toBeInstanceOf(AuthError);

        const serviceKey: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.createKey(
                entityManager,
                adminUser,
                serviceAccount,
                true,
                {
                    name: "github-release-workflow",
                    expiresInDays: 30,
                },
            ),
        );

        const authenticated = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, serviceKey.token),
        );
        expect(authenticated?.owner.id).toBe(serviceAccount.id);
        expect(authenticated?.owner.issuer).toBe(UserRecord.SERVICE_ISSUER);

        // non-administrators cannot revoke a service account's key
        await expect(
            testUtils.testDatabase.entityManager().transactional(
                (entityManager: EntityManager) => apiKeyService.revokeKey(
                    entityManager,
                    plainUser,
                    false,
                    serviceKey.key.id,
                ),
            ),
        ).rejects.toBeInstanceOf(AuthError);

        // disabling the service account immediately blocks all keys issued to it
        await testUtils.testDatabase.entityManager().transactional(
            async (entityManager: EntityManager): Promise<void> => {
                const reloaded: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, serviceAccount.id);
                await reloaded.disable(entityManager, adminUser);
            },
        );
        expect(await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, serviceKey.token),
        )).toBeNull();
    });

    it("rotates personal and service-account keys in place without changing id or ceiling", async () => {
        const memberUser: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "local",
                subject: "member-rotate-1",
                username: "alice-rotate",
            },
        );
        const adminUser: UserRecord = await testUsers.saveTestUser(
            testUtils.testDatabase.entityManager(),
            {
                issuer: "local",
                subject: "admin-rotate-1",
                username: "admin-rotate",
            },
        );
        const serviceAccount: UserRecord = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => UserRecord.createServiceAccount(
                entityManager,
                {
                    username: "yarddog-deployer",
                    displayName: "YardDog Deployer",
                },
            ),
        );
        const apiKeyService: ApiKeyService = new ApiKeyService();

        const initialMemberKey: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.createKey(
                entityManager,
                memberUser,
                memberUser,
                false,
                {
                    name: "workstation-readonly",
                    expiresInDays: 90,
                    isReadOnly: true,
                },
            ),
        );
        const initialServiceKey: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.createKey(
                entityManager,
                adminUser,
                serviceAccount,
                true,
                {
                    name: "yarddog-ci",
                    expiresInDays: null,
                    isReadOnly: false,
                },
            ),
        );

        // administrators cannot rotate another human user's personal key, and non-admins cannot rotate service keys
        await expect(
            testUtils.testDatabase.entityManager().transactional(
                async (entityManager: EntityManager): Promise<NewApiKey> => {
                    const key: ApiKeyRecord | null = await ApiKeyRecord.findById(
                        entityManager,
                        initialMemberKey.key.id,
                    );
                    const owner: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, memberUser.id);
                    return apiKeyService.rotateKey(entityManager, adminUser, owner, key!, true);
                },
            ),
        ).rejects.toBeInstanceOf(AuthError);

        await expect(
            testUtils.testDatabase.entityManager().transactional(
                async (entityManager: EntityManager): Promise<NewApiKey> => {
                    const key: ApiKeyRecord | null = await ApiKeyRecord.findById(
                        entityManager,
                        initialServiceKey.key.id,
                    );
                    const owner: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, serviceAccount.id);
                    return apiKeyService.rotateKey(entityManager, memberUser, owner, key!, false);
                },
            ),
        ).rejects.toBeInstanceOf(AuthError);

        // user rotates their own key in place: old secret fails immediately, id and ceiling stay unchanged
        const rotatedMemberKey: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            async (entityManager: EntityManager): Promise<NewApiKey> => {
                const key: ApiKeyRecord | null = await ApiKeyRecord.findById(
                    entityManager,
                    initialMemberKey.key.id,
                );
                const owner: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, memberUser.id);
                return apiKeyService.rotateKey(entityManager, owner, owner, key!, false);
            },
        );
        expect(rotatedMemberKey.key.id).toBe(initialMemberKey.key.id);
        expect(rotatedMemberKey.key.isReadOnly).toBe(true);
        expect(rotatedMemberKey.token).not.toBe(initialMemberKey.token);
        expect(await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, initialMemberKey.token),
        )).toBeNull();
        expect((await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, rotatedMemberKey.token),
        ))?.apiKey.id).toBe(initialMemberKey.key.id);

        // administrator rotates the non-expiring service-account key and optionally adds a 365-day lifetime
        const rotatedServiceKey: NewApiKey = await testUtils.testDatabase.entityManager().transactional(
            async (entityManager: EntityManager): Promise<NewApiKey> => {
                const key: ApiKeyRecord | null = await ApiKeyRecord.findById(
                    entityManager,
                    initialServiceKey.key.id,
                );
                const owner: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, serviceAccount.id);
                return apiKeyService.rotateKey(
                    entityManager,
                    adminUser,
                    owner,
                    key!,
                    true,
                    {expiresInDays: 365},
                );
            },
        );
        expect(rotatedServiceKey.key.id).toBe(initialServiceKey.key.id);
        expect(rotatedServiceKey.key.expiresAt).not.toBeNull();
        expect(await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, initialServiceKey.token),
        )).toBeNull();
        expect((await testUtils.testDatabase.entityManager().transactional(
            (entityManager: EntityManager) => apiKeyService.authenticateApiKey(entityManager, rotatedServiceKey.token),
        ))?.owner.id).toBe(serviceAccount.id);
    });
});
