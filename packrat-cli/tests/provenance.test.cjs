// tests `packrat provenance set`, `--github-env` auto-detection, and `--build-url` / `--build-label` flags on
// `packrat transaction start` and `packrat transaction update-metadata`.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fixtures = require("./support/cli-fixture.cjs");

const GITHUB_CI_ENV = {
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "quantgebra/packrat",
    GITHUB_SHA: "96a97eb0123456789abcdef0123456789abcdef0",
    GITHUB_RUN_ID: "123456789",
    GITHUB_WORKFLOW: "Verify and Publish",
    GITHUB_RUN_NUMBER: "69",
};

test("provenance set detects GitHub Actions env vars and allows explicit flag overrides", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    const digest = `sha256:${"c".repeat(64)}`;
    await fixture.listen((request, response) => {
        assert.equal(request.method, "PUT");
        assert.equal(request.url, "/api/provenance");
        const payload = JSON.parse(request.body.toString("utf8"));
        fixtures.CliFixture.reply(response, 200, {
            status: "recorded",
            format: payload.format,
            mountPath: "/oci/main",
            packageName: payload.packageName,
            version: payload.version,
            digest,
            source: {
                githubRepo: payload.githubRepo,
                githubCommit: payload.githubCommit,
                buildUrl: payload.buildUrl,
                buildLabel: payload.buildLabel,
            },
        });
    });

    const readable = await fixture.run(
        [
            "provenance",
            "set",
            "--format",
            "oci",
            "--package",
            "platform/packrat",
            "--version",
            "0.1.0-69-96a97eb",
            "--github-env",
        ],
        {env: GITHUB_CI_ENV},
    );
    assert.equal(readable.code, 0, readable.stderr);
    assert.match(readable.stdout, /Recorded provenance for \/oci\/main platform\/packrat@0\.1\.0-69-96a97eb/);
    assert.match(readable.stdout, new RegExp(`Digest: ${digest}`));
    assert.match(readable.stdout, /Source: https:\/\/github\.com\/quantgebra\/packrat/);
    assert.match(readable.stdout, /Commit: 96a97eb0123456789abcdef0123456789abcdef0/);
    assert.match(
        readable.stdout,
        /Build: Verify and Publish #69 \(https:\/\/github\.com\/quantgebra\/packrat\/actions\/runs\/123456789\)/,
    );

    const jsonOverride = await fixture.run(
        [
            "provenance",
            "set",
            "--format",
            "oci",
            "--package",
            "platform/packrat",
            "--version",
            "0.1.0-69-96a97eb",
            "--github-env",
            "--build-label",
            "Custom Container Build #69",
            "--json",
        ],
        {env: GITHUB_CI_ENV},
    );
    assert.equal(jsonOverride.code, 0, jsonOverride.stderr);
    const parsed = JSON.parse(jsonOverride.stdout);
    assert.equal(parsed.source.buildLabel, "Custom Container Build #69");
    assert.equal(parsed.source.buildUrl, "https://github.com/quantgebra/packrat/actions/runs/123456789");
});

test("transaction start and update-metadata support --github-env and --build-url", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    let currentReport;
    await fixture.listen((request, response) => {
        const body = JSON.parse(request.body.toString("utf8"));
        if (request.method === "POST" && request.url === "/transactions") {
            currentReport = fixtures.CliFixture.report(fixture.base, {source: body});
            fixtures.CliFixture.reply(response, 201, currentReport);
        }
        else if (request.method === "PATCH") {
            currentReport = {
                ...currentReport,
                source: {...currentReport.source, ...body},
            };
            fixtures.CliFixture.reply(response, 200, currentReport);
        }
        else {
            fixtures.CliFixture.reply(response, 404, {error: "unexpected_request"});
        }
    });

    const started = await fixture.run(["transaction", "start", "--github-env", "--json"], {env: GITHUB_CI_ENV});
    assert.equal(started.code, 0, started.stderr);
    const startedReport = JSON.parse(started.stdout);
    assert.deepEqual(startedReport.source, {
        githubRepo: "https://github.com/quantgebra/packrat",
        githubCommit: "96a97eb0123456789abcdef0123456789abcdef0",
        buildUrl: "https://github.com/quantgebra/packrat/actions/runs/123456789",
        buildLabel: "Verify and Publish #69",
    });

    const updated = await fixture.run([
        "transaction",
        "update-metadata",
        startedReport.id,
        "--build-url",
        "https://ci.quantelligent.ai/builds/42",
        "--build-label",
        "Release Pipeline #42",
    ]);
    assert.equal(updated.code, 0, updated.stderr);
    assert.match(updated.stdout, /Build: Release Pipeline #42 \(https:\/\/ci\.quantelligent\.ai\/builds\/42\)/);
});

test("provenance validation fails locally before sending requests and explains 409 provenance_already_set", async (t) => {
    const fixture = new fixtures.CliFixture();
    t.after(() => fixture.close());
    await fixture.listen((_request, response) => {
        fixtures.CliFixture.reply(response, 409, {error: "provenance_already_set"});
    });

    const emptyGithubEnv = {
        GITHUB_SERVER_URL: "",
        GITHUB_REPOSITORY: "",
        GITHUB_SHA: "",
        GITHUB_RUN_ID: "",
        GITHUB_WORKFLOW: "",
        GITHUB_RUN_NUMBER: "",
    };

    for (const args of [
        ["provenance", "set", "--format", "npm", "--package", "demo", "--version", "1.0.0"],
        ["provenance", "set", "--format", "npm", "--package", "demo", "--version", "1.0.0", "--github-env"],
        [
            "provenance",
            "set",
            "--format",
            "npm",
            "--package",
            "demo",
            "--version",
            "1.0.0",
            "--build-url",
            "http://insecure.example/run/1",
        ],
        [
            "provenance",
            "set",
            "--format",
            "npm",
            "--package",
            "demo",
            "--version",
            "1.0.0",
            "--build-url",
            "https://user:secret@ci.example/run/1",
        ],
        ["transaction", "start", "--github-env"],
        ["transaction", "update-metadata", crypto.randomUUID(), "--build-url", "http://insecure.example/run/1"],
    ]) {
        const result = await fixture.run(args, {env: emptyGithubEnv});
        assert.equal(result.code, 2, `Expected exit 2 for ${args.join(" ")}, got ${result.code}: ${result.stderr}`);
    }
    assert.equal(fixture.requests.length, 0);

    const conflict = await fixture.run([
        "provenance",
        "set",
        "--format",
        "npm",
        "--package",
        "demo",
        "--version",
        "1.0.0",
        "--github-commit",
        "12345678",
    ]);
    assert.equal(conflict.code, 5);
    assert.match(conflict.stderr, /provenance_already_set/);
    assert.match(conflict.stderr, /administrator/);
});
