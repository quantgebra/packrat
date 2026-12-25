// this is the repository itself, without its HTTP face: the accounts, service accounts, logins, and API keys (shared
// with YardDog through @quantgebra/barnowl-auth and @quantgebra/barnowl-rbac), the server-made publish:* roles and custom permission
// rules, the audit log, the enabled package modules, and the shared transaction lifecycle they publish through. It
// knows nothing about how requests arrive; http/http-server.ts serves it over HTTP, and main.ts puts the two together.

import * as path from "node:path";
import * as registry from "@/server/module-registry";
import type {ModuleConfigEntry} from "@/server/module-registry";
import {ApiKeyService} from "@/core/auth/api-key-service";
import {AuthenticationService} from "@/core/auth/authentication-service";
import {AuthorizationPolicy} from "@/core/auth/authorization-policy";
import {GeneratedRoles} from "@/core/auth/generated-roles";
import {Permissions} from "@/core/auth/permissions";
import {RuleService} from "@/core/auth/rule-service";
import {RoleService} from "@quantgebra/barnowl-rbac/RoleService.js";
import {RoleRecord} from "@quantgebra/barnowl-rbac/RoleRecord.js";
import {UserRoleRecord} from "@quantgebra/barnowl-rbac/UserRoleRecord.js";
import {AuthService} from "@quantgebra/barnowl-auth/AuthService.js";
import {LocalAuthentication} from "@quantgebra/barnowl-auth/local/LocalAuthentication.js";
import type {FirstAdministratorOutcome} from "@quantgebra/barnowl-auth/local/LocalAuthentication.js";
import {OidcAuthentication} from "@quantgebra/barnowl-auth/oidc/OidcAuthentication.js";
import {OidcProviders} from "@quantgebra/barnowl-auth/oidc/OidcProviders.js";
import {AuditService} from "@/core/audit/audit-service";
import {AuditLog} from "@/core/audit/audit-log";
import {DownloadStats} from "@/core/stats/download-stats";
import {TransactionService} from "@/core/transactions/transaction-service";
import {TransactionStore} from "@/core/transactions/transaction-store";
import {ProvenanceService} from "@/server/provenance-service";
import {BlobStore} from "@/core/storage/blobs/blob-store";
import {CatalogReader} from "@/core/catalog/catalog-reader";
import {MavenModule} from "@/modules/maven/maven-module";
import {NpmModule} from "@/modules/npm/npm-module";
import {NugetModule} from "@/modules/nuget/nuget-module";
import {PypiModule} from "@/modules/pypi/pypi-module";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import {OciModule} from "@/modules/oci/oci-module";
import type {Database} from "@/database";
import type {EntityManager} from "@mikro-orm/sql";
import type {PackRatModule} from "@/core/packrat-module";
import type {ServerConfig} from "@/server/server-config";
import type {TransactionPublisher} from "@/core/transactions/transaction-publisher";
import type {Mount} from "@/core/namespace/mount";
import {RepositoryEntity} from "@/core/namespace/repository-entity";

// =====================================================================================================================
// the collaborators a caller may supply instead of letting the server build them; tests use this to fake sign-in.
export type PackRatServerDependencies = {
    // database connection; the creator keeps ownership and closes it.
    database: Database;
    // personal and service-account API-key service.
    apiKeyService?: ApiKeyService;
    // service that identifies the request's user or machine.
    authenticationService?: AuthenticationService;
    // a prepared Maven module that replaces the one built from configuration.
    mavenModule?: MavenModule;
};

// =====================================================================================================================
// the repository without its HTTP face: services, enabled modules, and the shared transaction lifecycle.
export class PackRatServer {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // how long a login lasts, in minutes.
    public static readonly SESSION_DURATION_MINUTES: number = 480;

    // -----------------------------------------------------------------------------------------------------------------
    // build the enabled modules through the registry, in registry order, let a supplied Maven module take the place of
    // the configured one, then wire sibling modules to each other.
    private static buildModules(
        serverConfig: ServerConfig,
        suppliedMaven: MavenModule | undefined,
        catalogReader: CatalogReader,
    ): PackRatModule[] {
        const result: PackRatModule[] = [];
        for (const name of Object.keys(registry.MODULE_FACTORY_BY_NAME)) {
            const entry: ModuleConfigEntry | undefined = serverConfig.moduleConfigs.find(
                (moduleConfig) => moduleConfig.name === name,
            );
            if (entry !== undefined) {
                result.push(registry.buildModule(entry, serverConfig.core.dataRoot, catalogReader));
            }
        }
        if (suppliedMaven !== undefined) {
            const mavenIndex: number = result.findIndex((module) => module.name === "maven");
            if (mavenIndex >= 0) {
                result[mavenIndex] = suppliedMaven;
            }
            else {
                result.unshift(suppliedMaven);
            }
        }
        for (const module of result) {
            module.connect?.(result);
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the settings the server was built from; read once, so later environment changes do not move its storage.
    public readonly serverConfig: ServerConfig;
    // database connection, borrowed from whoever created it.
    public readonly database: Database;
    // the entity manager that the entry points (requests, commands, startup and cleanup) open their transactions on;
    // the services below them work in the transaction they are handed and never hold it.
    public readonly entityManager: EntityManager;
    // the auth package's logins; the people in "administrators" are administrators.
    public readonly authService: AuthService;
    // accounts of this server: passwords, invitations, reset links and the first administrator.
    public readonly localAuthentication: LocalAuthentication;
    // OpenID Connect authentication and its cached provider clients.
    public readonly oidcAuthentication: OidcAuthentication;
    public readonly oidcProviders: OidcProviders;
    // RBAC permission policy and actor resolver.
    public readonly permissions: Permissions;
    // maintains server-made publish:* roles for served repositories.
    public readonly generatedRoles: GeneratedRoles;
    // roles, including administration and provider-group mappings.
    public readonly roleService: RoleService;
    // custom RBAC permission rules granting publish or admin access to custom roles.
    public readonly ruleService: RuleService;
    // personal and service-account API keys.
    public readonly apiKeyService: ApiKeyService;
    // identifies a request's user or machine from its session or key.
    public readonly authenticationService: AuthenticationService;
    // decides which administrative actions a browser actor may perform.
    public readonly authorizationPolicy: AuthorizationPolicy;
    // the audit log the monitoring pages read.
    public readonly auditLog: AuditLog;
    // records audit events without blocking the operation that caused them.
    public readonly auditService: AuditService;
    // counts package-file downloads without blocking the transfer.
    public readonly downloadStats: DownloadStats;
    // where published and staged bytes are kept.
    public readonly blobStore: BlobStore;
    // what is published, as the modules read it.
    public readonly catalogReader: CatalogReader;
    // the enabled modules, in registry order.
    public readonly modules: PackRatModule[];
    // the Maven module, or null when it is disabled.
    public readonly maven: MavenModule | null;
    // the npm module, or null when it is disabled.
    public readonly npm: NpmModule | null;
    // the NuGet module, or null when it is disabled.
    public readonly nuget: NugetModule | null;
    // the Python module, or null when it is disabled.
    public readonly pypi: PypiModule | null;
    // the generic-artifact module, or null when it is disabled.
    public readonly artifacts: ArtifactsModule | null;
    // the OCI distribution module, or null when it is disabled.
    public readonly oci: OciModule | null;
    // one upload lifecycle shared by every format, fed by the modules' publishers.
    public readonly transactionService: TransactionService;
    // write-once post-publish build provenance attachment across catalog modules and OCI.
    public readonly provenanceService: ProvenanceService;
    // timer that expires abandoned transactions, null when cleanup is off or after close.
    private cleanupTimer: NodeJS.Timeout | null;
    // the cleanup currently running, which close waits for.
    private cleanupOperation: Promise<void> | null;

    // -----------------------------------------------------------------------------------------------------------------
    // build the services and modules, connect the modules' publishers to the transaction service, and start expiring
    // abandoned transactions.
    constructor(serverConfig: ServerConfig, dependencies: PackRatServerDependencies) {
        this.serverConfig = serverConfig;
        this.database = dependencies.database;
        this.entityManager = this.database.entityManager();
        this.authService = new AuthService(PackRatServer.SESSION_DURATION_MINUTES);
        this.localAuthentication = new LocalAuthentication(this.authService);
        this.oidcAuthentication = new OidcAuthentication(this.authService);
        this.oidcProviders = new OidcProviders();
        this.permissions = new Permissions();
        this.generatedRoles = new GeneratedRoles();
        this.roleService = new RoleService(this.permissions);
        this.ruleService = new RuleService(() => this.mounts());
        this.apiKeyService = dependencies.apiKeyService ?? new ApiKeyService();
        this.authenticationService = dependencies.authenticationService ?? new AuthenticationService(
            this.authService,
            this.apiKeyService,
            this.permissions,
            serverConfig.core.isTestLoginEnabled,
        );
        this.authorizationPolicy = new AuthorizationPolicy();
        this.auditLog = new AuditLog();
        this.auditService = new AuditService(this.entityManager);
        this.downloadStats = new DownloadStats(this.entityManager);

        this.blobStore = new BlobStore(path.join(serverConfig.core.dataRoot, "blobs"));
        this.catalogReader = new CatalogReader(this.blobStore);
        this.modules = PackRatServer.buildModules(serverConfig, dependencies.mavenModule, this.catalogReader);
        this.maven = this.modules.find((module): module is MavenModule => module instanceof MavenModule) ?? null;
        this.npm = this.modules.find((module): module is NpmModule => module instanceof NpmModule) ?? null;
        this.nuget = this.modules.find((module): module is NugetModule => module instanceof NugetModule) ?? null;
        this.pypi = this.modules.find((module): module is PypiModule => module instanceof PypiModule) ?? null;
        this.artifacts = this.modules.find(
            (module): module is ArtifactsModule => module instanceof ArtifactsModule,
        ) ?? null;
        this.oci = this.modules.find((module): module is OciModule => module instanceof OciModule) ?? null;

        // every module's publishers join the shared transaction lifecycle
        const publishers: TransactionPublisher[] = this.modules.flatMap((module) => module.publishers);
        this.transactionService = new TransactionService(
            new TransactionStore(this.blobStore),
            publishers,
        );
        this.provenanceService = new ProvenanceService(
            this.catalogReader,
            this.maven,
            this.npm,
            this.nuget,
            this.pypi,
            this.artifacts,
            this.oci,
        );

        this.cleanupTimer = null;
        this.cleanupOperation = null;
        this.startCleanup();
        if (serverConfig.core.cleanupIntervalMs > 0) {
            this.cleanupTimer = setInterval(() => this.startCleanup(), serverConfig.core.cleanupIntervalMs);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // make the role of administrators and server-made publish:* roles when missing, and let every module read what it
    // keeps in the database before it serves, in one transaction.
    public async open(): Promise<void> {
        await this.entityManager.transactional((entityManager: EntityManager) => this.openIn(entityManager));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // makes sure that a server with no accounts has a first administrator: the account "admin", with a link for its
    // owner to choose the password, made again on each start until it is used; nothing once there are accounts.
    public async ensureFirstAdministrator(): Promise<FirstAdministratorOutcome> {
        const result: FirstAdministratorOutcome = await this.entityManager.transactional(
            (entityManager: EntityManager) => this.ensureFirstAdministratorIn(entityManager),
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the names of the enabled modules, for the access gate and the features report.
    public enabledModuleNames(): ReadonlySet<string> {
        const result: ReadonlySet<string> = new Set(this.modules.map((module) => module.name));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // every repository the enabled modules serve now, in module order.
    public mounts(): Mount[] {
        const result: Mount[] = this.modules.flatMap((module) => module.mounts());
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stop the cleanup timer, then wait for running cleanup, pending transactions and audit writes; the database
    // belongs to whoever created it.
    public async close(): Promise<void> {
        if (this.cleanupTimer !== null) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }
        await this.cleanupOperation;
        await this.auditService.drain();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the work of open, in its transaction.
    private async openIn(entityManager: EntityManager): Promise<void> {
        await RoleService.startUp(entityManager);
        for (const module of this.modules) {
            await module.open?.(entityManager);
        }
        const activeMounts: Mount[] = this.mounts();
        await RepositoryEntity.createMissing(entityManager, activeMounts);
        await this.generatedRoles.sync(entityManager, activeMounts);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // make the first administrator's account and put it in the administrators role in the same transaction.
    private async ensureFirstAdministratorIn(entityManager: EntityManager): Promise<FirstAdministratorOutcome> {
        await RoleService.startUp(entityManager);
        const result: FirstAdministratorOutcome = await this.localAuthentication.ensureFirstAdministrator(
            entityManager,
        );
        if (result.kind === "link") {
            const roles: RoleRecord[] = await RoleRecord.listByNamesOrRefuse(
                entityManager,
                [RoleRecord.ADMINISTRATORS],
            );
            await UserRoleRecord.setUserRoles(entityManager, result.user, roles);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // start a cleanup unless one is already running, and track it so close can wait.
    private startCleanup(): void {
        if (this.cleanupOperation === null) {
            this.cleanupOperation = this.cleanup()
                .catch((error: unknown) => {
                    console.warn("Transaction cleanup failed", error);
                })
                .finally(() => {
                    this.cleanupOperation = null;
                });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // expire the abandoned transactions in one database transaction, then remove the blobs nothing refers to.
    private async cleanup(): Promise<void> {
        await this.entityManager.transactional(
            (entityManager: EntityManager) => this.transactionService.expireAbandoned(entityManager),
        );
        await this.transactionService.transactionStore.sweepBlobs(
            (sha256s: string[]) => this.entityManager.transactional(
                (entityManager: EntityManager) => this.transactionService.transactionStore.unreferenced(
                    entityManager,
                    sha256s,
                ),
            ),
        );
    }
}
