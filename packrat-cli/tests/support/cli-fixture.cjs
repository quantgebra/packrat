// this runs the built CLI with temporary configuration and files. Tests never read or replace the developer's saved key.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");

// the fixture upload client key passed to CLI subprocesses; the real-server fixture replaces it with a key it generated.
const UPLOAD_KEY = `pr_${"ab".repeat(22)}`;

// =====================================================================================================================
class CliFixture {

    // send the same JSON content type as the real server.
    // -----------------------------------------------------------------------------------------------------------------
    static reply(response, status, body) {
        response.writeHead(status, {"Content-Type": "application/json"});
        response.end(JSON.stringify(body));
    }

    // test reports use the current shared contract, including fields older CLI versions discarded.
    // -----------------------------------------------------------------------------------------------------------------
    static report(base, changes = {}) {
        const id = changes.id || crypto.randomUUID();
        return {
            schema: "packrat.v1.transaction", id,
            ownerId: "key:00000000-0000-4000-8000-000000000001", actorLabel: "worker:upload-client", status: "open",
            createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
            source: {}, dependencies: [], files: [],
            uploadUrl: `${base}/transactions/${id}`, ...changes,
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    constructor() {
        this.root = fs.mkdtempSync(path.join(os.tmpdir(), "packrat-cli-test-"));
        this.base = null;
        this.listener = null;
        this.requests = [];
        this.uploadKey = UPLOAD_KEY;
    }

    // -----------------------------------------------------------------------------------------------------------------
    file(name, content) {
        const target = path.join(this.root, name);
        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.writeFileSync(target, content);
        return target;
    }

    // retain observed requests so tests can prove that upload never commits or cancels behind the caller's back.
    // -----------------------------------------------------------------------------------------------------------------
    async listen(handler) {
        this.listener = http.createServer(async (request, response) => {
            try {
                const chunks = [];
                for await (const chunk of request) {
                    chunks.push(chunk);
                }
                const body = Buffer.concat(chunks);
                const received = {method: request.method, url: request.url, headers: request.headers, body};
                this.requests.push(received);
                await handler(received, response);
            }
            catch (error) {
                CliFixture.reply(response, 500, {error: error.message});
            }
        });
        await new Promise((resolve, reject) => {
            this.listener.once("error", reject);
            this.listener.listen(0, "127.0.0.1", resolve);
        });
        this.base = `http://127.0.0.1:${this.listener.address().port}`;
    }

    // each subprocess has its own config directory and fake key. stdout remains separate from diagnostics.
    // -----------------------------------------------------------------------------------------------------------------
    async run(args, options = {}) {
        const command = [...args, ...(this.base && options.server !== false ? ["--server", this.base] : [])];
        return new Promise((resolve, reject) => {
            const child = childProcess.spawn(process.execPath, [path.resolve(__dirname, "../../dist/cli.js"), ...command], {
                cwd: options.cwd || this.root,
                env: {...process.env, PACKRAT_CONFIG_DIR: this.root, PACKRAT_API_KEY: this.uploadKey, PACKRAT_PROFILE: "", ...options.env},
                stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8").on("data", (text) => {
                stdout += text;
            });
            child.stderr.setEncoding("utf8").on("data", (text) => {
                stderr += text;
            });
            const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout || 30000);
            child.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.once("close", (code, signal) => {
                clearTimeout(timer);
                resolve({code, signal, stdout, stderr});
            });
            child.stdin.end(options.input || "");
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    async close() {
        if (this.listener) {
            await new Promise((resolve) => this.listener.close(resolve));
        }
        fs.rmSync(this.root, {recursive: true, force: true});
    }
}

module.exports = {CliFixture, UPLOAD_KEY};
