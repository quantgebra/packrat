// this is the npm registry protocol under the npm mount: the package documents npm installs from, tarball downloads,
// npm publish, and the ping and whoami checks. Each publish is one transaction of uploads opened, written and committed
// in the request's database transaction, with the same rules as any other upload; a publish to a transaction's npm URL is only staged in it,
// so several packages can be committed together. Error bodies carry the message npm prints in their error field
// and PackRat's error code in their code field.

import * as express from "express";
import {NextFunction, Request, RequestHandler, Response} from "express";
import {ExpressRequestFacts} from "@/http/audit/express-request-facts";
import * as routeParams from "@/http/route-params";
import {NpmModule} from "@/modules/npm/npm-module";
import {NpmPackageName} from "@/modules/npm/npm-package-name";
import {NpmPublishDocument, NpmPublishError} from "@/modules/npm/protocol/npm-publish-document";
import * as npmPackument from "@/modules/npm/protocol/npm-packument";
import type {NpmPackument} from "@/modules/npm/protocol/npm-packument";
import type {NpmRelease} from "@/modules/npm/npm-release";
import type {NpmRepository} from "@/modules/npm/persistence/npm-repository";
import type {AuditService} from "@/core/audit/audit-service";
import type {DownloadStats} from "@/core/stats/download-stats";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionService} from "@/core/transactions/transaction-service";
import type {IncomingFile} from "@/core/transactions/transaction-publisher";
import {TransactionError, Transaction} from "@/core/transactions/transaction";
import type {TransactionSource} from "@/core/transactions/transaction";
import type {Actor} from "@/core/auth/actor";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
// the answer to a refused publish: what npm prints and PackRat's error code.
type NpmErrorBody = {
    // the message npm prints.
    error: string;
    // PackRat's error code, such as version_exists.
    code: string;
};

// =====================================================================================================================
export class NpmRegistryController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // largest accepted publish document; the tarball inside is base64-encoded, a third larger than its bytes.
    private static readonly MAXIMUM_PUBLISH_BYTES: number = 200 * 1024 * 1024;

    // -----------------------------------------------------------------------------------------------------------------
    // the package named by a request: /<name>, /@<scope>%2f<name>, or /@<scope>/<name>.
    private static packageName(req: Request): NpmPackageName | null {
        let result: NpmPackageName | null;
        const scope: string = routeParams.routeParam(req, "scope");
        const name: string = routeParams.routeParam(req, "name");
        if (scope === "") {
            result = NpmPackageName.parse(name);
        }
        else {
            result = scope.startsWith("@") ? NpmPackageName.parse(`${scope}/${name}`) : null;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the registry's own URL, which tarball URLs are built under.
    private static registryUrl(req: Request): string {
        return `${requestOrigin.originOf(req)}${NpmModule.mount.path}`;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the message npm prints for a refused publish.
    private static refusal(error: TransactionError, document: NpmPublishDocument): string {
        let result: string = error.problems.length > 0 ? error.problems.join(" ") : error.message;
        if (error.message === "version_exists") {
            result = `You cannot publish over the previously published version ${document.version}.`;
        }
        else if (error.message === "upload_forbidden") {
            result = `This key may not publish to ${NpmModule.mount.path}.`;
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // the published packages.
    private readonly npmRepository: NpmRepository;
    // the shared upload lifecycle each publish goes through.
    private readonly transactionService: TransactionService;
    // service used to record publishes and downloads.
    private readonly auditService: AuditService;
    // counts tarball downloads.
    private readonly downloadStats: DownloadStats;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(entityManager: EntityManager, npmRepository: NpmRepository, transactionService: TransactionService, auditService: AuditService, downloadStats: DownloadStats) {
        this.entityManager = entityManager;
        this.npmRepository = npmRepository;
        this.transactionService = transactionService;
        this.auditService = auditService;
        this.downloadStats = downloadStats;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // forward asynchronous handler failures to Express instead of leaving the request unanswered.
    private endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
        return (req: Request, res: Response, next: NextFunction): void => {
            void handler.call(this, req, res).catch((error: unknown) => next(error));
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // record one publish or download with its outcome in the audit log.
    private record(req: Request, res: Response, action: string, resourceId: string | null, statusCode: number, failureReason?: string): void {
        this.auditService.record(
            new ExpressRequestFacts(req, res),
            {
                action,
                resourceType: "npm_package_version",
                resourceId,
                statusCode,
                errorCode: failureReason ?? null,
                details: failureReason !== undefined ? {failureReason} : {},
            },
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // answer npm ping, which checks that the registry is reachable.
    private ping(_req: Request, res: Response): void {
        res.json({});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // answer npm whoami with the name of the key or user the request was made with.
    private whoami(req: Request, res: Response): void {
        res.json({username: req.auth!.label()});
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send the package document of a published package.
    private async packument(req: Request, res: Response): Promise<void> {
        const name: NpmPackageName | null = NpmRegistryController.packageName(req);
        const releases: NpmRelease[] = name !== null ? await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.npmRepository.releases(entityManager, name),
        ) : [];
        const document: NpmPackument | null = npmPackument.buildPackument(releases, NpmRegistryController.registryUrl(req));
        if (document !== null) {
            res.json(document);
        }
        else {
            res.status(404).json({
                error: "Not found",
                code: "not_found",
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send a published tarball, counting the download, when the file name is the tarball's own.
    private async tarball(req: Request, res: Response): Promise<void> {
        const name: NpmPackageName | null = NpmRegistryController.packageName(req);
        const fileName: string = routeParams.routeParam(req, "file");
        const prefix: string = name !== null ? `${name.name}-` : "";
        const isTarballName: boolean = name !== null && fileName.startsWith(prefix) && fileName.endsWith(".tgz");
        let release: NpmRelease | null = null;
        if (isTarballName) {
            release = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.npmRepository.release(entityManager, name!, fileName.slice(prefix.length, -".tgz".length)),
            );
        }
        if (release !== null) {
            const bytes: Buffer = await this.npmRepository.download(release);
            const resourceId: string = `${release.packageName.fullName}@${release.version.text}`;
            this.record(req, res, "NPM_PACKAGE_DOWNLOADED", resourceId, 200);
            this.downloadStats.increment({
                mount: NpmModule.mount,
                packageName: release.packageName.fullName,
                version: release.version.text,
                fileName: release.tarballName,
            });
            res.type("application/octet-stream").send(bytes);
        }
        else {
            this.record(req, res, "NPM_PACKAGE_DOWNLOADED", fileName, 404, "not_found");
            res.status(404).json({
                error: "Not found",
                code: "not_found",
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a transaction of uploads, write the tarball and commit it, in the caller's transaction.
    private async publishIn(entityManager: EntityManager, actor: Actor, document: NpmPublishDocument): Promise<void> {
        let initialSource: TransactionSource | undefined;
        if (GitHubTraceability.hasAnyField(document.source)) {
            initialSource = document.source;
        }
        const transaction: Transaction = this.transactionService.begin(entityManager, actor, initialSource);
        const file: IncomingFile = {
            path: document.packageName.tarballPath(document.version),
            buffer: document.tarball,
            input: document.source,
        };
        await this.transactionService.stage(entityManager, transaction.id, actor, NpmModule.mount, [file]);
        await this.transactionService.commit(entityManager, transaction.id, actor);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // publish one version through a transaction of uploads opened, written and committed in the request's database
    // transaction; a refused publish stores nothing.
    private async publishVersion(req: Request, res: Response, document: NpmPublishDocument): Promise<void> {
        const resourceId: string = `${document.packageName.fullName}@${document.version}`;
        const actor: Actor = req.auth!;
        try {
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.publishIn(entityManager, actor, document),
            );
            this.record(req, res, "NPM_PACKAGE_PUBLISHED", resourceId, 200);
            res.json({
                ok: true,
                id: document.packageName.fullName,
            });
        }
        catch (thrown: unknown) {
            const error: unknown = TransactionError.ofDatabase(thrown);
            if (error instanceof TransactionError) {
                this.record(req, res, "NPM_PACKAGE_PUBLISHED", resourceId, error.status, error.message);
                const body: NpmErrorBody = {
                    error: NpmRegistryController.refusal(error, document),
                    code: error.message,
                };
                res.status(error.status).json(body);
            }
            else {
                throw error;
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // write one version into a transaction the client opened, without committing it; the transaction stays open after
    // a refusal, so the client can fix the package and publish it again.
    private async stageVersion(req: Request, res: Response, document: NpmPublishDocument): Promise<void> {
        const resourceId: string = `${document.packageName.fullName}@${document.version}`;
        try {
            const file: IncomingFile = {
                path: document.packageName.tarballPath(document.version),
                buffer: document.tarball,
                input: document.source,
            };
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.transactionService.stage(entityManager, routeParams.routeParam(req, "id"), req.auth!, NpmModule.mount, [file]),
            );
            res.json({
                ok: true,
                id: document.packageName.fullName,
            });
        }
        catch (error: unknown) {
            if (error instanceof TransactionError) {
                this.record(req, res, "NPM_PACKAGE_PUBLISHED", resourceId, error.status, error.message);
                const body: NpmErrorBody = {
                    error: NpmRegistryController.refusal(error, document),
                    code: error.message,
                };
                res.status(error.status).json(body);
            }
            else {
                throw error;
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // accept npm publish for the package named by the URL: into the transaction the URL names, or through a transaction
    // of its own.
    private async publish(req: Request, res: Response): Promise<void> {
        const name: NpmPackageName | null = NpmRegistryController.packageName(req);
        const isIntoTransaction: boolean = routeParams.routeParam(req, "id") !== "";
        if (name !== null) {
            try {
                const document: NpmPublishDocument = NpmPublishDocument.parse(req.body, name);
                if (isIntoTransaction) {
                    await this.stageVersion(req, res, document);
                }
                else {
                    await this.publishVersion(req, res, document);
                }
            }
            catch (error: unknown) {
                if (error instanceof NpmPublishError) {
                    this.record(req, res, "NPM_PACKAGE_PUBLISHED", name.fullName, error.status, error.message);
                    const body: NpmErrorBody = {
                        error: error.detail,
                        code: error.message,
                    };
                    res.status(error.status).json(body);
                }
                else {
                    throw error;
                }
            }
        }
        else {
            this.record(req, res, "NPM_PACKAGE_PUBLISHED", null, 400, "invalid_package_name");
            const body: NpmErrorBody = {
                error: "The package name is not one npm accepts.",
                code: "invalid_package_name",
            };
            res.status(400).json(body);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // report a publish document that is too large or not JSON in the form npm prints.
    private bodyError(error: unknown, _req: Request, res: Response, next: NextFunction): void {
        const bodyError: {type?: string} = typeof error === "object" && error !== null ? error : {};
        if (bodyError.type === "entity.too.large") {
            res.status(413).json({
                error: "The package is too large.",
                code: "upload_limit_exceeded",
            });
        }
        else if (bodyError.type === "entity.parse.failed") {
            res.status(400).json({
                error: "The request is not an npm publish document.",
                code: "invalid_publish_document",
            });
        }
        else {
            next(error);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the registry paths; the checks under /-/ come first, since a package path would match them too.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        const parseDocument: RequestHandler = express.json({limit: NpmRegistryController.MAXIMUM_PUBLISH_BYTES});
        result.get("/-/ping", this.ping.bind(this));
        result.get("/-/whoami", this.whoami.bind(this));
        result.get(["/:name/-/:file", "/:scope/:name/-/:file"], this.endpoint(this.tarball));
        result.get(["/:name", "/:scope/:name"], this.endpoint(this.packument));
        result.put(["/:name", "/:scope/:name"], parseDocument, this.endpoint(this.publish), this.bodyError.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect a transaction's npm URL, which npm publish uses as its registry: a publish there is staged in the
    // transaction, and the package documents npm reads before publishing are the published ones.
    transactionRouter(requireActor: RequestHandler): express.Router {
        const result: express.Router = express.Router();
        const parseDocument: RequestHandler = express.json({limit: NpmRegistryController.MAXIMUM_PUBLISH_BYTES});
        const registry: string = `/transactions/:id${NpmModule.mount.path}`;
        const packageNames: string[] = [`${registry}/:name`, `${registry}/:scope/:name`];
        result.get(`${registry}/-/whoami`, requireActor, this.whoami.bind(this));
        result.get(packageNames, requireActor, this.endpoint(this.packument));
        result.put(packageNames, requireActor, parseDocument, this.endpoint(this.publish), this.bodyError.bind(this));
        return result;
    }
}
