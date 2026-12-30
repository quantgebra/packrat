// this file checks the root overview and cross-ecosystem global search page (/): unauthenticated browsers are
// redirected to login without leaking packages, signed-in users see every enabled repository endpoint and recent
// publications across modules, and global search (?q=...) filters across ecosystems while escaping untrusted text.

import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import {Actor} from "@/core/auth/actor";
import {GenericPackage} from "@/tests/support/artifacts/generic-package";
import * as mavenTestRelease from "@/tests/support/maven/maven-test-release";
import * as npmTestPackage from "@/tests/support/npm/npm-test-package";
import type {NpmTestManifest} from "@/tests/support/npm/npm-test-package";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import {TransactionClient} from "@/tests/support/transactions/transaction-client";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// maximum time allowed for an overview test opening a server and publishing across modules.
const TEST_TIMEOUT_MS: number = 15000;

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("overview and global search page", () => {
    it("redirects unauthenticated browsers to login and renders endpoints, recent packages, and global search once signed in", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const transactionClient: TransactionClient = new TransactionClient(
            testServer.packRatServer.entityManager,
            testServer.packRatServer.transactionService,
        );
        await mavenTestRelease.publishMavenRelease(
            transactionClient,
            "1.2.0",
            {
                actor: Actor.system("ci-bot"),
                pomExtra: "<description>Core &lt;script&gt;alert(1)&lt;/script&gt; library</description>",
                source: {
                    githubRepo: "https://github.com/example/demo",
                    githubCommit: "deadbeef12345678",
                },
            },
        );
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const npmManifest: NpmTestManifest = {
            name: "@quant/ui-kit",
            version: "2.4.0",
        };
        const npmTarball: Buffer = npmTestPackage.npmTarball(
            npmManifest,
            JSON.stringify({
                ...npmManifest,
                description: "Design tokens and components",
            }),
        );
        const npmTxn1: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        const npmTxn1Id: string = (npmTxn1.body as {id: string}).id;
        await request(testServer.app)
            .put(`/transactions/${npmTxn1Id}/npm/main/@quant%2fui-kit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(npmTestPackage.publishDocument(npmManifest, npmTarball))
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${npmTxn1Id}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);
        await new GenericPackage(
            "bundle-cli",
            "0.9.1",
            new Map([["bundle.txt", "hello"]]),
            {
                repo: "https://github.com/example/bundle-cli",
                commitSha: "cafebabe87654321",
            },
        ).publish(testServer.packRatServer);

        // anonymous requests redirect to login without leaking published names.
        const anonymous: request.Response = await request(testServer.app).get("/").expect(303);
        expect(anonymous.headers.location).toBe("/auth/login?next=%2F");
        expect(anonymous.text).not.toContain("com.example:demo");
        expect(anonymous.text).not.toContain("@quant/ui-kit");

        const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            testServer.app,
            {
                loginName: "overview-reader",
                isAdmin: false,
            },
        );
        const overview: request.Response = await browser.get("/").expect(200);
        expect(overview.text).toMatch(/href="\/style\.css\?v=[^"]+"/);
        expect(overview.text).toMatch(/src="\/package-pages\.js\?v=[^"]+"/);
        expect(overview.text).toContain('href="/" aria-current="page"');
        expect(overview.text).toContain("Active Repositories &amp; Endpoints");
        expect(overview.text).toContain("Recently Published");
        expect(overview.text).toContain("/maven/releases");
        expect(overview.text).toContain("/npm/main");
        expect(overview.text).toContain("/nuget/main/v3/index.json");
        expect(overview.text).toContain("/pypi/main/simple/");
        expect(overview.text).toContain("/v2/");
        expect(overview.text).toContain("/artifacts/main");
        expect(overview.text).toContain("com.example:demo");
        expect(overview.text).toContain('href="/maven-ui/package/releases/com.example/demo"');
        expect(overview.text).toContain('href="/maven-ui/package/releases/com.example/demo/1.2.0"');
        expect(overview.text).toContain("@quant/ui-kit");
        expect(overview.text).toContain('href="/npm-ui/package/@quant/ui-kit"');
        expect(overview.text).toContain('href="/npm-ui/package/@quant/ui-kit/version/2.4.0"');
        expect(overview.text).toContain("bundle-cli");
        expect(overview.text).toContain("deadbeef");
        // non-administrators do not see admin-only shortcuts.
        expect(overview.text).not.toContain('href="/admin/users"');
        expect(overview.text).not.toContain('href="/admin/roles"');
        expect(overview.text).not.toContain('href="/monitoring"');

        // cross-ecosystem search finds matching packages by keyword and escapes untrusted POM descriptions.
        const npmSearch: request.Response = await browser.get("/").query({q: "tokens"}).expect(200);
        expect(npmSearch.text).toContain("@quant/ui-kit");
        expect(npmSearch.text).not.toContain("bundle-cli");

        const mavenSearch: request.Response = await browser.get("/").query({q: "com.example:demo"}).expect(200);
        expect(mavenSearch.text).toContain("com.example:demo");
        expect(mavenSearch.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(mavenSearch.text).not.toContain("<script>alert(1)</script>");

        const emptySearch: request.Response = await browser.get("/").query({q: "nonexistent-artifact-xyz"}).expect(200);
        expect(emptySearch.text).toContain("No packages matched");
    }, TEST_TIMEOUT_MS);

    it("paginates Recently Published releases across pages and preserves format filters", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        for (let index: number = 1; index <= 10; index += 1) {
            const padded: string = String(index).padStart(2, "0");
            await new GenericPackage(
                `release-bundle-${padded}`,
                `1.0.${index}`,
                new Map([["artifact.txt", `payload-${padded}`]]),
                {
                    repo: "https://github.com/example/releases",
                    commitSha: `abcdef12345${padded}00`,
                },
            ).publish(testServer.packRatServer);
        }
        const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
        const npmManifest: NpmTestManifest = {
            name: "@quant/paged-pkg",
            version: "1.0.0",
        };
        const npmTarball: Buffer = npmTestPackage.npmTarball(
            npmManifest,
            JSON.stringify({
                ...npmManifest,
                description: "Paginated npm package",
            }),
        );
        const npmTxn2: request.Response = await request(testServer.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .send({})
            .expect(201);
        const npmTxn2Id: string = (npmTxn2.body as {id: string}).id;
        await request(testServer.app)
            .put(`/transactions/${npmTxn2Id}/npm/main/@quant%2fpaged-pkg`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .send(npmTestPackage.publishDocument(npmManifest, npmTarball))
            .expect(200);
        await request(testServer.app)
            .post(`/transactions/${npmTxn2Id}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
            testServer.app,
            {
                loginName: "overview-paginator",
                isAdmin: false,
            },
        );
        const firstPage: request.Response = await browser.get("/").expect(200);
        expect(firstPage.text).toContain("Showing <strong>1&ndash;6</strong> of <strong>11</strong> releases");
        expect(firstPage.text).toContain('href="/?page=2"');
        expect(firstPage.text).toContain("@quant/paged-pkg");

        const secondPage: request.Response = await browser.get("/").query({page: "2"}).expect(200);
        expect(secondPage.text).toContain("Showing <strong>7&ndash;11</strong> of <strong>11</strong> releases");
        expect(secondPage.text).toContain("release-bundle-01");

        const formatFiltered: request.Response = await browser.get("/").query({format: "npm"}).expect(200);
        expect(formatFiltered.text).toContain("@quant/paged-pkg");
        expect(formatFiltered.text).not.toContain("release-bundle-10");
    }, TEST_TIMEOUT_MS);
});
