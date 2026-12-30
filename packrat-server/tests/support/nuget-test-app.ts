// this builds a NuGet HTTP test app over the catalog and blobs of a temporary folder, with real authentication pieces.
// Upload client keys authenticate against the shared test database, so NuGet route tests create keys with the fixture
// helper; publish puts a package version into the repository directly, through a transaction of its own.

import * as path from "node:path";
import express from "express";
import {ApiKeyService} from "@/core/auth/api-key-service";
import {AuditService} from "@/core/audit/audit-service";
import {AuthController} from "@/http/auth/auth-controller";
import {AuthenticationService} from "@/core/auth/authentication-service";
import {NugetCatalog} from "@/modules/nuget/nuget-catalog";
import {DownloadStats} from "@/core/stats/download-stats";
import {AuthorizationPolicy} from "@/core/auth/authorization-policy";
import {NugetRepository} from "@/modules/nuget/persistence/nuget-repository";
import {CatalogReader} from "@/core/catalog/catalog-reader";
import type {NugetPackage} from "@/modules/nuget/nuget-package";
import type {Transaction} from "@/core/transactions/transaction";
import type {Actor} from "@/core/auth/actor";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import {NugetController} from "@/http/modules/nuget/nuget-controller";
import {TransactionController} from "@/http/transactions/transaction-controller";
import {Permissions} from "@/core/auth/permissions";
import {OidcProviders} from "@quantgebra/barnowl-auth/oidc/OidcProviders.js";
import {OidcAuthentication} from "@quantgebra/barnowl-auth/oidc/OidcAuthentication.js";
import {OidcLoginFlow} from "@quantgebra/barnowl-http/OidcLoginFlow.js";
import type {SessionCookie} from "@quantgebra/barnowl-http/SessionCookie.js";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as loginCookie from "@/http/auth/login-cookie";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import {AuthService} from "@quantgebra/barnowl-auth/AuthService.js";
import {LocalAuthentication} from "@quantgebra/barnowl-auth/local/LocalAuthentication.js";
import type {Database} from "@/database";
import {PageRenderer} from "@/http/pages/page-renderer";
import {NugetModule} from "@/modules/nuget/nuget-module";
import * as fs from "node:fs";
import * as os from "node:os";
import {TransactionService} from "@/core/transactions/transaction-service";
import {TransactionStore} from "@/core/transactions/transaction-store";
import {BlobStore} from "@/core/storage/blobs/blob-store";
import {NugetTransactionPublisher} from "@/modules/nuget/nuget-transaction-publisher";
import type {EntityManager} from "@mikro-orm/sql";
import {RepositoryEntity} from "@/core/namespace/repository-entity";

// =====================================================================================================================
// an Express app serving NuGet over a temporary repository.
export type NugetTestApp = {
    // the Express application holding this server's middleware and routes.
    app: express.Express;
    // the published NuGet packages the app serves.
    nugetRepository: NugetRepository;
    // the entity manager the tests, as entry points, read with.
    entityManager: EntityManager;
    // the lifecycle pushes and publish go through, driven as requests drive it.
    transactionClient: TransactionClient;
};

// =====================================================================================================================
// build the NuGet controller stack over blobs in the given folder, authenticating upload keys against the database,
// and make the NuGet repository's row, as the server does when it opens.
export async function createNugetTestApp(root: string, database: Database): Promise<NugetTestApp> {
    await database.entityManager().transactional(
        (entityManager: EntityManager) => RepositoryEntity.createMissing(entityManager, [NugetModule.mount]),
    );
    const blobStore: BlobStore = new BlobStore(path.join(root, "blobs"));
    const nugetRepository: NugetRepository = new NugetRepository(new CatalogReader(blobStore), NugetModule.mount);
    const transactionService: TransactionService = new TransactionService(
        new TransactionStore(blobStore),
        [new NugetTransactionPublisher(nugetRepository)],
    );
    const authorizationPolicy: AuthorizationPolicy = new AuthorizationPolicy();
    const authService: AuthService = new AuthService(480);
    const authenticationService: AuthenticationService = new AuthenticationService(
        authService,
        new ApiKeyService(),
        new Permissions(),
    );
    const oidcProviders: OidcProviders = new OidcProviders();
    const sessionCookie: SessionCookie = loginCookie.createSessionCookie(true);
    const authController: AuthController = new AuthController(
        authenticationService,
        authService,
        new LocalAuthentication(authService),
        sessionCookie,
        new OidcLoginFlow(
            oidcProviders,
            new OidcAuthentication(authService),
            sessionCookie,
            "/auth/oidc",
        ),
        oidcProviders,
        authorizationPolicy,
        {
            isTestLoginEnabled: false,
        },
        new PageRenderer(path.resolve(__dirname, "..", "..", "ui", "views"), () => []),
    );
    const auditService: AuditService = new AuditService(database.entityManager());
    const nugetController: NugetController = new NugetController(
        database.entityManager(),
        auditService,
        nugetRepository,
        new NugetCatalog(nugetRepository),
        authController,
        new DownloadStats(database.entityManager()),
        transactionService,
    );
    const transactionController: TransactionController = new TransactionController(
        database.entityManager(),
        transactionService,
        authController,
        auditService,
    );
    const app: express.Express = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use(requestEntityManagers.createRequestHandler(database.entityManager()));
    app.use(transactionController.createRouter());
    app.use(nugetController.transactionRouter());
    app.use(NugetModule.mount.path, nugetController.createRouter());
    return {
        app,
        nugetRepository,
        entityManager: database.entityManager(),
        transactionClient: new TransactionClient(database.entityManager(), transactionService),
    };
}

// =====================================================================================================================
// publish a package version as a push would, through a transaction of its own.
export async function publish(transactionClient: TransactionClient, nugetPackage: NugetPackage): Promise<void> {
    const actor: Actor = uploadKeyFixture.uploadKeyActor();
    const transaction: Transaction = await transactionClient.begin(actor);
    await transactionClient.stage(
        transaction.id,
        actor,
        NugetModule.mount,
        [
            {
                path: nugetPackage.archivePath,
                buffer: nugetPackage.toBuffer(),
            },
        ],
    );
    await transactionClient.commit(transaction.id, actor);
}
