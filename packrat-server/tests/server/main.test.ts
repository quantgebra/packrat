// this file checks server behavior. These tests help catch changes that would break callers or stored data. The
// cases include: two servers share transactions through one database and never close it; an injected database's
// lifecycle stays with its caller.

import * as actors from "@/core/auth/actor";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import {NugetManifest} from "@/modules/nuget/nuget-manifest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import {MockInstance, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {Main} from "@/main";
import type {Server as NodeHttpServer} from "node:http";
import {ServerConfig, ServerConfigInput} from "@/server/server-config";
import {ServerVersion} from "@/server/server-version";
import {TestDatabase} from "@/tests/support/test-database";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import type {Transaction} from "@/core/transactions/transaction";

// temporary test folder removed after the test finishes.
let root: string;
// test servers kept here so cleanup can close each one.
const servers: Main[] = [];

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-server-"));
});

afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    vi.restoreAllMocks();
    await fs.rm(root, {recursive: true, force: true});
});

// ---------------------------------------------------------------------------------------------------------------------
// build the options for one named test server; modules are supplied programmatically, no config files involved.
function options(name: string): ServerConfigInput {
    const result: ServerConfigInput = {
        core: {
            isInsecureHttpAllowed: true,
            dataRoot: path.join(root, name, "artifacts"),
            databaseUrl: null,
            publicPath: path.join(root, "public"),
            cleanupIntervalMs: 0,
        },
        modules: {
            maven: {},
            nuget: {},
            pypi: {},
            artifacts: {},
        },
    };
    return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// require the sign-in settings needed for a provider operation and return their checked form.
function configuration(name: string): ServerConfig {
    const result: ServerConfig = new ServerConfig(options(name));
    return result;
}

describe("Server dependency ownership", () => {
    it("keeps transactions in the database rather than a server's storage, and never closes its databases", async () => {
        // check this behavior: a transaction opened through one server is found through another server with separate
        // storage over the same database, and closing either server leaves the database open.
        const testDatabase: TestDatabase = new TestDatabase();
        await testDatabase.reset();
        const first: Main = new Main(configuration("first"), {database: testDatabase});
        const second: Main = new Main(configuration("second"), {database: testDatabase});
        servers.push(first, second);
        const close: MockInstance<[], Promise<void>> = vi.spyOn(TestDatabase.prototype, "close");
        try {
            const secondClient: TransactionClient = new TransactionClient(second.packRatServer.entityManager, second.packRatServer.transactionService);
            const firstClient: TransactionClient = new TransactionClient(first.packRatServer.entityManager, first.packRatServer.transactionService);
            const transaction: Transaction = await secondClient.begin(uploadKeyFixture.uploadKeyActor());
            expect((await firstClient.inspect(transaction.id, uploadKeyFixture.uploadKeyActor())).status).toBe("open");
            await first.close();
            expect(close).not.toHaveBeenCalled();
            await request(second.httpServer.application).get("/health").expect(200);
            await second.close();
            expect(close).not.toHaveBeenCalled();
        }
        finally {
            close.mockRestore();
            await testDatabase.close();
        }
    });

    it("leaves an injected database's lifecycle with its caller", async () => {
        // check this behavior: leaves an injected database's lifecycle with its caller.
        const testDatabase: TestDatabase = new TestDatabase();
        const close: MockInstance<[], Promise<void>> = vi.spyOn(testDatabase, "close");
        const main: Main = new Main(configuration("shared"), {database: testDatabase});
        servers.push(main);
        await main.close();
        expect(close).not.toHaveBeenCalled();
    });
});

describe("Server application boundaries", () => {
    it("serves the browser's local Zod module graph with authentication enabled", async () => {
        const base: ServerConfigInput = options("browser-validation");
        const serverConfig: ServerConfig = new ServerConfig({
            core: {
                ...base.core,
                publicPath: path.resolve(__dirname, "../../../ui/public"),
            },
            modules: base.modules,
        });
        const testDatabase: TestDatabase = new TestDatabase();
        await testDatabase.reset();
        const main: Main = new Main(serverConfig, {database: testDatabase});
        servers.push(main);
        await main.packRatServer.open();
        const listener: NodeHttpServer = await new Promise((resolve) => {
            const listener: NodeHttpServer = main.httpServer.application.listen(0, "127.0.0.1", () => {resolve(listener);});
        });
        const client: ReturnType<typeof request.agent> = request.agent(listener);
        try {
            const page: request.Response = await client.get("/").expect(303);
            expect(page.headers.location).toBe("/auth/login?next=%2F");
            const visited: Set<string> = new Set();
            const pending: string[] = ["/vendor/zod/index.js"];
            while (pending.length) {
                const url: string = pending.pop()!;
                if (!visited.has(url)) {
                    visited.add(url);
                    const response: request.Response = await client.get(url).expect(200);
                    expect(response.headers["content-type"]).toContain("javascript");
                    for (const match of response.text.matchAll(/(?:from\s+|import\s*)["'](\.[^"']+)["']/g)) {
                        pending.push(new URL(match[1], "http://localhost" + url).pathname);
                    }
                }
            }
            expect(visited.size).toBeGreaterThan(5);
        } finally {
            await new Promise<void>((resolve, reject) => {listener.close((error) => {if (error) reject(error); else resolve();});});
        }
    });

    it("loads a profile through the injected database even when the environment points elsewhere", async () => {
        // check this behavior: loads a profile through the injected database even when the environment points
        // elsewhere.
        const originalUrl: string | undefined = process.env.DATABASE_URL;
        const testDatabase: TestDatabase = new TestDatabase();
        const base: ServerConfigInput = options("profile");
        const serverConfig: ServerConfig = new ServerConfig({
            core: {
                ...base.core,
                isTestLoginEnabled: true,
            },
            modules: base.modules,
        });
        const main: Main = new Main(serverConfig, {database: testDatabase});
        servers.push(main);
        try {
            await testDatabase.reset();
            process.env.DATABASE_URL = "postgres://unused:unused@127.0.0.1:1/unused";
            const browser: ReturnType<typeof request.agent> = request.agent(main.httpServer.application);
            await browser.post("/__test/login").send({subject: "injected-profile", loginName: "injected-user"}).expect(200);
            const response: request.Response = await browser.get("/account").expect(200);
            expect(response.text).toContain("injected-user");
        } finally {
            if (originalUrl === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = originalUrl;
            await main.close();
            await testDatabase.close();
        }
    });

    it("refuses Maven snapshot deploys and serves no snapshot repository", async () => {
        // snapshots are not supported: a -SNAPSHOT deploy is refused with its own code, and the old repository is gone.
        testUtils.applyTestEnv();
        await testUtils.testDatabase.reset();
        const main: Main = new Main(configuration("offline"), {database: testUtils.testDatabase});
        servers.push(main);
        await main.packRatServer.open();
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const transaction: request.Response = await request(main.httpServer.application).post("/transactions").auth("token", uploadKey).expect(201);
        await request(main.httpServer.application).put(`/transactions/${transaction.body.id}/maven/snapshots/com/example/demo/1.0.0/demo-1.0.0.jar`).auth("token", uploadKey)
            .set("Content-Type", "application/octet-stream").send(Buffer.from("jar")).expect(404);
        const upload: string = `/transactions/${transaction.body.id}/maven/releases/com/example/demo/1.0-SNAPSHOT/demo-1.0-20260325.010203-1.jar`;
        const refused: request.Response = await request(main.httpServer.application).put(upload).auth("token", uploadKey)
            .set("Content-Type", "application/octet-stream").send(Buffer.from("jar")).expect(400);
        expect(refused.body.error).toBe("snapshots_not_supported");
        await request(main.httpServer.application).get("/maven/snapshots/com/example/demo/maven-metadata.xml").set("X-NuGet-ApiKey", uploadKey).expect(404);
    });

    it("shares NuGet publications and credentials among servers over one database", async () => {
        // check this behavior: shares NuGet publications and credentials among servers over one database. The
        // catalog and upload keys live in the database, so a version pushed through one server is listed by another
        // over the same database, and a key that does not exist is rejected everywhere.
        testUtils.applyTestEnv();
        await testUtils.testDatabase.reset();
        const first: Main = new Main(configuration("first"), {database: testUtils.testDatabase});
        const second: Main = new Main(configuration("second"), {database: testUtils.testDatabase});
        servers.push(first, second);
        await first.packRatServer.open();
        await second.packRatServer.open();
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const archive: Buffer = NugetPackage.create(new NugetManifest("Demo", "1.0.0", "", "test"), []).toBuffer();
        const nugetTxn: request.Response = await request(first.httpServer.application)
            .post("/transactions")
            .set("X-NuGet-ApiKey", uploadKey)
            .send({})
            .expect(201);
        await request(first.httpServer.application)
            .put(`/transactions/${nugetTxn.body.id}/nuget/main/api/v2/package`)
            .set("X-NuGet-ApiKey", uploadKey)
            .set("Content-Type", "application/octet-stream")
            .send(archive)
            .expect(201);
        await request(first.httpServer.application)
            .post(`/transactions/${nugetTxn.body.id}/commit`)
            .set("X-NuGet-ApiKey", uploadKey)
            .expect(200);
        const listed: NugetPackage[] = await second.packRatServer.nuget!.nugetRepository.list(second.packRatServer.entityManager.fork());
        expect(listed.map((pkg) => `${pkg.manifest.id}:${pkg.manifest.version}`)).toEqual(["Demo:1.0.0"]);
        await request(first.httpServer.application).get("/maven/releases/com/example/demo/maven-metadata.xml").set("X-NuGet-ApiKey", uploadKey).expect(404);
        await request(second.httpServer.application).get("/maven/releases/com/example/demo/maven-metadata.xml").set("X-NuGet-ApiKey", uploadKey).expect(404);
        await request(second.httpServer.application).get("/maven/releases/com/example/demo/maven-metadata.xml").set("X-NuGet-ApiKey", "not-a-key").expect(401);
    });

    it("exposes stamped build version metadata on /health and in the Web UI brand header", async () => {
        testUtils.applyTestEnv();
        await testUtils.testDatabase.reset();
        const base: ServerConfigInput = options("build-version");
        const fullCommit: string = "d6f9c1d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
        const serverVersion: ServerVersion = new ServerVersion("0.1.0-142-d6f9c1d", fullCommit, "2026-12-16T18:30:00Z");
        const serverConfig: ServerConfig = new ServerConfig({
            core: {
                ...base.core,
                isTestLoginEnabled: true,
                serverVersion,
            },
            modules: base.modules,
        });
        const main: Main = new Main(serverConfig, {database: testUtils.testDatabase});
        servers.push(main);
        await main.packRatServer.open();

        const health: request.Response = await request(main.httpServer.application).get("/health").expect(200);
        expect(health.body).toEqual({
            status: "ok",
            version: "0.1.0-142-d6f9c1d",
            commit: "d6f9c1d",
            builtAt: "2026-12-16T18:30:00Z",
        });

        const expectedSubtitle: string = `<span class="brand-sub" title="Commit ${fullCommit} · Built 2026-12-16T18:30:00Z">v0.1.0-142-d6f9c1d</span>`;
        const loginPage: request.Response = await request(main.httpServer.application).get("/auth/login").expect(200);
        expect(loginPage.text).toContain(expectedSubtitle);

        const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(main.httpServer.application);
        const overviewPage: request.Response = await browser.get("/").expect(200);
        expect(overviewPage.text).toContain(expectedSubtitle);
    });
});
