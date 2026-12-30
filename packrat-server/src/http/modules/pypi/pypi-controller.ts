// this connects HTTP requests to the Python package objects. Twine sends a form, pip reads an index, and people read
// browser pages. All package routes require authentication even when the rest of the app allows public pages.

import {TransactionError, Transaction} from "@/core/transactions/transaction";
import type {TransactionService} from "@/core/transactions/transaction-service";

import * as z from "zod";

import express, {Request, Response, RequestHandler, Router} from "express";
import multer from "multer";
import type {AuthController} from "@/http/auth/auth-controller";
import type {AuditService} from "@/core/audit/audit-service";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import type {PypiRepository} from "@/modules/pypi/persistence/pypi-repository";
import type {PypiCatalog} from "@/modules/pypi/pypi-catalog";
import {PypiUploadService} from "@/modules/pypi/pypi-upload-service";
import {PypiDistribution} from "@/modules/pypi/model/pypi-distribution";
import {PypiProject} from "@/modules/pypi/model/pypi-project";
import {PypiVersion} from "@/modules/pypi/model/pypi-version";
import type {PypiRelease} from "@/modules/pypi/model/pypi-release";
import {PypiProjectListing, PypiView} from "@/http/modules/pypi/pypi-view";
import {PypiModule} from "@/modules/pypi/pypi-module";
import type {PageRenderer} from "@/http/pages/page-renderer";
import * as dependencyViewModule from "@/http/pages/dependency-view";
import type {DependencyDossierView} from "@/http/pages/dependency-view";
import type {DownloadStats, PackageVersionDownloads, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {Actor} from "@/core/auth/actor";
import type {PublishedVersion} from "@/core/catalog/catalog-reader";
import type {IncomingFile} from "@/core/transactions/transaction-publisher";

// =====================================================================================================================
// this marks a failure that can be explained to an HTTP caller without exposing internal errors.
class PypiHttpError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // HTTP status code carried next to the safe error message.
    readonly status: number;

    // -----------------------------------------------------------------------------------------------------------------
    // keep the HTTP status next to its safe error message.
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

// =====================================================================================================================
// what the project list shows: the matching projects with their releases, and the repository's download sums.
type ListingsAndDownloads = {
    listings: PypiProjectListing[];
    counts: RepositoryVersionDownloads[];
};

// =====================================================================================================================
// what a project's page shows: its releases, their download sums, and their catalog provenance records.
type ReleasesAndDownloads = {
    releases: PypiRelease[];
    counts: PackageVersionDownloads[];
    publishedVersions: Map<string, PublishedVersion>;
};

// =====================================================================================================================
export class PypiController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // a signed-in administrator, or a key allowed to publish the project, may withdraw its releases.
    private static canWithdraw(actor: Actor, project: PypiProject): boolean {
        const isAdministrator: boolean = actor.kind === "session_user" && actor.isAdmin;
        const isPublisher: boolean = actor.canWrite(PypiModule.mount.resolve(project.normalizedName));
        const result: boolean = isAdministrator || isPublisher;
        return result;
    }


    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // parse one file per standard Twine request and bound both file and text-field sizes.
    private readonly multipart: RequestHandler = multer({
        storage: multer.memoryStorage(),
        limits: {
            fileSize: PypiDistribution.MAXIMUM_BYTES,
            files: 1,
            fields: 100,
            parts: 101,
            fieldSize: 1024 * 1024
        }
    }).single("content");
    // two uploads may be processed together; more wait through a clear retry response instead of growing memory forever.
    private activeUploads: number = 0;
    // one HTML writer keeps escaping and package links consistent across browser and pip pages.
    private readonly pypiView: PypiView;
    // storage for saved Python packages, shared with the feature module.
    private readonly pypiRepository: PypiRepository;
    // groups and sorts saved releases for the browser and the package index.
    private readonly pypiCatalog: PypiCatalog;
    // checks upload forms and coordinates withdrawals.
    private readonly pypiUploadService: PypiUploadService;
    // shared authentication service required before any upload parser or file read.
    private readonly authController: AuthController;
    // shared audit writer that records request outcomes.
    private readonly auditService: AuditService;
    // shared transaction service that stages uploaded files before commit.
    private readonly transactionService: TransactionService;
    // shared counter recording each served package file.
    private readonly downloadStats: DownloadStats;

    // -----------------------------------------------------------------------------------------------------------------
    // receive shared authentication and audit services without making Python storage depend on another package feature.
    constructor(
        entityManager: EntityManager,
        pypiRepository: PypiRepository,
        pypiCatalog: PypiCatalog,
        pypiUploadService: PypiUploadService,
        authController: AuthController,
        auditService: AuditService,
        transactionService: TransactionService,
        pageRenderer: PageRenderer,
        downloadStats: DownloadStats,
    ) {
        this.entityManager = entityManager;
        this.pypiRepository = pypiRepository;
        this.pypiCatalog = pypiCatalog;
        this.pypiUploadService = pypiUploadService;
        this.authController = authController;
        this.auditService = auditService;
        this.transactionService = transactionService;
        this.pypiView = new PypiView(pageRenderer);
        this.downloadStats = downloadStats;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // translate expected failures once; storage and programming errors remain server errors.
    private failure(req: Request, res: Response, error: unknown): void {
        const message: string = error instanceof Error ? error.message : "";
        let status: number = 500;
        let code: string = "pypi_operation_failed";
        if (error instanceof PypiHttpError || error instanceof TransactionError) {
            status = error.status;
            code = error.message;
        }
        else if (error instanceof multer.MulterError) {
            status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
            code = "upload_limit_exceeded";
        }
        else if (["upload_forbidden", "project_publish_forbidden"].includes(message)) {
            status = 403;
            code = message;
        }
        else if (message === "file_already_exists") {
            status = 409;
            code = message;
        }
        else if (message === "package_not_found") {
            status = 404;
            code = message;
        }
        else if (["package_identity_mismatch", "distribution_type_mismatch", "checksum_mismatch", "invalid_project_name",
            "invalid_python_version", "invalid_distribution_filename", "withdrawal_reason_required", "invalid_upload_form",
            "unsupported_upload_action", "unsupported_distribution_type", "invalid_checksum", "attestations_not_supported"].includes(message)) {
            status = 400;
            code = message;
        }
        this.auditService.record(new ExpressRequestFacts(req, res), {
            action: "PYPI_REQUEST_FAILED",
            resourceType: "pypi",
            statusCode: status,
            errorCode: code
        });
        if (!res.headersSent && !res.destroyed) {
            res.status(status).json({error: code});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // bridge promise-based class methods to Express's callback API and attach common private-cache rules.
    private endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
        const result: RequestHandler = (req, res): void => {
            res.set("Cache-Control", "private, no-store");
            void handler.call(this, req, res)
                .catch((error: unknown) => this.failure(req, res, error));
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // require a key allowed to publish into this repository before reading a potentially large multipart body.
    private async upload(req: Request, res: Response): Promise<void> {
        if (req.auth?.canWriteWithin(PypiModule.mount.path) !== true) {
            throw new Error("upload_forbidden");
        }
        const id: string = routeParams.routeParam(req, "id");
        const transaction: Transaction = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.transactionService.inspect(entityManager, id, req.auth!),
        );
        transaction.requireOpen();
        if (this.activeUploads >= 2) {
            res.set("Retry-After", "5");
            throw new PypiHttpError(503, "uploads_busy_try_again");
        }
        this.activeUploads++;
        try {
            await new Promise<void>((resolve, reject) => {
                this.multipart(req, res, (error: unknown): void => {
                    if (error) {
                        reject(error);
                    }
                    else {
                        resolve();
                    }
                });
            });
            if (!req.file) {
                throw new PypiHttpError(400, "package_file_required");
            }
            const file: IncomingFile = {
                path: req.file.originalname,
                buffer: req.file.buffer,
                input: req.body,
            };
            const actor: Actor = req.auth!;
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.transactionService.stage(entityManager, id, actor, PypiModule.mount, [file]),
            );
            res.status(200).send("File staged. Commit the transaction to publish it.");
        }
        finally {
            this.activeUploads--;
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // expose only normalized project names to pip, with no package bytes read for the index.
    private async simpleIndex(req: Request, res: Response): Promise<void> {
        if (req.path.endsWith("/")) {
            const projects: PypiProject[] = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.pypiRepository.projects(entityManager),
            );
            res.type("html").send(this.pypiView.simpleIndex(projects));
        }
        else {
            res.redirect(308, `${PypiModule.mount.path}/simple/`);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // use a trailing slash and normalized name so every spelling points at the same package.
    private async simpleProject(req: Request, res: Response): Promise<void> {
        const project: PypiProject = new PypiProject(routeParams.routeParam(req, "project"));
        if (routeParams.routeParam(req, "project") !== project.normalizedName || !req.path.endsWith("/")) {
            res.redirect(308, `${PypiModule.mount.path}/simple/${project.normalizedName}/`);
        }
        else {
            const releases: PypiRelease[] = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.pypiCatalog.releases(entityManager, project),
            );
            if (releases.length === 0) {
                throw new PypiHttpError(404, "package_not_found");
            }
            res.type("html").send(this.pypiView.simpleProject(project, releases));
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send only a published file whose saved checksum still matches its bytes; HEAD does not count as a download.
    private async download(req: Request, res: Response): Promise<void> {
        const project: PypiProject = new PypiProject(routeParams.routeParam(req, "project"));
        const version: PypiVersion = new PypiVersion(routeParams.routeParam(req, "version"));
        const file: PypiDistribution | null = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.pypiRepository.find(entityManager, project, version, routeParams.routeParam(req, "fileName")),
        );
        if (!file) {
            throw new PypiHttpError(404, "package_not_found");
        }
        const bytes: Buffer = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.pypiRepository.download(entityManager, file),
        );
        res.set("ETag", `"${file.sha256}"`);
        res.set("X-Content-Type-Options", "nosniff");
        res.attachment(file.fileName).type("application/octet-stream").send(bytes);
        if (req.method === "GET") {
            this.auditService.record(new ExpressRequestFacts(req, res), {
                action: "PYPI_FILE_DOWNLOADED",
                resourceType: "pypi_file",
                resourceId: `${project.normalizedName}/${version.value}/${file.fileName}`,
                statusCode: res.statusCode
            });
            this.downloadStats.increment({
                mount: PypiModule.mount,
                packageName: project.normalizedName,
                version: version.value,
                fileName: file.fileName,
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // use the request's public address, including the scheme and host supplied by a reverse proxy.
    private baseUrl(req: Request): string {
        const url: URL = new URL(requestOrigin.originOf(req));
        if (url.protocol !== "http:" && url.protocol !== "https:") {
            throw new Error("invalid_public_url");
        }
        return url.origin;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the repository's download sums, leaving every count at zero when the counter store is unavailable.
    private async repositoryCounts(entityManager: EntityManager): Promise<RepositoryVersionDownloads[]> {
        let result: RepositoryVersionDownloads[];
        try {
            result = await this.downloadStats.countsForRepository(entityManager, PypiModule.mount);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // list the module's single repository; Python repositories are fixed by the module configuration.
    private async repositoriesPage(req: Request, res: Response): Promise<void> {
        res.type("html").send(this.pypiView.repositoriesIndex(req.auth!));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // collect matching projects for the browser without exposing raw filesystem paths or database details.
    private async browserIndex(req: Request, res: Response): Promise<void> {
        const query: string = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
        const requestedSort: string = typeof req.query.sort === "string" ? req.query.sort : "updated";
        const activeSort: string = requestedSort === "name" || requestedSort === "downloads" ? requestedSort : "updated";
        const read: ListingsAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.browserIndexPage(entityManager, query),
        );
        res.type("html").send(this.pypiView.browserIndex(read.listings, query, activeSort, req.auth!, this.baseUrl(req), read.counts));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the projects whose names match the search, with their releases, and the repository's download sums, read in
    // the request's transaction.
    private async browserIndexPage(entityManager: EntityManager, query: string): Promise<ListingsAndDownloads> {
        const projects: PypiProject[] = await this.pypiRepository.projects(entityManager);
        const normalizedQuery: string = query.toLowerCase().replace(/[-_.]+/g, "-");
        const matchingProjects: PypiProject[] = projects.filter((project) => project.normalizedName.includes(normalizedQuery));
        const releasesByProject: Map<string, PypiRelease[]> = await this.pypiCatalog.releasesByProject(entityManager, matchingProjects);
        const listings: PypiProjectListing[] = [];
        for (const project of matchingProjects) {
            listings.push({
                project,
                releases: releasesByProject.get(project.normalizedName)!,
            });
        }
        const result: ListingsAndDownloads = {
            listings,
            counts: await this.repositoryCounts(entityManager),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read one project's download sums, leaving every count at zero when the counter store is unavailable.
    private async downloadCounts(entityManager: EntityManager, project: PypiProject): Promise<PackageVersionDownloads[]> {
        let result: PackageVersionDownloads[];
        try {
            result = await this.downloadStats.countsForPackage(entityManager, PypiModule.mount, project.normalizedName);
        }
        catch {
            result = [];
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a project's releases, download sums, and catalog provenance records, read in the request's transaction.
    private async browserProjectPage(entityManager: EntityManager, project: PypiProject): Promise<ReleasesAndDownloads> {
        const result: ReleasesAndDownloads = {
            releases: await this.pypiCatalog.releases(entityManager, project),
            counts: await this.downloadCounts(entityManager, project),
            publishedVersions: await this.pypiRepository.publishedVersionsByKey(entityManager, project),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve Level 2 (/pypi-ui/project/:project) or delegate to Level 3 when ?version= is explicitly provided.
    private async browserProject(req: Request, res: Response): Promise<void> {
        const project: PypiProject = new PypiProject(routeParams.routeParam(req, "project"));
        if (typeof req.query.version === "string") {
            await this.renderProjectVersion(req, res, project, req.query.version.trim());
        }
        else {
            const read: ReleasesAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.browserProjectPage(entityManager, project),
            );
            if (read.releases.length === 0) {
                throw new PypiHttpError(404, "package_not_found");
            }
            const canWithdraw: boolean = PypiController.canWithdraw(req.auth!, project);
            res.type("html").send(this.pypiView.browserProjectOverview(
                project,
                read.releases,
                req.auth!,
                this.baseUrl(req),
                canWithdraw,
                read.counts,
                req.loginSession?.csrfToken ?? "",
                read.publishedVersions,
                req.query.page,
            ));
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serve Level 3 (/pypi-ui/project/:project/version/:version) for one specific Python release.
    private async browserProjectVersion(req: Request, res: Response): Promise<void> {
        const project: PypiProject = new PypiProject(routeParams.routeParam(req, "project"));
        const requestedVersion: string = routeParams.routeParam(req, "version").trim();
        await this.renderProjectVersion(req, res, project, requestedVersion);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render Level 3 release detail page for one Python version.
    private async renderProjectVersion(
        req: Request,
        res: Response,
        project: PypiProject,
        requestedVersion: string,
    ): Promise<void> {
        const read: ReleasesAndDownloads = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.browserProjectPage(entityManager, project),
        );
        const releases: PypiRelease[] = read.releases;
        if (releases.length === 0) {
            throw new PypiHttpError(404, "package_not_found");
        }
        const selected: PypiRelease | undefined = releases.find(
            (release) => release.version.value === requestedVersion || release.version.key === requestedVersion,
        );
        if (selected === undefined) {
            throw new PypiHttpError(404, "package_not_found");
        }
        const canWithdraw: boolean = PypiController.canWithdraw(req.auth!, project);
        const selectedPublished: PublishedVersion | undefined = read.publishedVersions.get(selected.version.key);
        const dependencyDossier: DependencyDossierView = await requestEntityManagers
            .entityManagerOf<EntityManager>(res)
            .transactional((entityManager: EntityManager) =>
                dependencyViewModule.loadDependencyDossier(entityManager, {
                    mountPath: PypiModule.mount.path,
                    format: "pypi",
                    packageName: project.normalizedName,
                    version: selected.version.key,
                }),
            );
        res.type("html").send(this.pypiView.browserProject(
            project,
            releases,
            selected,
            req.auth!,
            this.baseUrl(req),
            canWithdraw,
            read.counts,
            req.loginSession?.csrfToken ?? "",
            read.publishedVersions,
            selectedPublished?.source,
            dependencyDossier,
        ));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show the same instructions used by a developer or CI publisher, with this server's address filled in.
    private async help(req: Request, res: Response): Promise<void> {
        res.type("html").send(this.pypiView.help(req.auth!, this.baseUrl(req)));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // require the real page origin for cookie-based changes, so another website cannot submit a withdrawal form.
    private async withdraw(req: Request, res: Response): Promise<void> {
        if (req.auth!.kind === "session_user" && req.get("Origin") !== this.baseUrl(req)) {
            throw new PypiHttpError(403, "page_origin_required");
        }
        const parsed: z.ZodSafeParseResult<{reason: string}> = z.object({
            reason: z.string()
        }).safeParse(req.body);
        if (!parsed.success) {
            throw new PypiHttpError(400, "withdrawal_reason_required");
        }
        const body: {reason: string} = parsed.data;
        const project: PypiProject = new PypiProject(routeParams.routeParam(req, "project"));
        const version: PypiVersion = new PypiVersion(routeParams.routeParam(req, "version"));
        if (!PypiController.canWithdraw(req.auth!, project)) {
            throw new Error("project_publish_forbidden");
        }
        const withdrawnBy: string = req.auth!.label();
        await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.pypiUploadService.withdraw(entityManager, project, version, body.reason, withdrawnBy),
        );
        const isBrowserForm: boolean = req.path.startsWith("/pypi-ui/");
        const statusCode: number = isBrowserForm ? 303 : 200;
        this.auditService.record(
            new ExpressRequestFacts(req, res),
            {
                action: "PYPI_RELEASE_WITHDRAWN",
                resourceType: "pypi_release",
                resourceId: `${project.normalizedName}/${version.value}`,
                statusCode,
                details: {reason: body.reason},
            },
        );
        if (isBrowserForm) {
            res.redirect(303, `/pypi-ui/project/${project.normalizedName}`);
        }
        else {
            res.json({status: "withdrawn"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep every Python route in one removable router; authentication runs before any upload parser or file read.
    createRouter(): Router {
        const result: Router = express.Router();
        const machine: RequestHandler = this.authController.requirePackageActor.bind(this.authController);
        const browser: RequestHandler = this.authController.requireBrowserUser.bind(this.authController);
        const mountPath: string = PypiModule.mount.path;
        const uploadRoute: string = `/transactions/:id${mountPath}`;
        result.use([`${mountPath}/simple`, `${mountPath}/files`, `${mountPath}/projects`, uploadRoute], machine);
        result.post(`${uploadRoute}/`, this.endpoint(this.upload));
        result.get(`${mountPath}/simple`, this.endpoint(this.simpleIndex));
        result.get(`${mountPath}/simple/:project`, this.endpoint(this.simpleProject));
        result.get(`${mountPath}/files/:project/:version/:fileName`, this.endpoint(this.download));
        result.post(`${mountPath}/projects/:project/:version/withdraw`, express.json({limit: "4kb"}), this.endpoint(this.withdraw));
        result.get("/pypi-ui", browser, this.endpoint(this.browserIndex));
        result.get("/pypi-ui/repositories", browser, this.endpoint(this.repositoriesPage));
        result.get("/pypi-ui/how-to-use", browser, this.endpoint(this.help));
        result.get("/pypi-ui/project/:project/version/:version", browser, this.endpoint(this.browserProjectVersion));
        result.get("/pypi-ui/project/:project", browser, this.endpoint(this.browserProject));
        result.post("/pypi-ui/project/:project/:version/withdraw", browser, express.urlencoded({
            extended: false,
            limit: "4kb"
        }), this.endpoint(this.withdraw));
        return result;
    }
}
