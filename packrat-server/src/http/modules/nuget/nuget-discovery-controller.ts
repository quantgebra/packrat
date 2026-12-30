// this serves the NuGet discovery protocol used by package clients. It turns catalog and repository objects into
// service-index, search, autocomplete, and registration responses through the shared protocol document builders.

import {Request, Response} from "express";
import express from "express";
import type {NugetCatalog, NugetRegistration, NugetSearch, NugetSearchPage} from "@/modules/nuget/nuget-catalog";
import * as documents from "@/modules/nuget/protocol/nuget-documents";
import type {NugetAutocompleteJsonType, NugetRegistrationLocation, NugetRegistrationItem, NugetRegistrationRoot, NugetSearchJsonType, NugetServiceIndex} from "@/modules/nuget/protocol/nuget-documents";
import type {NugetPackage} from "@/modules/nuget/nuget-package";
import type {NugetRepository} from "@/modules/nuget/persistence/nuget-repository";
import {NugetModule} from "@/modules/nuget/nuget-module";
import type {DownloadStats, RepositoryVersionDownloads} from "@/core/stats/download-stats";
import * as routeParams from "@/http/route-params";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";

// =====================================================================================================================
// this serves the NuGet discovery protocol used by package clients.
export class NugetDiscoveryController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // server entity manager; request transactions use the request fork.
    private readonly entityManager: EntityManager;
    // service that prepares package lists and version reports.
    private readonly nugetCatalog: NugetCatalog;
    // the stored package archives the documents describe.
    private readonly nugetRepository: NugetRepository;
    // shared counter supplying the download sums shown in search results.
    private readonly downloadStats: DownloadStats;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(entityManager: EntityManager, nugetCatalog: NugetCatalog, nugetRepository: NugetRepository, downloadStats: DownloadStats) {
        this.entityManager = entityManager;
        this.nugetCatalog = nugetCatalog;
        this.nugetRepository = nugetRepository;
        this.downloadStats = downloadStats;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // use the request's public address, including the scheme and host supplied by a reverse proxy.
    private getBaseUrl(req: Request): string {
        return `${requestOrigin.originOf(req)}${NugetModule.mount.path}`;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send the NuGet discovery document that tells package clients where each API is available.
    private serviceIndex(req: Request, res: Response): void {
        const baseUrl: string = this.getBaseUrl(req);
        const index: NugetServiceIndex = documents.buildServiceIndex(baseUrl);
        res.json(index);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send a transaction's NuGet service index advertising its staging PackagePublish/2.0.0 URL alongside read routes.
    private transactionServiceIndex(req: Request, res: Response): void {
        const transactionId: string = routeParams.routeParam(req, "id");
        const origin: string = requestOrigin.originOf(req);
        const readBaseUrl: string = `${origin}${NugetModule.mount.path}`;
        const publishUrl: string = `${origin}/transactions/${encodeURIComponent(transactionId)}${NugetModule.mount.path}/api/v2/package`;
        const index: NugetServiceIndex = documents.buildServiceIndex(readBaseUrl, publishUrl);
        res.json(index);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a page of the search with each package's downloads, read in the request's transaction; an unavailable counter
    // store leaves the download sums at zero instead of failing the search.
    private async searchPage(entityManager: EntityManager, search: NugetSearch): Promise<NugetSearchPage> {
        let counts: RepositoryVersionDownloads[] | undefined;
        try {
            counts = await this.downloadStats.countsForRepository(entityManager, NugetModule.mount);
        }
        catch {
            counts = undefined;
        }
        const result: NugetSearchPage = await this.nugetCatalog.search(entityManager, search, counts);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read NuGet search parameters and send a page of matching package descriptions.
    private async search(req: Request, res: Response): Promise<void> {
        const baseUrl: string = this.getBaseUrl(req);
        const query: string = String(req.query.q || "").toLowerCase();
        const skip: number = parseInt(String(req.query.skip || "0"), 10);
        const take: number = parseInt(String(req.query.take || "20"), 10);
        const search: NugetSearch = {
            query,
            skip,
            take,
        };
        const page: NugetSearchPage = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.searchPage(entityManager, search),
        );
        const response: NugetSearchJsonType = documents.buildSearchResponse(baseUrl, page);
        res.json(response);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send matching package IDs or versions for the client's autocomplete request.
    private async autocomplete(req: Request, res: Response): Promise<void> {
        const query: string = String(req.query.q || "").toLowerCase();
        const skip: number = parseInt(String(req.query.skip || "0"), 10);
        const take: number = parseInt(String(req.query.take || "20"), 10);
        const packageId: string = String(req.query.id || "");
        const response: NugetAutocompleteJsonType = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.nugetCatalog.autocomplete(entityManager, {query, skip, take, packageId}),
        );
        res.json(response);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send the registration index for all versions of the requested NuGet package.
    private async registration(req: Request, res: Response): Promise<void> {
        const context: NugetRegistrationLocation = {
            baseUrl: this.getBaseUrl(req),
            packageId: routeParams.routeParam(req, "id").toLowerCase(),
        };
        const registration: NugetRegistration | null = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.nugetCatalog.registration(entityManager, context.packageId),
        );
        if (registration) {
            const root: NugetRegistrationRoot = documents.buildRegistrationRoot(context, registration);
            res.json(root);
        } else {
            res.status(404).json({error: "Package not found"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // send the registration document for one specific package version.
    private async packageRegistration(req: Request, res: Response): Promise<void> {
        const context: NugetRegistrationLocation = {
            baseUrl: this.getBaseUrl(req),
            packageId: routeParams.routeParam(req, "id").toLowerCase(),
        };
        const version: string = routeParams.routeParam(req, "version");
        const pkg: NugetPackage | null = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            (entityManager: EntityManager) => this.nugetRepository.find(entityManager, context.packageId, version),
        );

        if (pkg) {
            const item: NugetRegistrationItem = documents.buildRegistrationItem(
                context,
                pkg,
                ["Package", "catalog:Permalink"]
            );
            res.json(item);
        } else {
            res.status(404).json({error: "Package not found"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the NuGet v3 discovery, search, autocomplete, and registration routes.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/index.json", this.serviceIndex.bind(this));

        result.get("/query", this.search.bind(this));

        result.get("/autocomplete", this.autocomplete.bind(this));

        result.get("/registration/:id/index.json", this.registration.bind(this));

        result.get("/registration/:id/:version.json", this.packageRegistration.bind(this));

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the transactional NuGet v3 service index so `dotnet nuget push --source .../transactions/:id/nuget/main/v3/index.json`
    // discovers the transaction's PackagePublish/2.0.0 staging endpoint.
    transactionRouter(requireActor: express.RequestHandler): express.Router {
        const result: express.Router = express.Router();
        result.get(
            `/transactions/:id${NugetModule.mount.path}/v3/index.json`,
            requireActor,
            this.transactionServiceIndex.bind(this),
        );
        return result;
    }
}
