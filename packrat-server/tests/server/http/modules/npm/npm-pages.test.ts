// this file checks the npm browser pages: the sidebar links the registry; the list shows each package's latest version
// and filters by name, description and keyword; a package page shows the selected version with its versions,
// dependencies, tarball, publisher and install lines, for scoped packages too; links a manifest declares are shown only
// when they are web addresses; and the pages need a signed-in browser user.
import request from "supertest";
import {afterAll, beforeEach, describe, expect, it} from "vitest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import * as npmTestPackage from "@/tests/support/npm/npm-test-package";

// the server under test.
let server: TestServer;
// a signed-in browser.
let browser: ReturnType<typeof request.agent>;

beforeEach(async () => {
    server = await TestServer.create(testUtils.testDatabase);
    browser = await testUtils.loginTestUser(server.app);
    const token: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
    const packages: {name: string; version: string; packageJson: object}[] = [
        {
            name: "demo",
            version: "1.0.0",
            packageJson: {
                description: "A demo",
            },
        },
        {
            name: "demo",
            version: "1.1.0",
            packageJson: {
                description: "A better demo",
                keywords: ["widgets"],
                license: "MIT",
                author: {name: "Example Team"},
                homepage: "javascript:alert(1)",
                repository: {
                    type: "git",
                    url: "git+https://github.com/example/demo.git",
                },
                dependencies: {"left-pad": "^1.3.0"},
                peerDependencies: {react: ">=18"},
            },
        },
        {
            name: "@example/tools",
            version: "2.0.0-rc.1",
            packageJson: {
                description: "Scoped tools",
            },
        },
    ];
    const openedTxn: request.Response = await request(server.app)
        .post("/transactions")
        .set("Authorization", `Bearer ${token}`)
        .send({})
        .expect(201);
    const txnId: string = (openedTxn.body as {id: string}).id;
    for (const entry of packages) {
        const manifest: npmTestPackage.NpmTestManifest = {
            name: entry.name,
            version: entry.version,
        };
        const tarball: Buffer = npmTestPackage.npmTarball(
            manifest,
            JSON.stringify({
                ...manifest,
                ...entry.packageJson,
            }),
        );
        await request(server.app)
            .put(`/transactions/${txnId}/npm/main/${entry.name.replace("/", "%2f")}`)
            .set("Authorization", `Bearer ${token}`)
            .send(npmTestPackage.publishDocument(manifest, tarball))
            .expect(200);
    }
    await request(server.app)
        .post(`/transactions/${txnId}/commit`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
});
afterAll(async () => {
    await testUtils.testDatabase.close();
});

describe("npm pages", () => {
    it("lists each package's latest version, and filters by name, description and keyword", async () => {
        const list: string = (await browser.get("/npm-ui").expect(200)).text;
        expect(list).toContain('href="/npm-ui"');
        expect(list).toContain('href="/npm-ui/package/demo"');
        expect(list).toContain("A better demo");
        expect(list).toContain('<a class="badge badge-link" href="/npm-ui/package/demo/version/1.1.0">1.1.0</a>');
        expect(list).toContain('href="/npm-ui/package/@example/tools"');
        expect(list).toContain('<a class="badge badge-link" href="/npm-ui/package/@example/tools/version/2.0.0-rc.1">2.0.0-rc.1</a>');

        const byKeyword: string = (await browser.get("/npm-ui?q=widgets").expect(200)).text;
        expect(byKeyword).toContain("/npm-ui/package/demo");
        expect(byKeyword).not.toContain("/npm-ui/package/@example/tools");
        const byDescription: string = (await browser.get("/npm-ui?q=scoped").expect(200)).text;
        expect(byDescription).toContain("/npm-ui/package/@example/tools");
        expect(byDescription).not.toContain('"/npm-ui/package/demo"');
        expect((await browser.get("/npm-ui/repositories").expect(200)).text).toContain('href="/npm-ui"');
    });

    it("shows all versions on Level 2 and the selected version's dependencies, tarball, and install lines on Level 3", async () => {
        const overview: string = (await browser.get("/npm-ui/package/demo").expect(200)).text;
        expect(overview).toContain("versions-table");
        expect(overview).toContain('href="/npm-ui/package/demo/version/1.1.0"');
        expect(overview).toContain('href="/npm-ui/package/demo/version/1.0.0"');
        expect(overview).not.toContain("table-pagination");
        expect(overview).not.toContain("javascript:");

        const page: string = (await browser.get("/npm-ui/package/demo/version/1.1.0").expect(200)).text;
        expect(page).toContain('<code class="pkg-version">1.1.0</code>');
        expect(page).toContain('href="/npm-ui/package/demo"');
        expect(page).toContain('value="/npm-ui/package/demo/version/1.0.0"');
        expect(page).toContain("left-pad");
        expect(page).toContain("Peer dependencies");
        expect(page).toContain('href="/npm/main/demo/-/demo-1.1.0.tgz"');
        expect(page).toContain("sha512-");
        expect(page).toContain("npm install demo@1.1.0");
        expect(page).toContain("registry=http://127.0.0.1");
        expect(page).toContain("MIT");
        expect(page).toContain("Example Team");
        expect(page).toMatch(/service:test-upload-[0-9a-f]{8}/);
        expect(page).toContain('href="https://github.com/example/demo"');
        expect(page).toContain("example/demo");
        expect(page).toContain('id="pkg-tab-metadata"');
        expect(page).not.toContain("versions-table");
        expect(page).not.toContain('class="detail-layout"');
        expect(page).not.toContain("javascript:");

        const older: string = (await browser.get("/npm-ui/package/demo?version=1.0.0").expect(200)).text;
        expect(older).toContain('<code class="pkg-version">1.0.0</code>');
        expect(older).toContain("This package declares no dependencies.");
        await browser.get("/npm-ui/package/demo?version=9.9.9").expect(404);
        await browser.get("/npm-ui/package/demo/version/9.9.9").expect(404);
        await browser.get("/npm-ui/package/missing").expect(404);
        await browser.get("/npm-ui/package/Demo").expect(400);
    });

    it("surfaces Source Repository and Git Commit from npm publish gitHead and retroactive git-describe versions", async () => {
        const token: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);

        // 1. npm publish sends gitHead on the outer publish document version entry (not inside package/package.json).
        const directManifest: npmTestPackage.NpmTestManifest = {
            name: "@quantgebra/barnowl-direct",
            version: "0.2.0",
        };
        const directTarball: Buffer = npmTestPackage.npmTarball(
            directManifest,
            JSON.stringify({
                ...directManifest,
                description: "Direct npm publish with outer gitHead",
                repository: "github:quantgebra/barnowl",
            }),
        );
        const directDoc: Record<string, unknown> = npmTestPackage.publishDocument(directManifest, directTarball) as Record<string, unknown>;
        const directVersions: Record<string, Record<string, unknown>> = directDoc.versions as Record<string, Record<string, unknown>>;
        directVersions["0.2.0"].gitHead = "96a97eb1234567890abcdef1234567890abcdef1";
        directVersions["0.2.0"].repository = {
            type: "git",
            url: "git+https://github.com/quantgebra/barnowl.git",
        };
        const directTxn: request.Response = await request(server.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${token}`)
            .send({})
            .expect(201);
        const directTxnId: string = (directTxn.body as {id: string}).id;
        await request(server.app)
            .put(`/transactions/${directTxnId}/npm/main/@quantgebra%2fbarnowl-direct`)
            .set("Authorization", `Bearer ${token}`)
            .send(directDoc)
            .expect(200);
        await request(server.app)
            .post(`/transactions/${directTxnId}/commit`)
            .set("Authorization", `Bearer ${token}`)
            .expect(200);

        const directPage: string = (
            await browser.get("/npm-ui/package/@quantgebra/barnowl-direct/version/0.2.0").expect(200)
        ).text;
        expect(directPage).toContain('href="https://github.com/quantgebra/barnowl"');
        expect(directPage).toContain("quantgebra/barnowl");
        expect(directPage).toContain(
            'href="https://github.com/quantgebra/barnowl/commit/96a97eb1234567890abcdef1234567890abcdef1"',
        );
        expect(directPage).toContain("96a97eb");

        // 2. Retroactive fallback for an existing package published without gitHead, using package.json repository + version suffix.
        const legacyManifest: npmTestPackage.NpmTestManifest = {
            name: "@quantgebra/barnowl-legacy",
            version: "0.1.0-dev.11.ga598f15",
        };
        const legacyTarball: Buffer = npmTestPackage.npmTarball(
            legacyManifest,
            JSON.stringify({
                ...legacyManifest,
                description: "Legacy pre-provenance npm package",
                repository: {
                    type: "git",
                    url: "https://github.com/quantgebra/barnowl.git",
                },
            }),
        );
        const legacyTxn: request.Response = await request(server.app)
            .post("/transactions")
            .set("Authorization", `Bearer ${token}`)
            .send({})
            .expect(201);
        const legacyTxnId: string = (legacyTxn.body as {id: string}).id;
        await request(server.app)
            .put(`/transactions/${legacyTxnId}/npm/main/@quantgebra%2fbarnowl-legacy`)
            .set("Authorization", `Bearer ${token}`)
            .send(npmTestPackage.publishDocument(legacyManifest, legacyTarball))
            .expect(200);
        await request(server.app)
            .post(`/transactions/${legacyTxnId}/commit`)
            .set("Authorization", `Bearer ${token}`)
            .expect(200);

        const legacyPage: string = (
            await browser.get("/npm-ui/package/@quantgebra/barnowl-legacy/version/0.1.0-dev.11.ga598f15").expect(200)
        ).text;
        expect(legacyPage).toContain('href="https://github.com/quantgebra/barnowl"');
        expect(legacyPage).toContain('href="https://github.com/quantgebra/barnowl/commit/a598f15"');
        expect(legacyPage).toContain("Downloads <strong>0</strong> this version (<strong>0</strong> total)");
    });

    it("shows a scoped package, with the registry line for its scope", async () => {
        const overview: string = (await browser.get("/npm-ui/package/@example/tools").expect(200)).text;
        expect(overview).toContain("Scoped tools");
        expect(overview).toContain("@example:registry=http://127.0.0.1");
        expect(overview).toContain('href="/npm-ui/package/@example/tools/version/2.0.0-rc.1"');

        const page: string = (await browser.get("/npm-ui/package/@example/tools/version/2.0.0-rc.1").expect(200)).text;
        expect(page).toContain("Scoped tools");
        expect(page).toContain("@example:registry=http://127.0.0.1");
        expect(page).toContain('href="/npm/main/@example/tools/-/tools-2.0.0-rc.1.tgz"');
    });

    it("needs a signed-in browser user", async () => {
        const anonymous: request.Response = await request(server.app).get("/npm-ui");
        expect(anonymous.status).toBe(303);
        expect(anonymous.headers.location).toContain("/auth/login");
    });
});
