// this file checks NuGet publication metadata behavior. These tests help catch changes that would break callers or
// stored data. The cases include: nuspec license, project URL, and dependency groups flow to the registration
// document and the package page; the license URL supplies the license when no license element exists.

import AdmZip from "adm-zip";
import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import {NugetManifest} from "@/modules/nuget/nuget-manifest";
import {NugetPackage} from "@/modules/nuget/nuget-package";
import * as nugetTestAppModule from "@/tests/support/nuget-test-app";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";
import {TestServer} from "@/tests/support/test-server";

// maximum time allowed for a test that opens a server or uses the database.
const TEST_TIMEOUT_MS: number = 15000;

// ---------------------------------------------------------------------------------------------------------------------
// publish a NuGet archive with the supplied Nuspec text through a transaction of the server's own.
async function storePackage(server: TestServer, nuspec: string): Promise<void> {
    const zip: AdmZip = new AdmZip();
    zip.addFile("demo.nuspec", Buffer.from(nuspec, "utf8"));
    zip.addFile("lib/net8.0/demo.dll", Buffer.from("dll-bytes"));
    const bytes: Buffer = zip.toBuffer();
    const pkg: NugetPackage | null = NugetPackage.fromBuffer(bytes);
    if (pkg === null) {
        throw new Error("invalid_test_package");
    }
    await nugetTestAppModule.publish(server.transactions(), pkg);
}

// Nuspec carrying a license element, a project URL, and a grouped dependency list.
const RICH_NUSPEC: string = `<?xml version="1.0"?>
<package>
  <metadata>
    <id>Demo.Rich</id>
    <version>1.0.0</version>
    <authors>tester</authors>
    <description>Rich package</description>
    <license type="expression">MIT</license>
    <projectUrl>https://example.com/demo</projectUrl>
    <dependencies>
      <group targetFramework="net8.0">
        <dependency id="Newtonsoft.Json" version="13.0.3" />
        <dependency id="Serilog" version="4.0.0" />
      </group>
    </dependencies>
  </metadata>
</package>
`;

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("NuGet publication metadata", () => {
    it("flows nuspec license, project URL, and dependency groups to registration and the package page", async () => {
        // check this behavior: flows nuspec license, project URL, and dependency groups to registration and the
        // package page.
        const server: TestServer = await TestServer.create(testUtils.testDatabase);
        const app: TestServer["app"] = server.app;
        await storePackage(server, RICH_NUSPEC);

        const readKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const registration: request.Response = await request(app).get("/nuget/main/v3/registration/demo.rich/index.json").auth("token", readKey).expect(200);
        const entry: {dependencyGroups?: unknown} = registration.body.items[0].items[0].catalogEntry;
        expect(entry.dependencyGroups).toEqual([
            {
                targetFramework: "net8.0",
                dependencies: [
                    {id: "Newtonsoft.Json", range: "13.0.3"},
                    {id: "Serilog", range: "4.0.0"},
                ],
            },
        ]);

        const browser: Awaited<ReturnType<typeof testUtils.loginTestUser>> = await testUtils.loginTestUser(app);
        const overview: request.Response = await browser.get("/nuget-ui/package/Demo.Rich").expect(200);
        expect(overview.text).toContain("versions-table");
        expect(overview.text).toContain('href="/nuget-ui/package/Demo.Rich/version/1.0.0"');
        expect(overview.text).toContain("MIT");
        expect(overview.text).toContain('href="https://example.com/demo"');

        const page: request.Response = await browser.get("/nuget-ui/package/Demo.Rich/version/1.0.0").expect(200);
        expect(page.text).toContain("net8.0");
        expect(page.text).toContain("Newtonsoft.Json");
        expect(page.text).toContain("13.0.3");
        expect(page.text).toContain("MIT");
        expect(page.text).toContain('href="https://example.com/demo"');
        expect(page.text).not.toContain("versions-table");
    }, TEST_TIMEOUT_MS);

    it("reads the license URL when the Nuspec has no license element", async () => {
        // check this behavior: reads the license URL when the Nuspec has no license element.
        const nuspec: string = `<?xml version="1.0"?>
<package>
  <metadata>
    <id>Demo.Legacy</id>
    <version>1.0.0</version>
    <authors>tester</authors>
    <description>Legacy license package</description>
    <licenseUrl>https://example.com/LICENSE</licenseUrl>
  </metadata>
</package>
`;
        const manifest: NugetManifest | null = NugetManifest.fromXml(nuspec);
        expect(manifest?.license).toBe("https://example.com/LICENSE");
        expect(manifest?.dependencyGroups).toEqual([]);
    }, TEST_TIMEOUT_MS);
});
