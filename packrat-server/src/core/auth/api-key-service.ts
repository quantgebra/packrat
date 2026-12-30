// manages multi-key API credentials for human users and non-interactive service accounts over @quantgebra/barnowl-auth's
// shared ApiKeyAuthentication: each owner can hold multiple named keys with optional expiration and an optional
// read-only ceiling, and authentication returns both the key record (for audit logs and transaction ownership) and its
// active owner account.

import type {EntityManager} from "@mikro-orm/sql";
import {AuthError} from "@quantgebra/barnowl-auth/AuthError.js";
import {ApiKeyAuthentication} from "@quantgebra/barnowl-auth/apikey/ApiKeyAuthentication.js";
import type {
    ApiKeyRequest,
    ApiKeyRotateOptions,
    AuthenticatedApiKey,
    NewApiKey,
} from "@quantgebra/barnowl-auth/apikey/ApiKeyAuthentication.js";
import {ApiKeyRecord} from "@quantgebra/barnowl-auth/apikey/ApiKeyRecord.js";
import type {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";

// =====================================================================================================================
// a key that authenticated a request together with the enabled user or service account it acts as.
export type ApiKeyAndOwner = {
    apiKey: ApiKeyRecord;
    owner: UserRecord;
};

// =====================================================================================================================
// creates, authenticates, lists, and revokes personal and service-account API keys in the caller's transaction.
export class ApiKeyService {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // the product-specific prefix every PackRat API key secret starts with.
    public static readonly API_KEY_PREFIX: string = "pr_";

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // shared API key creation, hashing, expiration, and throttled lastUsedAt tracking.
    private readonly apiKeyAuthentication: ApiKeyAuthentication;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        apiKeyAuthentication: ApiKeyAuthentication = new ApiKeyAuthentication(ApiKeyService.API_KEY_PREFIX),
    ) {
        this.apiKeyAuthentication = apiKeyAuthentication;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // mint a named API key for actingUser themselves or (when isAdministrator is true) for a service account.
    public createKey(
        entityManager: EntityManager,
        actingUser: UserRecord,
        owner: UserRecord,
        isAdministrator: boolean,
        request: ApiKeyRequest,
    ): NewApiKey {
        const isForSomeoneElse: boolean = owner.id !== actingUser.id;
        if (isForSomeoneElse && !isAdministrator) {
            throw new AuthError("forbidden", "Only administrators may issue keys for service accounts.");
        }
        const result: NewApiKey = this.apiKeyAuthentication.create(
            entityManager,
            actingUser,
            owner,
            request,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // replace an existing key's secret in place for actingUser themselves or (when isAdministrator is true) for a
    // service account, keeping its id, name, owner, read-only ceiling, and audit history intact.
    public rotateKey(
        entityManager: EntityManager,
        actingUser: UserRecord,
        owner: UserRecord,
        key: ApiKeyRecord,
        isAdministrator: boolean,
        options: ApiKeyRotateOptions = {},
    ): NewApiKey {
        const isForSomeoneElse: boolean = owner.id !== actingUser.id;
        if (isForSomeoneElse && !isAdministrator) {
            throw new AuthError("forbidden", "Only administrators may rotate keys for service accounts.");
        }
        const result: NewApiKey = this.apiKeyAuthentication.rotate(
            entityManager,
            actingUser,
            owner,
            key,
            options,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // authenticate a Bearer, Basic password, or X-NuGet-ApiKey token and return both the key record and its owner.
    public async authenticateApiKey(entityManager: EntityManager, token: string): Promise<ApiKeyAndOwner | null> {
        let result: ApiKeyAndOwner | null = null;
        const authenticated: AuthenticatedApiKey | null = await this.apiKeyAuthentication.authenticateKey(
            entityManager,
            token,
        );
        if (authenticated !== null) {
            result = {
                apiKey: authenticated.key,
                owner: authenticated.user,
            };
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // revoke an API key by id; any user may revoke their own keys, and administrators may revoke any key.
    public async revokeKey(
        entityManager: EntityManager,
        actingUser: UserRecord,
        isAdministrator: boolean,
        keyId: string,
    ): Promise<void> {
        const key: ApiKeyRecord | null = await ApiKeyRecord.findById(entityManager, keyId);
        if (key === null) {
            throw new AuthError("not_found", "There is no such API key.");
        }
        const isSomeoneElses: boolean = key.userId !== actingUser.id;
        if (isSomeoneElses && !isAdministrator) {
            throw new AuthError("forbidden", "Only administrators may revoke keys belonging to other accounts.");
        }
        key.delete(entityManager);
    }
}
