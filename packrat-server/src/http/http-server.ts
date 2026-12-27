// this is the HTTP face of a PackRat server: the Express application, sign-in, the access gate, the core
// pages, and each enabled module's routes. It turns requests into calls on the PackRatServer it is given and holds no
// repository state of its own.

import * as crypto from "node:crypto";
import * as path from "node:path";
import express from "express";
import type {IncomingMessage, Server as NodeHttpServer} from "node:http";
import * as httpModules from "@/http/http-module-registry";
import {AccountController} from "@/http/auth/account-controller";
import {ApiKeysController} from "@/http/auth/api-keys-controller";
import {AuthController} from "@/http/auth/auth-controller";
import {OidcProvidersController} from "@/http/auth/oidc/oidc-providers-controller";
import {RolesController} from "@/http/auth/roles-controller";
import {UsersController} from "@/http/auth/users-controller";
import {MonitoringController} from "@/http/audit/monitoring-controller";
import {ProvenanceController} from "@/http/provenance/provenance-controller";
import {TransactionController} from "@/http/transactions/transaction-controller";
import type {HttpModule, ModuleRoutes, ModuleServices} from "@/http/http-module";
import type {PackRatServer} from "@/server/packrat-server";
import type {CoreConfig} from "@/server/server-config";
import type {ServerVersion} from "@/server/server-version";
import type {ModuleNavigation} from "@/http/pages/html-page";
import {LlmToolsController} from "@/http/pages/llm-tools-controller";
import {OverviewController} from "@/http/pages/overview-controller";
import {PageRenderer} from "@/http/pages/page-renderer";
import {McpEndpoint} from "@/http/mcp/mcp-endpoint";
import {McpTools} from "@/http/mcp/mcp-tools";
import {SkillsArchive} from "@/http/skills/skills-archive";
import {SkillsController} from "@/http/skills/skills-controller";
import {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import {OidcLoginFlow} from "@quantgebra/barnowl-http/OidcLoginFlow.js";
import type {SessionCookie} from "@quantgebra/barnowl-http/SessionCookie.js";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as loginCookie from "@/http/auth/login-cookie";

// =====================================================================================================================
// the HTTP face of a PackRat server.
export class HttpServer {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the repository the requests are answered with.
    private readonly packRatServer: PackRatServer;
    // the Express application holding the middleware and routes.
    readonly application: express.Express;
    // the enabled modules' HTTP adapters, in registry order.
    private readonly modules: HttpModule[];
    // renders the browser pages inside the shared shell, with the live sidebar of the enabled modules.
    private readonly pageRenderer: PageRenderer;
    // sign-in routes and the access checks other routes call.
    private readonly authController: AuthController;
    // the names of the enabled modules, consulted by the access gate and the features report.
    private readonly enabledModules: ReadonlySet<string>;
    // pre-built archive of the agent skills shipped with this server.
    private readonly skillsArchive: SkillsArchive;
    // catalog of read-only MCP tools advertised by /mcp and rendered on /llm-tools.
    private readonly mcpTools: McpTools;
    // the listening node server, null before listen and after close.
    private listener: NodeHttpServer | null;

    // -----------------------------------------------------------------------------------------------------------------
    // build the adapters and the Express application, mounting each module's routers at the phase it names.
    constructor(packRatServer: PackRatServer) {
        this.packRatServer = packRatServer;
        this.application = express();
        this.modules = packRatServer.modules.map((module) => httpModules.buildHttpModule(module));
        this.pageRenderer = new PageRenderer(
            packRatServer.serverConfig.core.viewsRoot,
            () => this.navigation(),
            packRatServer.serverConfig.core.serverVersion,
        );
        const sessionCookie: SessionCookie = loginCookie.createSessionCookie(
            packRatServer.serverConfig.core.isInsecureHttpAllowed,
        );
        this.authController = new AuthController(
            packRatServer.authenticationService,
            packRatServer.authService,
            packRatServer.localAuthentication,
            sessionCookie,
            new OidcLoginFlow(
                packRatServer.oidcProviders,
                packRatServer.oidcAuthentication,
                sessionCookie,
                "/auth/oidc",
            ),
            packRatServer.oidcProviders,
            packRatServer.authorizationPolicy,
            {
                isTestLoginEnabled: packRatServer.serverConfig.core.isTestLoginEnabled,
            },
            this.pageRenderer,
        );
        this.enabledModules = packRatServer.enabledModuleNames();
        this.skillsArchive = SkillsArchive.fromDirectory(packRatServer.serverConfig.core.skillsRoot);
        this.mcpTools = new McpTools(packRatServer, this.modules);
        this.listener = null;

        this.mountRoutes();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the sidebar groups of the enabled modules, collected again on every render so that a repository created at
    // runtime joins the sidebar at once.
    private navigation(): ModuleNavigation[] {
        const result: ModuleNavigation[] = [];
        for (const module of this.modules) {
            const entry: ModuleNavigation | undefined = module.browserNavigation?.();
            if (entry !== undefined) {
                result.push(entry);
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the core services handed to each module adapter when it builds its routers.
    private moduleRuntime(): ModuleServices {
        const config: CoreConfig = this.packRatServer.serverConfig.core;
        const result: ModuleServices = {
            entityManager: this.packRatServer.entityManager,
            transactionService: this.packRatServer.transactionService,
            authController: this.authController,
            authorizationPolicy: this.packRatServer.authorizationPolicy,
            auditService: this.packRatServer.auditService,
            downloadStats: this.packRatServer.downloadStats,
            docsRoot: config.docsRoot,
            pageRenderer: this.pageRenderer,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the static file middleware for browser assets; revalidates via ETag in production so new deploys never serve stale CSS/JS.
    private staticFiles(): express.RequestHandler {
        const isStaticCacheEnabled: boolean = this.packRatServer.serverConfig.core.isStaticCacheEnabled;
        const result: express.RequestHandler = express.static(
            this.packRatServer.serverConfig.core.publicPath,
            {
                etag: isStaticCacheEnabled,
                lastModified: isStaticCacheEnabled,
                maxAge: 0,
                setHeaders: (response) => {
                    if (isStaticCacheEnabled) {
                        response.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
                    }
                    else {
                        response.setHeader("Cache-Control", "no-store");
                    }
                },
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // mount the middleware and routes in order: sign-in, the transaction endpoints, the modules'
    // pre-gate routers, the access gate, the modules' pre-static routers, the static files, the core pages, and finally
    // the modules' main routers.
    private mountRoutes(): void {
        const app: express.Express = this.application;
        const runtime: ModuleServices = this.moduleRuntime();
        const moduleRoutes: ModuleRoutes[] = this.modules.map((module) => module.createModuleRoutes(runtime));

        app.set("trust proxy", this.packRatServer.serverConfig.core.trustProxy);
        // a repository path parses its own bodies, with the limits of its protocol, such as npm's large publish documents.
        app.use(express.json({
            limit: "2mb",
            type: (request: IncomingMessage): boolean => this.isJsonOutsideRepositories(request),
        }));
        // forms are read before the browser gate checks their origin and CSRF token.
        app.use(express.urlencoded({
            extended: false,
            limit: "64kb",
            type: (request: IncomingMessage): boolean => this.isFormOutsideRepositories(request),
        }));
        // every request has its own entity manager, shared by the gate and all transactions of its handlers.
        app.use(requestEntityManagers.createRequestHandler(this.packRatServer.entityManager));
        app.use(this.initializeRequest.bind(this));
        app.use(this.authController.createRouter());

        app.get("/health", this.health.bind(this));
        app.get("/api/features", this.features.bind(this));

        const transactionController: TransactionController = new TransactionController(
            this.packRatServer.entityManager,
            this.packRatServer.transactionService,
            this.authController,
            this.packRatServer.auditService,
        );
        app.use(transactionController.createRouter());
        const provenanceController: ProvenanceController = new ProvenanceController(
            this.packRatServer.provenanceService,
            this.authController,
            this.packRatServer.auditService,
        );
        app.use(provenanceController.createRouter());
        for (const routes of moduleRoutes) {
            if (routes.preGate !== undefined) {
                app.use(routes.preGate);
            }
        }
        app.use(this.authorizeRequest.bind(this));
        for (const routes of moduleRoutes) {
            if (routes.preStatic !== undefined) {
                app.use(routes.preStatic);
            }
        }

        app.use(new OverviewController(this.modules, this.pageRenderer, this.packRatServer.downloadStats).createRouter());
        app.use(new LlmToolsController(this.skillsArchive, this.mcpTools, this.pageRenderer).createRouter());
        app.use(new SkillsController(this.skillsArchive).createRouter());
        const mcpRouter: express.Router = new McpEndpoint(
            this.packRatServer.serverConfig.core.serverVersion,
            this.mcpTools,
        ).createRouter();
        app.use("/mcp", mcpRouter);
        app.use("/api/mcp", mcpRouter);
        // browser imports resolve to the installed Zod version; no third-party host is contacted.
        app.use("/vendor/zod", express.static(path.dirname(require.resolve("zod/package.json"))));
        app.use(this.staticFiles());

        app.use(new MonitoringController(this.packRatServer.entityManager, this.packRatServer.auditLog, this.pageRenderer).createRouter());
        app.use(new AccountController(this.packRatServer.localAuthentication, this.pageRenderer).createRouter());
        app.use(new ApiKeysController(this.packRatServer.apiKeyService, this.skillsArchive, this.pageRenderer).createRouter());
        const oidcProvidersController: OidcProvidersController = new OidcProvidersController(
            this.packRatServer.roleService,
            this.packRatServer.ruleService,
            this.pageRenderer,
        );
        app.use("/admin/auth", oidcProvidersController.createRouter());
        app.use("/auth/settings", oidcProvidersController.createRouter());
        app.use(
            "/admin/roles",
            new RolesController(this.packRatServer.roleService, this.packRatServer.ruleService, this.pageRenderer).createRouter(),
        );
        app.use(
            "/admin/users",
            new UsersController(
                this.packRatServer.localAuthentication,
                this.packRatServer.roleService,
                this.packRatServer.ruleService,
                this.pageRenderer,
            ).createRouter(),
        );
        for (const routes of moduleRoutes) {
            if (routes.main !== undefined) {
                app.use(routes.mountPath, routes.main);
            }
        }
        app.use((
            error: unknown,
            request: express.Request,
            response: express.Response,
            next: express.NextFunction,
        ) => {
            const status: number | undefined = (error as {status?: number}).status;
            const isClientError: boolean = status !== undefined && status >= 400 && status < 500;
            if (isClientError && McpEndpoint.isMcpPath(request.path)) {
                McpEndpoint.sendParseError(response);
            }
            else {
                next(error);
            }
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a path is inside one of the repositories the modules serve now.
    private isRepositoryPath(pathName: string): boolean {
        const result: boolean = this.packRatServer.mounts().some((mount) => pathName === mount.path || pathName.startsWith(`${mount.path}/`));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a request sends JSON to a path outside every repository, and outside every repository's place in a
    // transaction's upload URL, which the shared parser reads.
    private isJsonOutsideRepositories(request: IncomingMessage): boolean {
        const pathName: string = (request.url ?? "/").split("?")[0];
        const repositoryPath: string = pathName.replace(/^\/transactions\/[^/]+(?=\/)/, "");
        const mediaType: string = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        const result: boolean = mediaType === "application/json" && !this.isRepositoryPath(repositoryPath);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse browser forms without consuming the text bodies Maven and other native package clients send.
    private isFormOutsideRepositories(request: IncomingMessage): boolean {
        const pathName: string = (request.url ?? "/").split("?")[0];
        const repositoryPath: string = pathName.replace(/^\/transactions\/[^/]+(?=\/)/, "");
        const mediaType: string = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        const result: boolean = mediaType === "application/x-www-form-urlencoded" && !this.isRepositoryPath(repositoryPath);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // give each request an ID and start time for audit records and duration measurements.
    private initializeRequest(request: express.Request, _response: express.Response, next: express.NextFunction): void {
        request.requestId = crypto.randomUUID();
        request.requestStartedAt = Date.now();
        next();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a small response that shows the HTTP server is reachable and reports its stamped build identity.
    private health(_request: express.Request, response: express.Response): void {
        const serverVersion: ServerVersion = this.packRatServer.serverConfig.core.serverVersion;
        response.status(200).json({
            status: "ok",
            version: serverVersion.version,
            commit: serverVersion.shortCommit(),
            builtAt: serverVersion.builtAt,
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // let shared navigation hide a feature that the server has disabled; this exposes no package or account data.
    private features(_request: express.Request, response: express.Response): void {
        const enabled: ReadonlySet<string> = this.enabledModules;
        response.set("Cache-Control", "no-store").json({
            maven: enabled.has("maven"),
            nuget: enabled.has("nuget"),
            pypi: enabled.has("pypi"),
            artifacts: enabled.has("artifacts"),
            oci: enabled.has("oci"),
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // choose the required browser, administrator, or package access check for the requested path.
    private authorizeRequest(request: express.Request, response: express.Response, next: express.NextFunction): void {
        const pathName: string = request.path;
        // module paths join the browser checks only while their module is enabled
        const isMavenEnabled: boolean = this.enabledModules.has("maven");
        const isNugetEnabled: boolean = this.enabledModules.has("nuget");
        const areArtifactsEnabled: boolean = this.enabledModules.has("artifacts");
        const isMavenPage: boolean = pathName === "/maven.html" || pathName.startsWith("/maven-ui");
        const isMavenBrowserPath: boolean = isMavenEnabled && isMavenPage;
        const isNugetBrowserPath: boolean = isNugetEnabled && pathName.startsWith("/nuget-ui");
        const isArtifactPage: boolean = pathName.startsWith("/artifacts-ui");
        const isArtifactBrowserPath: boolean = areArtifactsEnabled && isArtifactPage;
        const isApiKeyOnlyPath: boolean =
            pathName === "/api/skills"
            || pathName === "/api/skills.tar.gz"
            || pathName === "/api/whoami"
            || McpEndpoint.isMcpPath(pathName);
        const isLlmToolsBrowserPath: boolean = pathName === "/llm-tools" || pathName.startsWith("/llm-tools/");
        const isAccountBrowserPath: boolean =
            pathName === "/account"
            || pathName.startsWith("/account/")
            || pathName === "/profile"
            || pathName === "/profile.html";
        const isAdminOnlyBrowserPath: boolean =
            pathName === "/monitoring"
            || pathName === "/monitoring.html"
            || pathName.startsWith("/api/monitoring")
            || pathName === "/admin"
            || pathName.startsWith("/admin/")
            || pathName.startsWith("/auth/settings");
        const isBrowserPath: boolean =
            pathName === "/"
            || isLlmToolsBrowserPath
            || isAccountBrowserPath
            || isMavenBrowserPath
            || isNugetBrowserPath
            || isArtifactBrowserPath
            || isAdminOnlyBrowserPath;
        // every repository's contents require a signed-in user or an API key.
        const isRepositoryPath: boolean = this.isRepositoryPath(pathName);
        const isArtifactPackagePath: boolean = pathName.startsWith(`${ArtifactsModule.mount.path}/`);
        const isPackagePath: boolean = areArtifactsEnabled && isArtifactPackagePath;

        if (isApiKeyOnlyPath) {
            void this.authController.requireApiKeyActor(request, response, next);
        }
        else if (isBrowserPath) {
            if (isAdminOnlyBrowserPath) {
                this.authController.requireAdminBrowserUser(request, response, next);
            }
            else {
                this.authController.requireBrowserUser(request, response, next);
            }
        }
        else if (isPackagePath) {
            // generic artifact files are linked from the browser pages, so a browser without a session signs in first.
            this.authController.requireBrowserOrMachineUser(request, response, next);
        }
        else if (isRepositoryPath) {
            this.authController.requirePackageActor(request, response, next);
        }
        else {
            next();
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // start listening on the configured host; a second listen on the same server is a mistake.
    listen(port: number, onListening: () => void): void {
        if (this.listener !== null) {
            throw new Error("Server is already listening");
        }
        const host: string | null = this.packRatServer.serverConfig.core.host;
        if (host !== null) {
            this.listener = this.application.listen(port, host, onListening);
        }
        else {
            this.listener = this.application.listen(port, onListening);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stop accepting requests and wait for the listener to close.
    private async closeListener(): Promise<void> {
        const listener: NodeHttpServer | null = this.listener;
        if (listener !== null) {
            this.listener = null;
            await new Promise<void>((resolve, reject) => {
                listener.close((error?: Error) => {
                    if (error === undefined) {
                        resolve();
                    }
                    else {
                        reject(error);
                    }
                });
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stop accepting requests; logins that have run out are removed by the auth package as new ones are made.
    async close(): Promise<void> {
        await this.closeListener();
    }
}
