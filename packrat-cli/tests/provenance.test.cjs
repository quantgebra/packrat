// tests `--github-env` auto-detection, `--build-url` / `--build-label`, and `--dependencies-file` on
// `packrat transaction start` and `packrat transaction update-metadata`, plus confirms `packrat provenance` is gone.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const fixtures = require("./support/cli-fixture.cjs");

const GITHUB_CI_ENV = {
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "quantgebra/packrat",
    GITHUB_SHA: "96a97eb0123456789abcdef0123456789abcdef0",
    GITHUB_RUN_ID: "123456789",
    GITHUB_WORKFLOW: "Verify and Publish",
    GITHUB_RUN_NUMBER: "69",
};

test("removed provenance subcommand fails locally without making network requests", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    await fixture.listen((_request, response) => {
        fixtures.CliFixture.reply(response, 500, {error: "should_not_be_called"});
    });

    const result = await fixture.run([
        "provenance",
        "set",
        "--format",
        "oci",
        "--package",
        "platform/packrat",
        "--github-env",
    ]);
    assert.notEqual(result.code, 0);
    assert.equal(fixture.requests.length, 0);
});

test("transaction start, update-metadata, and status --field dependencies support --github-env and --dependencies-file", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    let currentReport;
    await fixture.listen((request, response) => {
        if (request.method === "POST" && request.url === "/transactions") {
            const body = JSON.parse(request.body.toString("utf8"));
            const {dependencies, ...source} = body;
            currentReport = fixtures.CliFixture.report(fixture.base, {
                source,
                dependencies: dependencies ?? [],
            });
            fixtures.CliFixture.reply(response, 201, currentReport);
        }
        else if (request.method === "PATCH") {
            const body = JSON.parse(request.body.toString("utf8"));
            const {dependencies, ...sourcePatch} = body;
            currentReport = {
                ...currentReport,
                source: {...currentReport.source, ...sourcePatch},
                dependencies: dependencies ?? currentReport.dependencies ?? [],
            };
            fixtures.CliFixture.reply(response, 200, currentReport);
        }
        else if (request.method === "GET") {
            fixtures.CliFixture.reply(response, 200, currentReport);
        }
        else {
            fixtures.CliFixture.reply(response, 404, {error: "unexpected_request"});
        }
    });

    const initialDepsFile = path.join(fixture.root, "initial-deps.json");
    const initialBundles = [
        {
            format: "npm",
            packageName: "@quantgebra/workdog-core",
            version: "0.2.0",
            dependencies: [
                {
                    ecosystem: "npm",
                    name: "zod",
                    version: "3.23.8",
                    isDirect: true,
                    integrity: "sha512-abc==",
                },
            ],
        },
    ];
    await fs.writeFile(initialDepsFile, JSON.stringify(initialBundles, null, 2));

    const started = await fixture.run(
        ["transaction", "start", "--github-env", "--dependencies-file", initialDepsFile, "--json"],
        {env: GITHUB_CI_ENV},
    );
    assert.equal(started.code, 0, started.stderr);
    const startedReport = JSON.parse(started.stdout);
    assert.deepEqual(startedReport.source, {
        githubRepo: "https://github.com/quantgebra/packrat",
        githubCommit: "96a97eb0123456789abcdef0123456789abcdef0",
        buildUrl: "https://github.com/quantgebra/packrat/actions/runs/123456789",
        buildLabel: "Verify and Publish #69",
    });
    assert.equal(startedReport.dependencies.length, 1);
    assert.equal(startedReport.dependencies[0].packageName, "@quantgebra/workdog-core");

    const updatedDepsFile = path.join(fixture.root, "updated-deps.json");
    await fs.writeFile(
        updatedDepsFile,
        JSON.stringify({
            dependencies: [
                {
                    format: "oci",
                    packageName: "platform/pacedog",
                    version: "0.2.0",
                    dependencies: [
                        {
                            ecosystem: "npm",
                            name: "@quantgebra/workdog-core",
                            version: "0.2.0",
                            isDirect: true,
                        },
                    ],
                },
            ],
        }),
    );

    const updated = await fixture.run([
        "transaction",
        "update-metadata",
        startedReport.id,
        "--build-url",
        "https://ci.quantelligent.ai/builds/42",
        "--build-label",
        "Release Pipeline #42",
        "--dependencies-file",
        updatedDepsFile,
    ]);
    assert.equal(updated.code, 0, updated.stderr);
    assert.match(updated.stdout, /Build: Release Pipeline #42 \(https:\/\/ci\.quantelligent\.ai\/builds\/42\)/);
    assert.match(updated.stdout, /Dependency bundles: 1/);

    const depsField = await fixture.run([
        "transaction",
        "status",
        startedReport.id,
        "--field",
        "dependencies",
    ]);
    assert.equal(depsField.code, 0, depsField.stderr);
    const parsedField = JSON.parse(depsField.stdout);
    assert.equal(parsedField.length, 1);
    assert.equal(parsedField[0].packageName, "platform/pacedog");
});

test("metadata and dependencies-file validation fails locally before sending requests", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    await fixture.listen((_request, response) => {
        fixtures.CliFixture.reply(response, 500, {error: "should_not_be_called"});
    });

    const badJsonFile = path.join(fixture.root, "bad.json");
    await fs.writeFile(badJsonFile, "{not-valid-json");

    const badSchemaFile = path.join(fixture.root, "bad-schema.json");
    await fs.writeFile(
        badSchemaFile,
        JSON.stringify([{format: "unknown-format", packageName: "demo", version: "1.0.0", dependencies: []}]),
    );

    const emptyGithubEnv = {
        GITHUB_SERVER_URL: "",
        GITHUB_REPOSITORY: "",
        GITHUB_SHA: "",
        GITHUB_RUN_ID: "",
        GITHUB_WORKFLOW: "",
        GITHUB_RUN_NUMBER: "",
    };

    for (const args of [
        ["transaction", "start", "--github-env"],
        ["transaction", "start", "--dependencies-file", path.join(fixture.root, "missing.json")],
        ["transaction", "start", "--dependencies-file", badJsonFile],
        ["transaction", "start", "--dependencies-file", badSchemaFile],
        ["transaction", "update-metadata", crypto.randomUUID()],
        ["transaction", "update-metadata", crypto.randomUUID(), "--build-url", "http://insecure.example/run/1"],
        ["transaction", "update-metadata", crypto.randomUUID(), "--build-url", "https://user:secret@ci.example/run/1"],
        ["transaction", "update-metadata", crypto.randomUUID(), "--dependencies-file", badSchemaFile],
    ]) {
        const result = await fixture.run(args, {env: emptyGithubEnv});
        assert.equal(result.code, 2, `Expected exit 2 for ${args.join(" ")}, got ${result.code}: ${result.stderr}`);
    }
    assert.equal(fixture.requests.length, 0);
});
