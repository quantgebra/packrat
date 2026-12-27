// package pages show what is published, enforce sign-in, and escape uploaded text.

import type {TestQueryResult} from "@/tests/support/test-database";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import * as nugetTestAppModule from "@/tests/support/nuget-test-app";
import AdmZip from "adm-zip";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import * as crypto from "node:crypto";
import {afterAll, afterEach, beforeEach, describe, expect, it} from "vitest";
import {Main} from "@/main";
import {ServerConfig} from "@/server/server-config";
import * as mavenTestRelease from "@/tests/support/maven/maven-test-release";
import {Actor} from "@/core/auth/actor";
import type {TransactionSource} from "@/core/transactions/transaction";
import * as testUtils from "@/tests/support/test-utils";
import {GenericPackage} from "@/tests/support/artifacts/generic-package";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import {ServerEnvironment} from "@/server-environment";

let root: string;
let main: Main;

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-pages-"));
    process.env.NODE_ENV = "test";
    testUtils.applyTestEnv();
    await testUtils.testDatabase.reset();
    const base: ServerConfig = ServerEnvironment.serverConfig(process.env);
    main = new Main(new ServerConfig({
        core: {
            ...base.core,
            dataRoot: root,
            isTestLoginEnabled: true,
            isInsecureHttpAllowed: true,
        },
        modules: {
            maven: {},
            nuget: {},
            pypi: {},
            artifacts: {},
        },
    }), {database: testUtils.testDatabase});
    await main.packRatServer.open();
});
afterEach(async () => {await main.close(); await fs.rm(root, {recursive: true, force: true});});
afterAll(async () => {await testUtils.testDatabase.close();});

// ---------------------------------------------------------------------------------------------------------------------
// publish through a transaction, by a publisher whose name is markup, so the page reads an actual publication and must
// escape what it was given.
async function publish(version: string, source: TransactionSource = {}): Promise<void> {
    await mavenTestRelease.publishMavenRelease(
        new TransactionClient(main.packRatServer.entityManager, main.packRatServer.transactionService),
        version,
        {
            actor: Actor.system("<script>alert(1)</script>"),
            source,
        },
    );
}

// ---------------------------------------------------------------------------------------------------------------------
// wait until the fire-and-forget download increments have landed before reading the page.
async function waitForDownloads(moduleName: string, repositoryName: string, packageId: string, expected: number): Promise<void> {
    let total: number = -1;
    for (let attempt: number = 0; attempt < 40 && total !== expected; attempt += 1) {
        const result: TestQueryResult<{total: string}> = await testUtils.testDatabase.query<{total: string}>(
            "SELECT CAST(COALESCE(SUM(download_count), 0) AS TEXT) AS total FROM package_downloads JOIN repositories ON repositories.id = package_downloads.repository_id WHERE repositories.module_name = $1 AND repositories.name = $2 AND package_downloads.package_name = $3",
            [moduleName, repositoryName, packageId]
        );
        total = Number(result.rows[0].total);
        if (total !== expected) {
            await new Promise<void>((resolve) => {setTimeout(resolve, 25);});
        }
    }
    expect(total).toBe(expected);
}

describe("simple package pages", () => {
    it("shows build numbers, source links, dependency XML, and working checksum downloads", async () => {
        await publish("4.0-build-10", {githubRepo: "https://github.com/example/demo.git", githubCommit: "deadbeef"});
        await publish("4.0-build-2");
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const listing: request.Response = await browser.get("/maven-ui").expect(200);
        // one row per artifact; the row links Level 2 overview and displays a clickable Level 3 latest badge.
        expect(listing.text).toContain("com.example:demo");
        expect(listing.text).toContain('href="/maven-ui/package/releases/com.example/demo"');
        expect(listing.text).toContain(
            '<a class="badge badge-link" href="/maven-ui/package/releases/com.example/demo/4.0-build-10">4.0-build-10</a>',
        );
        expect(listing.text).toContain("connection-bar");
        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/4.0-build-10").expect(200);
        expect(page.text).toContain("build 10");
        expect(page.text).toContain("provenance-bar");
        expect(page.text).toContain("pkg-tabs");
        expect(page.text).toContain("rail-card");
        expect(page.text).toContain('href="https://github.com/example/demo/commit/deadbeef"');
        expect(page.text).toContain('href="https://github.com/example/demo"');
        expect(page.text).toContain('data-copy="maven-install"');
        expect(page.text).toContain("&lt;version&gt;4.0-build-10&lt;/version&gt;");
        for (const algorithm of ["sha1", "md5"]) {
            const url: string = `/maven/releases/com/example/demo/4.0-build-10/demo-4.0-build-10.jar.${algorithm}`;
            expect(page.text).toContain(`href="${url}"`);
            const download: request.Response = await browser.get(url).expect(200);
            expect(download.text || download.body.toString()).toBe(crypto.createHash(algorithm).update("jar 4.0-build-10").digest("hex"));
        }
    });

    it("does not turn unsafe source URLs from old records into links", async () => {
        await publish("1.0", {githubRepo: "javascript:alert(1)", githubCommit: "deadbeef"});
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/1.0").expect(200);
        expect(page.text).not.toContain("javascript:");
        expect(page.text).toContain("deadbeef");
    });

    it("protects pages, raw files, and the root overview URL when unauthenticated", async () => {
        await publish("1.0.0");
        await request(main.httpServer.application).get("/maven-ui").expect(303);
        await request(main.httpServer.application).get("/maven-ui/how-to-use").expect(303);
        await request(main.httpServer.application).get("/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar").expect(401);
        const landing: request.Response = await request(main.httpServer.application).get("/").expect(303);
        expect(landing.headers.location).toBe("/auth/login?next=%2F");
        expect(landing.text).not.toContain("com.example");
    });

    it("serves searchable release pages, version files, help, and JSON without the old UI", async () => {
        await publish("1.0.0");
        await publish("2.0.0");
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const list: request.Response = await browser.get("/maven-ui?q=demo").expect(200);
        expect(list.text).toContain("com.example:demo");
        expect(list.text).toContain(
            '<a class="badge badge-link" href="/maven-ui/package/releases/com.example/demo/2.0.0">2.0.0</a>',
        );
        expect(list.text).not.toContain("maven-browser-page.js");
        expect((await browser.get("/maven-ui?q=missing")).text).toContain("No packages found");
        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/1.0.0").expect(200);
        expect(page.text).toContain("demo-1.0.0.jar");
        expect(page.text).toContain("&lt;script&gt;");
        expect(page.text).not.toContain("<script>alert");
        expect(page.text).toContain("&lt;dependency&gt;");
        expect(page.text).not.toContain("versions-table");
        // the removed query-parameter URL stays gone; Level 2 renders all versions and Level 3 renders one release.
        await browser.get("/maven-ui/package?coordinate=com.example:demo:1.0.0").expect(404);
        await browser.get("/maven-ui/package?repository=snapshots&coordinate=com.example:demo:1.0.0").expect(404);
        await browser.get("/maven-ui/package?coordinate=missing").expect(404);
        await browser.get("/maven-ui/package/releases/com.example/demo/9.9.9").expect(404);
        const overviewPage: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo").expect(200);
        expect(overviewPage.text).toContain("versions-table");
        expect(overviewPage.text).toContain('href="/maven-ui/package/releases/com.example/demo/2.0.0"');
        expect(overviewPage.text).toContain('href="/maven-ui/package/releases/com.example/demo/1.0.0"');
        const guide: request.Response = await browser.get("/maven-ui/how-to-use").expect(200);
        expect(guide.text).toContain("Uploading Maven Releases to PackRat");
        expect(guide.text).toContain("flatten-maven-plugin");
        expect(guide.text).toContain('href="/maven-ui/how-to-use/transactions"');
        const source: string = await fs.readFile(path.resolve("docs/packrat-maven-upload-guide.md"), "utf8");
        expect((await browser.get("/maven-ui/how-to-use?format=markdown").expect(200)).text).toBe(source);
        await browser.get("/maven-ui/how-to-use/transactions").expect(200);
        await browser.get("/maven-ui/how-to-use/not-a-guide").expect(404);
        expect(list.text).toContain('class="data-table"');
        // the flat sidebar links every enabled module directly and marks the selected one as the current page.
        expect(list.text).toContain("shell-sidebar");
        expect(list.text).toContain("Packages");
        expect(list.text).toContain('href="/maven-ui?repository=releases" aria-current="page"');
        expect(list.text).not.toContain('href="/maven-ui?repository=snapshots"');
        expect(list.text).toContain('href="/nuget-ui"');
        expect(list.text).toContain('href="/pypi-ui"');
        expect(list.text).toContain('href="/artifacts-ui"');
        expect(list.text).not.toContain("package-tabs");
        expect(list.text).not.toContain('class="header-nav"');
        expect((await browser.get("/api/maven-browser/releases").expect(200)).body.packages).toHaveLength(2);
        await browser.get("/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar").expect(200);
        await browser.get("/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar").expect(200);
        await waitForDownloads("maven", "releases", "com.example:demo", 2);
        // the result row shows the artifact's total downloads across its versions.
        const counted: request.Response = await browser.get("/maven-ui?q=demo").expect(200);
        expect(counted.text).toContain('<td class="cell-right mono-small"><strong>2</strong></td>');
        // snapshot repositories and promotion are gone: neither the old repository nor the endpoint answers.
        await browser.get("/maven/snapshots/com/example/demo/1.0.0/demo-1.0.0.jar").expect(404);
        await browser.post("/api/promotions").send({env: "prod"}).expect(404);
    });

    it("serves the NuGet package grid and detail pages from the nuget module inside the shell", async () => {
        const nuspec: string = `<?xml version="1.0"?>
<package><metadata><id>Demo</id><version>1.0.0</version><authors>tester</authors><description>test package</description><tags>demo test</tags></metadata></package>`;
        const zip: AdmZip = new AdmZip();
        zip.addFile("Demo.nuspec", Buffer.from(nuspec, "utf8"));
        zip.addFile("lib/net8.0/demo.dll", Buffer.from("dll-bytes"));
        const nugetPackage: NugetPackage = NugetPackage.fromBuffer(zip.toBuffer())!;
        await nugetTestAppModule.publish(new TransactionClient(main.packRatServer.entityManager, main.packRatServer.transactionService), nugetPackage);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const grid: request.Response = await browser.get("/nuget-ui").expect(200);
        expect(grid.text).toContain("shell-sidebar");
        expect(grid.text).toContain("/nuget-ui/package/Demo");
        expect(grid.text).toContain('href="/nuget-ui" aria-current="page"');
        const archiveUrl: string = "/nuget/main/v3-flatcontainer/demo/1.0.0/demo.1.0.0.nupkg";
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        await request(main.httpServer.application).get(archiveUrl).set("X-NuGet-ApiKey", uploadKey).expect(200);
        await request(main.httpServer.application).get(archiveUrl).set("X-NuGet-ApiKey", uploadKey).expect(200);
        await waitForDownloads("nuget", "main", "Demo", 2);
        // the result row shows the download total, the latest version badge, and the tag chips.
        const listed: request.Response = await browser.get("/nuget-ui").expect(200);
        expect(listed.text).toContain('<td class="cell-right mono-small"><strong>2</strong></td>');
        expect(listed.text).toContain('<a class="badge badge-link" href="/nuget-ui/package/Demo/version/1.0.0">1.0.0</a>');
        expect(listed.text).toContain('<span class="tag">demo</span>');
        expect(listed.text).toContain('<span class="tag">test</span>');
        // the repositories page lists the module's single repository with its browse link.
        const repositories: request.Response = await browser.get("/nuget-ui/repositories").expect(200);
        expect(repositories.text).toContain("NuGet repositories");
        expect(repositories.text).toContain('<span class="badge">nuget</span>');
        expect(repositories.text).not.toContain("Add repository");
        const overviewPage: request.Response = await browser.get("/nuget-ui/package/Demo").expect(200);
        expect(overviewPage.text).toContain("versions-table");
        expect(overviewPage.text).toContain("dotnet add package Demo");
        expect(overviewPage.text).toContain('href="/nuget-ui/package/Demo/version/1.0.0"');
        const page: request.Response = await browser.get("/nuget-ui/package/Demo/version/1.0.0").expect(200);
        expect(page.text).toContain("demo.1.0.0.nupkg");
        expect(page.text).toContain("dotnet add package Demo");
        expect(page.text).toContain("provenance-bar");
        expect(page.text).toContain("pkg-tabs");
        expect(page.text).toContain("rail-card");
        expect(page.text).not.toContain("versions-table");
        expect(page.text).toContain("Downloads <strong>2</strong> this version (<strong>2</strong> total)");
        await browser.get("/nuget-ui/package/Demo?version=missing").expect(404);
        await browser.get("/nuget-ui/package/Demo/version/missing").expect(404);
        await request(main.httpServer.application).get("/nuget-ui").expect(303);
    });

    it("lists generic artifact packages and keeps the legacy detail URL working", async () => {
        const fileName: string = "notes&'more'.txt";
        await new GenericPackage(
            "Demo",
            "1.0.0",
            new Map([[fileName, "example"]]),
            {
                repo: "https://github.com/example/demo",
                commitSha: "abcdef1234567890",
            },
        ).publish(main.packRatServer);
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const grid: request.Response = await browser.get("/artifacts-ui").expect(200);
        expect(grid.text).toContain("shell-sidebar");
        expect(grid.text).toContain("/artifacts-ui/package/Demo");
        expect(grid.text).toContain('href="/artifacts-ui" aria-current="page"');
        const fileUrl: string = `/artifacts/main/packages/Demo/versions/1.0.0/artifacts/${encodeURIComponent(fileName)}`;
        await browser.get(fileUrl).expect(200);
        await browser.get(fileUrl).expect(200);
        await waitForDownloads("artifacts", "main", "Demo", 2);
        // the result row shows the download total and the latest version badge.
        const listed: request.Response = await browser.get("/artifacts-ui").expect(200);
        expect(listed.text).toContain('<td class="cell-right mono-small"><strong>2</strong></td>');
        expect(listed.text).toContain('<a class="badge badge-link" href="/artifacts-ui/package/Demo/version/1.0.0">1.0.0</a>');
        // the repositories page lists the module's single repository with its browse link.
        const repositories: request.Response = await browser.get("/artifacts-ui/repositories").expect(200);
        expect(repositories.text).toContain("Artifact repositories");
        expect(repositories.text).toContain('<span class="badge">generic</span>');
        const overviewPage: request.Response = await browser.get("/artifacts-ui/package/Demo").expect(200);
        expect(overviewPage.text).toContain("versions-table");
        expect(overviewPage.text).toContain('href="/artifacts-ui/package/Demo/version/1.0.0"');
        const page: request.Response = await browser.get("/artifacts-ui/package/Demo/version/1.0.0").expect(200);
        expect(page.text).toContain("notes&amp;");
        expect(page.text).not.toContain(fileName);
        expect(page.text).not.toContain("versions-table");
        await browser.get("/git-ui/package/Demo").expect(404);
    });

});
