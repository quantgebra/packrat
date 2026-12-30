// this test publishes real packages with the npm client, an unscoped one and a scoped one, using an upload key as the
// registry's _authToken, and two more together into one transaction, and installs them back into a project; a second
// publish of the same version is refused. It
// runs whenever npm is on the path, and nothing reaches any registry but the test server.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as childProcess from "node:child_process";
import * as util from "node:util";
import type {Server} from "node:http";
import type {AddressInfo} from "node:net";
import request from "supertest";
import {afterAll, expect, it} from "vitest";
import {TestServer} from "@/tests/support/test-server";
import * as testUtils from "@/tests/support/test-utils";
import * as uploadKeyFixture from "@/tests/support/upload-key-fixture";

// run a program and wait for it, failing with its output.
const execFile: (file: string, args: string[], options: childProcess.ExecFileOptions) => Promise<{stdout: string; stderr: string}> = util.promisify(childProcess.execFile);

// whether the npm client can be run here.
const isNpmAvailable: boolean = childProcess.spawnSync("npm", ["--version"]).status === 0;

afterAll(async () => {
    await testUtils.testDatabase.close();
});

// ---------------------------------------------------------------------------------------------------------------------
// run npm in a folder with only the test's configuration: its own user config, an empty global config and its own
// cache, so the user's npm settings and the public registry are never used.
async function npm(cwd: string, home: string, args: string[]): Promise<string> {
    const result: {stdout: string; stderr: string} = await execFile(
        "npm",
        [...args, "--no-audit", "--no-fund", "--no-update-notifier"],
        {
            cwd,
            env: {
                ...process.env,
                npm_config_userconfig: path.join(home, ".npmrc"),
                npm_config_globalconfig: path.join(home, "global-npmrc"),
                npm_config_cache: path.join(home, "cache"),
            },
        },
    );
    return result.stdout;
}

// ---------------------------------------------------------------------------------------------------------------------
// write a package with the given name and version that exports its own version.
async function writePackage(directory: string, name: string, version: string): Promise<void> {
    await fs.mkdir(directory, {recursive: true});
    await fs.writeFile(
        path.join(directory, "package.json"),
        JSON.stringify({
            name,
            version,
            main: "index.js",
        }),
    );
    await fs.writeFile(path.join(directory, "index.js"), `module.exports = ${JSON.stringify(version)};\n`);
}

it.skipIf(!isNpmAvailable)("publishes real npm packages and installs them back", async () => {
    const testServer: TestServer = await TestServer.create(testUtils.testDatabase);
    const uploadKey: string = await uploadKeyFixture.createUploadKey(testUtils.testDatabase);
    const listener: Server = await new Promise((resolve) => {
        const server: Server = testServer.app.listen(0, "127.0.0.1", () => {
            resolve(server);
        });
    });
    try {
        const address: AddressInfo = listener.address() as AddressInfo;
        const registry: string = `http://127.0.0.1:${address.port}/npm/main/`;
        const home: string = path.join(testServer.tempRoot, "npm-home");
        await fs.mkdir(home, {recursive: true});
        await fs.writeFile(path.join(home, "global-npmrc"), "");
        await fs.writeFile(
            path.join(home, ".npmrc"),
            [
                `registry=${registry}`,
                `@example:registry=${registry}`,
                `//127.0.0.1:${address.port}/npm/main/:_authToken=${uploadKey}`,
                "",
            ].join("\n"),
        );
        expect((await npm(home, home, ["whoami"])).trim()).toMatch(/^service:test-upload-[0-9a-f]{8}$/);

        const plain: string = path.join(testServer.tempRoot, "plain");
        const scoped: string = path.join(testServer.tempRoot, "scoped");
        await writePackage(plain, "native-demo", "1.0.0");
        await writePackage(scoped, "@example/native-demo", "2.0.0");

        // bare non-transactional publish against /npm/main/ is rejected with 405
        await expect(npm(plain, home, ["publish"])).rejects.toThrow(/405|transaction/i);

        // publish native-demo and @example/native-demo in a transaction
        const firstTxn: request.Response = await request(`http://127.0.0.1:${address.port}`)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(201);
        const firstRegistry: string = `${firstTxn.body.uploadUrl}/npm/main/`;
        const firstTokenKey: string = `${firstRegistry.replace(/^https?:/, "")}:_authToken`;
        await npm(plain, home, [
            "publish",
            "--registry",
            firstRegistry,
            `--@example:registry=${firstRegistry}`,
            `--${firstTokenKey}=${uploadKey}`,
        ]);
        await npm(scoped, home, [
            "publish",
            "--registry",
            firstRegistry,
            `--@example:registry=${firstRegistry}`,
            `--${firstTokenKey}=${uploadKey}`,
        ]);
        await request(`http://127.0.0.1:${address.port}`)
            .post(`/transactions/${firstTxn.body.id}/commit`)
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(200);

        // a second transaction trying to publish an already-published version is refused
        const dupeTxn: request.Response = await request(`http://127.0.0.1:${address.port}`)
            .post("/transactions")
            .set("Authorization", `Bearer ${uploadKey}`)
            .expect(201);
        const dupeRegistry: string = `${dupeTxn.body.uploadUrl}/npm/main/`;
        const dupeTokenKey: string = `${dupeRegistry.replace(/^https?:/, "")}:_authToken`;
        await expect(
            npm(plain, home, ["publish", "--registry", dupeRegistry, `--${dupeTokenKey}=${uploadKey}`]),
        ).rejects.toThrow(/cannot publish over the previously published version/);

        const consumer: string = path.join(testServer.tempRoot, "consumer");
        await fs.mkdir(consumer, {recursive: true});
        await fs.writeFile(
            path.join(consumer, "package.json"),
            JSON.stringify({
                name: "consumer",
                version: "0.0.0",
                private: true,
            }),
        );
        // a workspace's packages are published together: each npm publish into one transaction, then one commit.
        const opened: request.Response = await request(`http://127.0.0.1:${address.port}`).post("/transactions").set("Authorization", `Bearer ${uploadKey}`).expect(201);
        const together: string[] = [path.join(testServer.tempRoot, "together-a"), path.join(testServer.tempRoot, "together-b")];
        await writePackage(together[0], "together-a", "1.0.0");
        await writePackage(together[1], "@example/together-b", "1.0.0");
        for (const directory of together) {
            // npm sends a token only to the registry URL it is configured for, so the transaction's URL is given its own.
            const transactionRegistry: string = `${opened.body.uploadUrl}/npm/main/`;
            const tokenKey: string = `${transactionRegistry.replace(/^https?:/, "")}:_authToken`;
            await npm(directory, home, [
                "publish",
                "--registry",
                transactionRegistry,
                `--@example:registry=${transactionRegistry}`,
                `--${tokenKey}=${uploadKey}`,
            ]);
        }
        await request(`http://127.0.0.1:${address.port}`).post(`/transactions/${opened.body.id}/commit`).set("Authorization", `Bearer ${uploadKey}`).expect(200);

        await npm(consumer, home, ["install", "native-demo@1.0.0", "@example/native-demo", "together-a", "@example/together-b"]);
        const installedPlain: string = await fs.readFile(path.join(consumer, "node_modules", "native-demo", "index.js"), "utf8");
        const installedScoped: string = await fs.readFile(path.join(consumer, "node_modules", "@example", "native-demo", "index.js"), "utf8");
        expect(installedPlain).toContain("1.0.0");
        expect(installedScoped).toContain("2.0.0");
        await fs.access(path.join(consumer, "node_modules", "@example", "together-b", "index.js"));
    }
    finally {
        await new Promise<void>((resolve, reject) => {
            listener.close((error) => {
                if (error) {
                    reject(error);
                }
                else {
                    resolve();
                }
            });
        });
    }
}, 120000);
