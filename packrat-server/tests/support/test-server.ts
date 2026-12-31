// this creates a real server with temporary file storage for HTTP tests. It supplies test-only settings and closes
// the server and deletes its files when the test ends.

import type {Express} from "express";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {onTestFinished} from "vitest";
import {Main} from "@/main";
import {ServerConfig} from "@/server/server-config";
import type {TrustProxySetting} from "@/server/server-config";
import type {TestDatabase} from "@/tests/support/test-database";
import type {PackRatServer} from "@/server/packrat-server";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";

// =====================================================================================================================
// optional per-test HTTP server overrides for TestServer.create.
export type TestServerOptions = {
    trustProxy?: TrustProxySetting;
    ociMaxBlobBytes?: number;
};

// =====================================================================================================================
// this creates a real server with temporary file storage for HTTP tests.
export class TestServer {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // reset test database rows, create temporary storage, and register server cleanup when the test ends.
    static async create(testDatabase: TestDatabase, options: TestServerOptions = {}): Promise<TestServer> {
        let result: TestServer;
        await testDatabase.reset();
        const tempRoot: string = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-http-test-"));
        try {
            let ociConfig: Record<string, unknown> = {};
            if (options.ociMaxBlobBytes !== undefined) {
                ociConfig = {maxBlobBytes: options.ociMaxBlobBytes};
            }
            const serverConfig: ServerConfig = new ServerConfig({
                core: {
                    trustProxy: options.trustProxy,
                    isTestLoginEnabled: true,
                    isInsecureHttpAllowed: true,
                    dataRoot: tempRoot,
                    databaseUrl: null,
                    publicPath: path.resolve(__dirname, "..", "..", "ui", "public"),
                    cleanupIntervalMs: 0,
                },
                modules: {
                    maven: {},
                    nuget: {},
                    npm: {},
                    pypi: {},
                    artifacts: {},
                    oci: ociConfig,
                },
            });
            const main: Main = new Main(serverConfig, {database: testDatabase});
            await main.packRatServer.open();
            result = new TestServer(tempRoot, testDatabase, main);
        } catch (error: unknown) {
            await fs.rm(tempRoot, {recursive: true, force: true});
            throw error;
        }
        onTestFinished(async (): Promise<void> => {await result.close();});
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the Express application used by a test's HTTP client.
    readonly app: Express;

    // temporary directory owned by the current test setup.
    readonly tempRoot: string;
    // the test database, borrowed from the suite.
    readonly testDatabase: TestDatabase;
    // the repository behind the app, for tests that publish without going through HTTP.
    readonly packRatServer: PackRatServer;
    // server instance owned and closed by this test setup.
    private readonly main: Main;

    // -----------------------------------------------------------------------------------------------------------------
    // keep the temporary root and server and expose its Express app to the HTTP test client.
    private constructor(
        tempRoot: string,
        testDatabase: TestDatabase,
        main: Main
    ) {
        this.tempRoot = tempRoot;
        this.testDatabase = testDatabase;
        this.main = main;
        this.packRatServer = main.packRatServer;
        this.app = main.httpServer.application;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the server's upload lifecycle, driven as requests drive it: each call in a transaction of its own.
    transactions(): TransactionClient {
        return new TransactionClient(this.packRatServer.entityManager, this.packRatServer.transactionService);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // close the test server and remove its temporary storage even if shutdown raises an error.
    private async close(): Promise<void> {
        try {
            await this.main.close();
        } finally {
            await fs.rm(this.tempRoot, {recursive: true, force: true});
        }
    }
}
