// this file checks the shipped agent skills, the public Agent Skills Discovery v0.2.0 endpoints
// (/.well-known/agent-skills/* and /.well-known/skills/*), the /api/skills* fallback routes, and the /llm-tools
// browser guide: frontmatter and reference links stay valid and in sync with the MCP tools catalog, well-known indexes
// and root-level per-skill archives work unauthenticated with matching SHA-256 digests, API fallback endpoints enforce
// API-key authentication (rejecting cookie-only requests), and signed-in browser users see the `npx skills` commands,
// fallback archive download, and MCP snippets.

import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as util from "node:util";
import request from "supertest";
import {afterAll, describe, expect, it} from "vitest";
import {McpTools} from "@/http/mcp/mcp-tools";
import type {McpToolDefinition} from "@/http/mcp/mcp-tools";
import {SkillsArchive} from "@/http/skills/skills-archive";
import type {
    SkillSummary,
    WellKnownSkillEntryJsonType,
    WellKnownSkillsIndexJsonType,
} from "@/http/skills/skills-archive";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

const execFileAsync: (
    file: string,
    args: readonly string[],
) => Promise<{stdout: string; stderr: string}> = util.promisify(childProcess.execFile);

// matches relative markdown links (./references/...) inside SKILL.md files.
const RELATIVE_LINK_REGEXP: RegExp = /\]\((\.\/[^)#]+)(?:#[^)]+)?\)/g;
// matches an Agent Skills Discovery v0.2.0 sha256:<64-lowercase-hex> digest.
const WELL_KNOWN_DIGEST_REGEXP: RegExp = /^sha256:[a-f0-9]{64}$/;
// matches a valid Agent Skills Discovery v0.2.0 skill name.
const WELL_KNOWN_NAME_REGEXP: RegExp = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
// path to the @quantgebra/packrat-skills package's shipped skills directory.
const SKILLS_DIRECTORY_PATH: string = path.join(
    path.dirname(require.resolve("@quantgebra/packrat-skills/package.json")),
    "skills",
);
// well-known discovery prefixes probed by `npx skills`.
const WELL_KNOWN_PREFIXES: readonly [string, string] = [
    "/.well-known/agent-skills",
    "/.well-known/skills",
];
// maximum time allowed for an HTTP skills archive round-trip and tar extraction test.
const TEST_TIMEOUT_MS: number = 15000;

// =====================================================================================================================
// parses a supertest binary response buffer when supertest collects raw gzip bytes.
function binaryParser(
    res: request.Response,
    callback: (error: Error | null, body: Buffer) => void,
): void {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    res.on("end", () => {
        callback(null, Buffer.concat(chunks));
    });
    res.on("error", (error: Error) => {
        callback(error, Buffer.alloc(0));
    });
}

afterAll(async (): Promise<void> => {
    await testUtils.testDatabase.close();
});

describe("shipped agent skills and LLM tools page", () => {
    it("ships packrat-packages and packrat-server skills with valid references and every MCP tool documented", async () => {
        const archive: SkillsArchive = SkillsArchive.fromDirectory(SKILLS_DIRECTORY_PATH);
        const summaries: SkillSummary[] = archive.summaries();

        expect(summaries.map((item) => item.name)).toEqual([
            "packrat-packages",
            "packrat-server",
        ]);

        for (const summary of summaries) {
            expect(summary.description.length).toBeGreaterThan(30);
            expect(summary.files).toContain("SKILL.md");

            const skillRoot: string = path.join(SKILLS_DIRECTORY_PATH, summary.name);
            const skillMarkdown: string = await fs.readFile(path.join(skillRoot, "SKILL.md"), "utf8");
            const matches: RegExpExecArray[] = [...skillMarkdown.matchAll(RELATIVE_LINK_REGEXP)];

            expect(matches.length).toBeGreaterThan(0);

            for (const match of matches) {
                const linkedRelativePath: string = match[1] ?? "";
                const resolvedTarget: string = path.resolve(skillRoot, linkedRelativePath);
                const statResult: Awaited<ReturnType<typeof fs.stat>> = await fs.stat(resolvedTarget);

                expect(statResult.isFile()).toBe(true);
            }
        }

        const apiAndMcpReferenceText: string = await fs.readFile(
            path.join(SKILLS_DIRECTORY_PATH, "packrat-server", "references", "api-and-mcp.md"),
            "utf8",
        );
        const toolDefinitions: McpToolDefinition[] = new McpTools({} as never, []).definitions();

        for (const definition of toolDefinitions) {
            expect(apiAndMcpReferenceText).toContain(`\`${definition.name}\``);
        }
    });

    it("serves public Agent Skills Discovery v0.2.0 manifests, root-level archives, and raw skill files", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const archive: SkillsArchive = SkillsArchive.fromDirectory(SKILLS_DIRECTORY_PATH);
        const summaryEntries: Array<[string, SkillSummary]> = archive
            .summaries()
            .map((summary) => [summary.name, summary]);
        const summariesByName: Map<string, SkillSummary> = new Map(summaryEntries);
        const tempRoot: string = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-well-known-skills-test-"));

        try {
            for (const prefix of WELL_KNOWN_PREFIXES) {
                // index.json is publicly reachable with no session cookie or API key.
                const indexResponse: request.Response = await request(testServer.app)
                    .get(`${prefix}/index.json`)
                    .expect(200);
                const indexBody: WellKnownSkillsIndexJsonType = indexResponse.body as WellKnownSkillsIndexJsonType;

                expect(indexBody.$schema).toBe("https://schemas.agentskills.io/discovery/0.2.0/schema.json");
                expect(indexBody.skills.map((entry) => entry.name)).toEqual([
                    "packrat-packages",
                    "packrat-server",
                ]);

                for (const entry of indexBody.skills) {
                    const expectedEntry: WellKnownSkillEntryJsonType = entry;
                    expect(expectedEntry.name).toMatch(WELL_KNOWN_NAME_REGEXP);
                    expect(expectedEntry.type).toBe("archive");
                    expect(expectedEntry.description.length).toBeGreaterThanOrEqual(1);
                    expect(expectedEntry.description.length).toBeLessThanOrEqual(1024);
                    expect(expectedEntry.url).toBe(`${prefix}/${expectedEntry.name}.tar.gz`);
                    expect(expectedEntry.digest).toMatch(WELL_KNOWN_DIGEST_REGEXP);

                    // download the per-skill .tar.gz unauthenticated and verify its SHA-256 digest and root layout.
                    const skillArchiveResponse: request.Response = await request(testServer.app)
                        .get(expectedEntry.url)
                        .buffer(true)
                        .parse(binaryParser)
                        .expect(200);
                    expect(skillArchiveResponse.headers["content-type"]).toMatch(/application\/gzip/);
                    expect(skillArchiveResponse.headers["content-disposition"]).toContain(
                        `attachment; filename="${expectedEntry.name}.tar.gz"`,
                    );

                    const skillArchiveBytes: Buffer = skillArchiveResponse.body as Buffer;
                    const computedDigest: string =
                        `sha256:${crypto.createHash("sha256").update(skillArchiveBytes).digest("hex")}`;
                    expect(computedDigest).toBe(expectedEntry.digest);

                    // .tgz alias returns the exact same archive bytes.
                    const tgzAliasResponse: request.Response = await request(testServer.app)
                        .get(`${prefix}/${expectedEntry.name}.tgz`)
                        .buffer(true)
                        .parse(binaryParser)
                        .expect(200);
                    expect((tgzAliasResponse.body as Buffer).equals(skillArchiveBytes)).toBe(true);

                    const safePrefixLabel: string = prefix.replace(/[^a-z0-9]+/gi, "-");
                    const tarPath: string = path.join(tempRoot, `${safePrefixLabel}-${expectedEntry.name}.tar.gz`);
                    const extractDirectory: string = path.join(
                        tempRoot,
                        `extract-${safePrefixLabel}-${expectedEntry.name}`,
                    );
                    await fs.mkdir(extractDirectory, {recursive: true});
                    await fs.writeFile(tarPath, skillArchiveBytes);
                    await execFileAsync("tar", ["-xzf", tarPath, "-C", extractDirectory]);

                    const summary: SkillSummary | undefined = summariesByName.get(expectedEntry.name);
                    expect(summary).toBeDefined();

                    for (const relativeFile of summary?.files ?? []) {
                        const expectedBytes: Buffer = await fs.readFile(
                            path.join(SKILLS_DIRECTORY_PATH, expectedEntry.name, relativeFile),
                        );
                        // per-skill archives place SKILL.md and references/* directly at the archive root.
                        const extractedBytes: Buffer = await fs.readFile(
                            path.join(extractDirectory, relativeFile),
                        );
                        expect(extractedBytes.equals(expectedBytes)).toBe(true);

                        // raw file route serves identical bytes unauthenticated.
                        const rawFileResponse: request.Response = await request(testServer.app)
                            .get(`${prefix}/${expectedEntry.name}/${relativeFile}`)
                            .buffer(true)
                            .parse(binaryParser)
                            .expect(200);
                        expect(rawFileResponse.headers["content-type"]).toMatch(/text\/markdown/);
                        expect((rawFileResponse.body as Buffer).equals(expectedBytes)).toBe(true);
                    }
                }

                // unknown skill archives and missing raw files return 404.
                await request(testServer.app).get(`${prefix}/nonexistent-skill.tar.gz`).expect(404);
                await request(testServer.app).get(`${prefix}/packrat-server/nonexistent.md`).expect(404);
                await request(testServer.app).get(`${prefix}/nonexistent-skill/SKILL.md`).expect(404);
            }
        }
        finally {
            await fs.rm(
                tempRoot,
                {
                    recursive: true,
                    force: true,
                },
            );
        }
    }, TEST_TIMEOUT_MS);

    it("serves skills over API-key endpoints and renders the logged-in /llm-tools guide and archive download", async () => {
        const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
        const personalKey: string = await uploadKeyFixture.createPersonalApiKey(testUtils.testDatabase);
        const tempRoot: string = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-skills-test-"));

        try {
            // unauthenticated requests are rejected on both API and browser endpoints.
            await request(testServer.app).get("/api/skills").expect(401);
            await request(testServer.app).get("/api/skills.tar.gz").expect(401);
            await request(testServer.app).get("/llm-tools").expect(303);
            await request(testServer.app).get("/llm-tools/skills.tar.gz").expect(303);

            const browser: ReturnType<typeof request.agent> = await testUtils.loginTestUser(
                testServer.app,
                {
                    loginName: "skills-reader",
                    isAdmin: false,
                },
            );

            // cookie-only requests to /api/skills* are rejected; an API key is required.
            await browser.get("/api/skills").expect(401);
            await browser.get("/api/skills.tar.gz").expect(401);

            // personal API key lists the shipped skills.
            const listResponse: request.Response = await request(testServer.app)
                .get("/api/skills")
                .set("Authorization", `Bearer ${personalKey}`)
                .expect(200);
            const listedBody: {skills: SkillSummary[]} = listResponse.body as {skills: SkillSummary[]};
            expect(listedBody.skills.map((item) => item.name)).toEqual([
                "packrat-packages",
                "packrat-server",
            ]);

            // personal API key downloads packrat-skills.tar.gz, which extracts cleanly and matches source files.
            const archiveResponse: request.Response = await request(testServer.app)
                .get("/api/skills.tar.gz")
                .set("Authorization", `Bearer ${personalKey}`)
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect(archiveResponse.headers["content-type"]).toMatch(/application\/gzip/);
            expect(archiveResponse.headers["content-disposition"]).toContain(
                'attachment; filename="packrat-skills.tar.gz"',
            );

            const archiveBytes: Buffer = archiveResponse.body as Buffer;
            const archiveFilePath: string = path.join(tempRoot, "packrat-skills.tar.gz");
            const extractDirectory: string = path.join(tempRoot, "extracted");
            await fs.mkdir(extractDirectory, {recursive: true});
            await fs.writeFile(archiveFilePath, archiveBytes);
            await execFileAsync("tar", ["-xzf", archiveFilePath, "-C", extractDirectory]);

            for (const skill of listedBody.skills) {
                for (const relativeFile of skill.files) {
                    const expectedBytes: Buffer = await fs.readFile(
                        path.join(SKILLS_DIRECTORY_PATH, skill.name, relativeFile),
                    );
                    const extractedBytes: Buffer = await fs.readFile(
                        path.join(extractDirectory, skill.name, relativeFile),
                    );
                    expect(extractedBytes.equals(expectedBytes)).toBe(true);
                }
            }

            // signed-in browser user sees Integrate -> LLM tools marked current, `npx skills` discovery, all snippets,
            // and every MCP tool.
            const pageResponse: request.Response = await browser.get("/llm-tools").expect(200);
            expect(pageResponse.text).toContain('<div class="nav-heading">Integrate</div>');
            expect(pageResponse.text).toContain('href="/llm-tools" aria-current="page"');
            expect(pageResponse.text).toContain("packrat-packages");
            expect(pageResponse.text).toContain("packrat-server");
            expect(pageResponse.text).toContain("/.well-known/agent-skills/index.json");
            expect(pageResponse.text).toContain("npx skills add ");
            expect(pageResponse.text).toContain("npx skills update -g");
            expect(pageResponse.text).toContain("/llm-tools/skills.tar.gz");
            expect(pageResponse.text).toContain("/api/skills.tar.gz");
            expect(pageResponse.text).toContain("/mcp");
            expect(pageResponse.text).toContain("~/.config/packrat/credentials.env");
            expect(pageResponse.text).toContain("PACKRAT_API_KEY");
            expect(pageResponse.text).toContain("~/.kimi-code/skills");
            expect(pageResponse.text).toContain("~/.kimi-code/mcp.json");
            expect(pageResponse.text).toContain("bearerTokenEnvVar");
            expect(pageResponse.text).toContain("~/.gemini/config/mcp_config.json");

            const toolDefinitions: McpToolDefinition[] = new McpTools({} as never, []).definitions();
            for (const definition of toolDefinitions) {
                expect(pageResponse.text).toContain(definition.name);
            }

            // signed-in browser user can download the skills archive directly from /llm-tools/skills.tar.gz.
            const browserArchive: request.Response = await browser
                .get("/llm-tools/skills.tar.gz")
                .buffer(true)
                .parse(binaryParser)
                .expect(200);
            expect((browserArchive.body as Buffer).equals(archiveBytes)).toBe(true);
        }
        finally {
            await fs.rm(
                tempRoot,
                {
                    recursive: true,
                    force: true,
                },
            );
        }
    }, TEST_TIMEOUT_MS);
});
