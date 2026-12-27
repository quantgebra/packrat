// the Maven package detail page shows every published version with its downloads, and the
// deep-link routes forward the versionless and legacy URLs to a version's own path.

import type {TestQueryResult} from "@/tests/support/test-database";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import {afterAll, afterEach, beforeEach, describe, expect, it} from "vitest";
import {Main} from "@/main";
import {ServerConfig} from "@/server/server-config";
import * as mavenTestRelease from "@/tests/support/maven/maven-test-release";
import * as testUtils from "@/tests/support/test-utils";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import {ServerEnvironment} from "@/server-environment";

let root: string;
let main: Main;

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-package-page-"));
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
// publish through a transaction so the page reads an actual publication.
async function publish(version: string): Promise<void> {
    await mavenTestRelease.publishMavenRelease(new TransactionClient(main.packRatServer.entityManager, main.packRatServer.transactionService), version);
}

// ---------------------------------------------------------------------------------------------------------------------
// wait until the fire-and-forget download increments have landed before reading the page.
async function waitForDownloads(expected: number): Promise<void> {
    let total: number = -1;
    for (let attempt: number = 0; attempt < 40 && total !== expected; attempt += 1) {
        const result: TestQueryResult<{total: string}> = await testUtils.testDatabase.query<{total: string}>(
            "SELECT CAST(COALESCE(SUM(download_count), 0) AS TEXT) AS total FROM package_downloads JOIN repositories ON repositories.id = package_downloads.repository_id WHERE repositories.module_name = 'maven' AND repositories.name = 'releases' AND package_downloads.package_name = 'com.example:demo'"
        );
        total = Number(result.rows[0].total);
        if (total !== expected) {
            await new Promise<void>((resolve) => {setTimeout(resolve, 25);});
        }
    }
    expect(total).toBe(expected);
}

describe("Maven package detail page", () => {
    it("renders chips, tabs, rail, and per-version download counts on the deep-link route", async () => {
        await publish("1.0.0");
        await publish("2.0.0");
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        await browser.get("/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar").expect(200);
        await browser.get("/maven/releases/com/example/demo/1.0.0/demo-1.0.0.jar").expect(200);
        await browser.get("/maven/releases/com/example/demo/2.0.0/demo-2.0.0.jar").expect(200);
        await waitForDownloads(3);

        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/1.0.0").expect(200);
        expect(page.text).toContain("provenance-bar");
        // the selected version counts two downloads; all versions together count three.
        expect(page.text).toContain("Downloads <strong>2</strong> this version (<strong>3</strong> total)");
        expect(page.text).toContain("data-version-select");
        expect(page.text).toContain("pkg-tabs");
        expect(page.text).toContain("rail-card");
        expect(page.text).toContain("&lt;dependency&gt;");
        expect(page.text).toContain("&lt;version&gt;1.0.0&lt;/version&gt;");
        // Level 3 links back to Level 2 and omits the Versions tab.
        expect(page.text).toContain('href="/maven-ui/package/releases/com.example/demo"');
        expect(page.text).not.toContain("versions-table");
        expect(page.text).toContain('href="/maven-ui?repository=releases" aria-current="page"');
    });

    it("renders all versions with pagination on the Level 2 package URL and refuses the legacy URL", async () => {
        for (let index: number = 1; index <= 17; index += 1) {
            await publish(`1.0.${index}`);
        }
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const firstPage: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo").expect(200);
        expect(firstPage.text).toContain("versions-table");
        expect(firstPage.text).toContain("dl-bar");
        expect(firstPage.text).toContain("Showing <strong>1&ndash;15</strong> of <strong>17</strong> versions");
        expect(firstPage.text).toContain('href="/maven-ui/package/releases/com.example/demo?page=2"');
        expect(firstPage.text).toContain('href="/maven-ui/package/releases/com.example/demo/1.0.17"');

        const secondPage: request.Response = await browser
            .get("/maven-ui/package/releases/com.example/demo")
            .query({page: "2"})
            .expect(200);
        expect(secondPage.text).toContain("Showing <strong>16&ndash;17</strong> of <strong>17</strong> versions");
        expect(secondPage.text).toContain('href="/maven-ui/package/releases/com.example/demo/1.0.1"');

        await browser.get("/maven-ui/package?coordinate=com.example:demo:1.0.1").expect(404);
        await browser.get("/maven-ui/package/releases/com.example/missing").expect(404);
        await browser.get("/maven-ui/package/releases/com.example/demo/9.9.9").expect(404);
    });

    it("shows no promotion levels and serves no promotion repositories", async () => {
        await publish("1.0.0");
        await publish("2.0.0");
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);
        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/2.0.0").expect(200);
        expect(page.text).not.toContain("<th>Promotion</th>");
        expect(page.text).not.toContain("badge-level-");
        await browser.get("/maven/releases:prod/com/example/demo/maven-metadata.xml").expect(404);
    });

    it("renders published README code blocks without double-escaping quotes while escaping raw HTML", async () => {
        const readme: string = [
            "# Demo Maven Guide",
            "",
            "```java",
            'String endpoint = "https://packrat.example/maven";',
            "```",
            "",
            '<script>alert("maven")</script>',
        ].join("\n");
        const transactionClient: TransactionClient = new TransactionClient(
            main.packRatServer.entityManager,
            main.packRatServer.transactionService,
        );
        await mavenTestRelease.publishMavenRelease(
            transactionClient,
            "1.2.0",
            {extraFiles: new Map([["README.md", Buffer.from(readme)]])},
        );
        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(main.httpServer.application);

        const page: request.Response = await browser.get("/maven-ui/package/releases/com.example/demo/1.2.0").expect(200);

        expect(page.text).toContain("<h1>Demo Maven Guide</h1>");
        expect(page.text).toContain("String endpoint = &quot;https://packrat.example/maven&quot;;");
        expect(page.text).not.toContain("&amp;quot;");
        expect(page.text).toContain("&lt;script&gt;alert(&quot;maven&quot;)&lt;/script&gt;");
    });
});
