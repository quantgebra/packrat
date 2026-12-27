// these tests use the real application, login flow, API-key validation, and temporary Python storage.
// they check that package clients receive authentication errors while browser users keep the normal sign-in flow.

import type {TestQueryResult} from "@/tests/support/test-database";
import * as crypto from "node:crypto";
import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import * as testUtils from "@/tests/support/test-utils";
import {TestServer} from "@/tests/support/test-server";
import {PypiTestPackage} from "@/tests/support/pypi/pypi-test-package";
import {ServerConfig} from "@/server/server-config";
import type {TrustProxySetting} from "@/server/server-config";
import {Main} from "@/main";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// =====================================================================================================================
// one test login and key belong together; no real account or production key is used.
class PypiHttpFixture {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // check the response at the HTTP boundary before tests use a generated key.
    static key(response: request.Response): string {
        const body: unknown = response.body;
        if (body === null || typeof body !== "object" || !("apiKey" in body)) throw new Error("missing_test_key");
        const apiKey: unknown = body.apiKey;
        if (apiKey === null || typeof apiKey !== "object" || !("value" in apiKey) || typeof apiKey.value !== "string") throw new Error("missing_test_key");
        return apiKey.value;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // create one test user, then obtain a personal API key for reads and an upload client key for publishing.
    static async create(trustProxy: TrustProxySetting = false): Promise<PypiHttpFixture> {
        const server: TestServer = await TestServer.create(testUtils.testDatabase, {trustProxy});
        const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(server.app, {subject: "python-owner", loginName: "python-owner"});
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        return new PypiHttpFixture(server, browser, personalKey, uploadKey);
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // test server created for this fixture's requests.
    readonly server: TestServer;
    // signed-in browser agent used for the UI routes.
    readonly browser: ReturnType<typeof request.agent>;
    // generated personal key for download requests; publishing rejects it.
    readonly apiKey: string;
    // generated upload client key accepted for publishing.
    readonly uploadKey: string;

    // -----------------------------------------------------------------------------------------------------------------
    // keep this test's server, signed-in browser, personal key, and upload key together.
    private constructor(server: TestServer, browser: ReturnType<typeof request.agent>, apiKey: string, uploadKey: string) {
        this.server = server;
        this.browser = browser;
        this.apiKey = apiKey;
        this.uploadKey = uploadKey;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a convenience test helper names the complete lifecycle explicitly; production upload never commits itself.
    async publish(sample: PypiTestPackage, bytes: Buffer = sample.wheel(), key: string = this.uploadKey, status: number = 200, errorCode?: string): Promise<void> {
        const started: request.Response = await request(this.server.app).post("/transactions").auth("__token__", key).expect(201);
        const staged: request.Response = await sample.attach(request(this.server.app).post(`/transactions/${started.body.id}/pypi/main/`).auth("__token__", key), bytes);
        const result: request.Response = staged.status === 200
            ? await request(this.server.app).post(`/transactions/${started.body.id}/commit`).auth("__token__", key)
            : staged;
        expect(result.status).toBe(status);
        if (errorCode) {expect(result.body.error).toBe(errorCode);}
    }
}

afterAll(async () => {await testUtils.testDatabase.close();});

describe("Python package HTTP", () => {
    it("requires authentication for index, download, upload, and browser pages", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        await request(testServer.app).get("/pypi/main/simple/").set("User-Agent", "pip/26.2").expect(401).expect("WWW-Authenticate", /Basic/);
        await request(testServer.app).get("/pypi/main/files/sample/1/sample-1-py3-none-any.whl").expect(401);
        await request(testServer.app).post(`/transactions/${crypto.randomUUID()}/pypi/main/`).set("User-Agent", "twine/6.2").expect(401).expect("WWW-Authenticate", /Basic/);
        await request(testServer.app).get("/pypi/main/simple/").auth("__token__", "wrong-key").expect(401);
        await request(testServer.app).get("/pypi-ui").expect(303).expect("Location", /\/auth\/login/);
        // the sidebar is server-rendered; the old feature-unhiding script is gone.
        await request(testServer.app).get("/pypi/navigation.js").expect(404);
    });

    it("publishes a standard Twine form and serves protected index links, HEAD, and matching file bytes", async () => {
        const pypiHttpFixture: PypiHttpFixture = await PypiHttpFixture.create();
        const sample: PypiTestPackage = new PypiTestPackage();
        const bytes: Buffer = sample.wheel();
        await pypiHttpFixture.publish(sample, bytes, pypiHttpFixture.uploadKey, 200);
        const listing: request.Response = await request(pypiHttpFixture.server.app).get("/pypi/main/simple/packrat-sample/").auth("__token__", pypiHttpFixture.apiKey).expect(200);
        expect(listing.text).toContain("#sha256=");
        expect(listing.text).toContain('data-requires-python="&gt;=3.9"');
        await request(pypiHttpFixture.server.app).get("/pypi/main/simple/PackRat_Sample").auth("__token__", pypiHttpFixture.apiKey).expect(308).expect("Location", "/pypi/main/simple/packrat-sample/");
        const route: string = `/pypi/main/files/packrat-sample/1/${sample.fileName}`;
        await request(pypiHttpFixture.server.app).head(route).auth("__token__", pypiHttpFixture.apiKey).expect(200).expect("Content-Length", String(bytes.length));
        const downloaded: request.Response = await request(pypiHttpFixture.server.app).get(route).auth("__token__", pypiHttpFixture.apiKey).expect(200);
        expect(downloaded.body).toEqual(bytes);
        await request(pypiHttpFixture.server.app).get(route).expect(401);
        const page: request.Response = await pypiHttpFixture.browser.get("/pypi-ui/project/packrat-sample").expect(200);
        expect(page.text).toContain("packrat-sample==1.0.0");
        expect(page.text).not.toContain(pypiHttpFixture.apiKey);
        // the project page renders inside the shared shell, with the Python repository marked current.
        expect(page.text).toContain("shell-sidebar");
        expect(page.text).toContain('href="/pypi-ui" aria-current="page"');
        expect(page.text).not.toContain("pypi/navigation.js");
    });

    it("renders the project page with stat chips, tabs, rail, and download counts", async () => {
        const pypiHttpFixture: PypiHttpFixture = await PypiHttpFixture.create();
        const sample: PypiTestPackage = new PypiTestPackage();
        const readmeMarkdown: string = [
            "# Sample Guide",
            "",
            "Some **bold** text.",
            "",
            "```python",
            'root = ParquetRoot("/data/parquet")',
            "codes = ['$SPX']",
            "```",
        ].join("\n");
        const metadata: string = sample.metadata(readmeMarkdown).replace("Metadata-Version: 2.4", "Metadata-Version: 2.4\nLicense-Expression: MIT");
        await pypiHttpFixture.publish(sample, sample.wheel(metadata), pypiHttpFixture.uploadKey, 200);
        const route: string = `/pypi/main/files/packrat-sample/1/${sample.fileName}`;
        await request(pypiHttpFixture.server.app).get(route).auth("__token__", pypiHttpFixture.apiKey).expect(200);
        await request(pypiHttpFixture.server.app).get(route).auth("__token__", pypiHttpFixture.apiKey).expect(200);
        // counters are fire-and-forget; wait for the two downloads to land before reading the page.
        let total: number = -1;
        for (let attempt: number = 0; attempt < 40 && total !== 2; attempt += 1) {
            const result: TestQueryResult<{total: string}> = await testUtils.testDatabase.query<{total: string}>(
                "SELECT CAST(COALESCE(SUM(download_count), 0) AS TEXT) AS total FROM package_downloads JOIN repositories ON repositories.id = package_downloads.repository_id WHERE repositories.module_name = 'pypi'"
            );
            total = Number(result.rows[0].total);
            if (total !== 2) {
                await new Promise<void>((resolve) => {setTimeout(resolve, 25);});
            }
        }
        expect(total).toBe(2);
        const overview: request.Response = await pypiHttpFixture.browser.get("/pypi-ui/project/packrat-sample").expect(200);
        expect(overview.text).toContain("versions-table");
        expect(overview.text).toContain('href="/pypi-ui/project/packrat-sample/version/1.0.0"');
        expect(overview.text).toContain('<span class="rail-label">License</span><span class="kv-val">MIT</span>');
        expect(overview.text).toContain("ParquetRoot(&quot;/data/parquet&quot;)");
        expect(overview.text).toContain("[&#39;$SPX&#39;]");
        expect(overview.text).not.toContain("&amp;quot;");
        expect(overview.text).not.toContain("&amp;#39;");

        const page: request.Response = await pypiHttpFixture.browser
            .get("/pypi-ui/project/packrat-sample/version/1.0.0")
            .expect(200);
        expect(page.text).toContain("provenance-bar");
        expect(page.text).toContain("Downloads <strong>2</strong> this version (<strong>2</strong> total)");
        expect(page.text).toContain("pkg-tabs");
        expect(page.text).not.toContain("versions-table");
        expect(page.text).toContain("rail-card");
        expect(page.text).toContain('data-copy="pypi-install"');
        expect(page.text).toContain(sample.fileName);
        // the README renders as markdown without double-escaping quotes in code blocks, and shows the license expression.
        expect(page.text).toContain("<h1>Sample Guide</h1>");
        expect(page.text).toContain("<strong>bold</strong>");
        expect(page.text).toContain("ParquetRoot(&quot;/data/parquet&quot;)");
        expect(page.text).toContain("[&#39;$SPX&#39;]");
        expect(page.text).not.toContain("&amp;quot;");
        expect(page.text).not.toContain("&amp;#39;");
        expect(page.text).toContain('<span class="rail-label">License</span><span class="kv-val">MIT</span>');
        // the result row shows the download total, Level 2 project link, and clickable Level 3 latest version badge.
        const index: request.Response = await pypiHttpFixture.browser.get("/pypi-ui").expect(200);
        expect(index.text).toContain('<td class="cell-right mono-small"><strong>2</strong></td>');
        expect(index.text).toContain(
            '<a class="badge badge-link" href="/pypi-ui/project/packrat-sample/version/1.0.0">1.0.0</a>',
        );
        expect(index.text).toContain("connection-bar");
        expect(index.text).toContain("packrat-sample");
        // the repositories page lists the module's single repository with its browse link.
        const repositories: request.Response = await pypiHttpFixture.browser.get("/pypi-ui/repositories").expect(200);
        expect(repositories.text).toContain("Python repositories");
        expect(repositories.text).toContain('<span class="badge">pypi</span>');
        expect(repositories.text).not.toContain("Add repository");
    });

    it("publishes only through upload keys and shares their ownership identity", async () => {
        const pypiHttpFixture: PypiHttpFixture = await PypiHttpFixture.create();
        const first: PypiTestPackage = new PypiTestPackage();
        await pypiHttpFixture.publish(first, first.wheel(), pypiHttpFixture.uploadKey, 200);
        // a second upload key adds versions to the same project through the shared CI ownership identity.
        const colleague: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase, "colleague");
        const second: PypiTestPackage = new PypiTestPackage("packrat-sample", "2.0.0");
        await pypiHttpFixture.publish(second, second.wheel(), colleague, 200);
        // a personal profile key authenticates for reads but may not publish.
        const third: PypiTestPackage = new PypiTestPackage("PackRat_Sample", "3.0.0");
        const personal: request.Response = await request(pypiHttpFixture.server.app).post("/transactions").auth("__token__", pypiHttpFixture.apiKey).expect(201);
        await third.attach(request(pypiHttpFixture.server.app).post(`/transactions/${personal.body.id}/pypi/main/`).auth("__token__", pypiHttpFixture.apiKey), third.wheel()).expect(403).expect((response) => {
            if (response.body.error !== "upload_forbidden") {
                throw new Error(`expected upload_forbidden, got ${JSON.stringify(response.body)}`);
            }
        });
        await request(pypiHttpFixture.server.app).post(`/transactions/${crypto.randomUUID()}/pypi/main/`).auth("__token__", pypiHttpFixture.apiKey).expect(403);
        await request(pypiHttpFixture.server.app).get("/pypi/main/simple/packrat-sample/").auth("__token__", pypiHttpFixture.apiKey).expect(200);
        await first.attach(pypiHttpFixture.browser.post(`/transactions/${crypto.randomUUID()}/pypi/main/`)).expect(403);
    });

    it("rejects conflicting bytes and malformed files without exposing a partial publication", async () => {
        const pypiHttpFixture: PypiHttpFixture = await PypiHttpFixture.create();
        const sample: PypiTestPackage = new PypiTestPackage();
        const bytes: Buffer = sample.wheel();
        await pypiHttpFixture.publish(sample, bytes, pypiHttpFixture.uploadKey, 200);
        await pypiHttpFixture.publish(sample, bytes, pypiHttpFixture.uploadKey, 200);
        await pypiHttpFixture.publish(sample, sample.wheel(sample.metadata("changed")), pypiHttpFixture.uploadKey, 409);
        const bad: PypiTestPackage = new PypiTestPackage("invalid-package");
        await pypiHttpFixture.publish(bad, Buffer.from("not a package"), pypiHttpFixture.uploadKey, 400);
        // even readable metadata must agree with the upload form before a package becomes visible.
        const conflictingMetadata: Buffer = bad.wheel(bad.metadata().replace("Metadata-Version: 2.4", "Metadata-Version: 2.3"));
        await pypiHttpFixture.publish(bad, conflictingMetadata, pypiHttpFixture.uploadKey, 400, "package_identity_mismatch");
        await request(pypiHttpFixture.server.app).get("/pypi/main/simple/invalid-package/").auth("__token__", pypiHttpFixture.apiKey).expect(404);
    });

    it("escapes package text and requires the browser's origin before withdrawing a release", async () => {
        const pypiHttpFixture: PypiHttpFixture = await PypiHttpFixture.create(1);
        const sample: PypiTestPackage = new PypiTestPackage();
        const bytes: Buffer = sample.wheel(sample.metadata('<script>alert("package")</script>'));
        await pypiHttpFixture.publish(sample, bytes, pypiHttpFixture.uploadKey, 200);
        const page: request.Response = await pypiHttpFixture.browser.get("/pypi-ui/project/packrat-sample").expect(200);
        expect(page.text).toContain("&lt;script&gt;");
        expect(page.text).not.toContain('<script>alert("package")');
        // the upload-key owner is a shared CI identity; withdrawal belongs to signed-in administrators.
        const admin: ReturnType<typeof request.agent> = await testUtils.loginTestUser(pypiHttpFixture.server.app, {subject: "admin-user", loginName: "admin-user", isAdmin: true});
        const adminPage: request.Response = await admin.get("/pypi-ui/project/packrat-sample").expect(200);
        const csrfToken: string = /name="_csrf" value="([^"]+)"/.exec(adminPage.text)?.[1] ?? "";
        expect(csrfToken).not.toBe("");
        await admin.post("/pypi-ui/project/packrat-sample/1/withdraw").type("form").send({reason: "Bad build"}).expect(403);
        await admin.post("/pypi-ui/project/packrat-sample/1/withdraw")
            .set("Host", "internal.test:3000")
            .set("X-Forwarded-Host", "packrat.test")
            .set("X-Forwarded-Proto", "https")
            .set("Origin", "https://packrat.test")
            .type("form")
            .send({_csrf: csrfToken, reason: "Bad build"})
            .expect(303);
        const index: request.Response = await request(pypiHttpFixture.server.app).get("/pypi/main/simple/packrat-sample/").auth("__token__", pypiHttpFixture.apiKey).expect(200);
        expect(index.text).toContain('data-yanked="Bad build"');
        const withdrawnPage: request.Response = await pypiHttpFixture.browser.get("/pypi-ui/project/packrat-sample").expect(200);
        expect(withdrawnPage.text).toContain("Every available version is withdrawn");
        await request(pypiHttpFixture.server.app).get(`/pypi/main/files/packrat-sample/1/${sample.fileName}`).auth("__token__", pypiHttpFixture.apiKey).expect(200);
        await pypiHttpFixture.server.packRatServer.auditService.drain();
        const auditLogs: request.Response = await admin
            .get("/api/monitoring/logs")
            .query({action: "PYPI_RELEASE_WITHDRAWN"})
            .expect(200);
        expect(auditLogs.body.items).toHaveLength(1);
    });

    it("can disable the entire Python feature without removing the other application routes", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const serverConfig: ServerConfig = new ServerConfig({
            core: {
                dataRoot: testServer.tempRoot,
                databaseUrl: null,
                publicPath: process.cwd() + "/ui/public",
                cleanupIntervalMs: 0,
            },
            modules: {
                maven: {},
                nuget: {},
                artifacts: {},
            },
        });
        const main: Main = new Main(serverConfig, {database: testUtils.testDatabase});
        try {
            await request(main.httpServer.application).get("/api/features").expect(200, {maven: true, nuget: true, pypi: false, artifacts: true, oci: false});
            await request(main.httpServer.application).get("/v2/").expect(404);
            await request(main.httpServer.application).get("/pypi/main/simple/").expect(404);
            await request(main.httpServer.application).get("/pypi-ui").expect(404);
            await request(main.httpServer.application).get("/health").expect(200);
        } finally {
            await main.close();
        }
    });
});
