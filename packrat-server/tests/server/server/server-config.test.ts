// this file checks server configuration behavior: default activation of all registered modules, programmatic module
// subsets, environment variable resolution, and module factory validation.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {afterAll, afterEach, beforeEach, describe, expect, it} from "vitest";
import {CatalogReader} from "@/core/catalog/catalog-reader";
import {BlobStore} from "@/core/storage/blobs/blob-store";
import {TestDatabase} from "@/tests/support/test-database";
import {CoreConfigInput, ServerConfig} from "@/server/server-config";
import * as registryModule from "@/server/module-registry";
import type {ModuleConfigEntry} from "@/server/module-registry";
import type {PackRatModule, ModuleBootSettings} from "@/core/packrat-module";
import * as mavenModule from "@/modules/maven/maven-module";
import type {MavenModule} from "@/modules/maven/maven-module";
import * as nugetModule from "@/modules/nuget/nuget-module";
import {NugetModule} from "@/modules/nuget/nuget-module";
import * as npmModule from "@/modules/npm/npm-module";
import type {NpmModule} from "@/modules/npm/npm-module";
import * as pypiModule from "@/modules/pypi/pypi-module";
import type {PypiModule} from "@/modules/pypi/pypi-module";
import * as artifactsModule from "@/modules/artifacts/artifacts-module";
import type {ArtifactsModule} from "@/modules/artifacts/artifacts-module";
import * as ociModule from "@/modules/oci/oci-module";
import type {OciModule} from "@/modules/oci/oci-module";
import {ServerEnvironment} from "@/server-environment";

// temporary test folder removed after each test finishes.
let root: string;
// the database behind the catalog the modules are given; nothing connects to it.
const testDatabase: TestDatabase = new TestDatabase();
afterAll(async () => {await testDatabase.close();});
// environment names saved before each test and restored afterwards.
const MANAGED_ENVIRONMENT_VARIABLE_NAMES: string[] = [
    "PORT",
    "HOST",
    "PACKRAT_TRUST_PROXY",
    "DATABASE_URL",
    "PACKRAT_DATA_ROOT",
    "STATIC_CACHE",
    "PACKRAT_ALLOW_INSECURE_HTTP",
    "NODE_ENV",
];
// the managed environment values captured before each test.
let originalEnv: Map<string, string | undefined>;

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "packrat-config-"));
    originalEnv = new Map();
    for (const name of MANAGED_ENVIRONMENT_VARIABLE_NAMES) {
        originalEnv.set(name, process.env[name]);
    }
});

afterEach(async () => {
    for (const name of MANAGED_ENVIRONMENT_VARIABLE_NAMES) {
        restoreEnv(name, originalEnv.get(name));
    }
    await fs.rm(root, {recursive: true, force: true});
});

// =====================================================================================================================
// put one process setting back the way the test found it.
function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    }
    else {
        process.env[name] = value;
    }
}

// =====================================================================================================================
// the smallest valid core section for direct construction.
function coreOptions(): CoreConfigInput {
    const result: CoreConfigInput = {
        cleanupIntervalMs: 0,
        databaseUrl: null,
        publicPath: path.join(root, "public"),
        dataRoot: root,
    };
    return result;
}

// =====================================================================================================================
// the factory context used when exercising a module factory directly.
function factoryContext(): ModuleBootSettings {
    const result: ModuleBootSettings = {
        source: "<test>",
        dataRoot: root,
        catalogReader: new CatalogReader(new BlobStore(path.join(root, "blobs"))),
    };
    return result;
}

// =====================================================================================================================
// the names of the module config entries a config resolved.
function moduleNames(serverConfig: ServerConfig): string[] {
    const result: string[] = serverConfig.moduleConfigs.map((entry) => entry.name);
    return result;
}

describe("server configuration", () => {
    it("enables every registered module by default when no modules option is supplied", () => {
        const serverConfig: ServerConfig = new ServerConfig({core: coreOptions()});

        expect(moduleNames(serverConfig)).toEqual(["maven", "nuget", "npm", "pypi", "artifacts", "oci"]);
        expect(serverConfig.moduleConfigs[0].source).toBe("<default>");
    });

    it("enables every registered module by default from ServerEnvironment", () => {
        const serverConfig: ServerConfig = ServerEnvironment.serverConfig(process.env);

        expect(moduleNames(serverConfig)).toEqual(["maven", "nuget", "npm", "pypi", "artifacts", "oci"]);
    });

    it("accepts a programmatic modules map with <programmatic> as its source", () => {
        const serverConfig: ServerConfig = new ServerConfig({
            core: coreOptions(),
            modules: {
                maven: {},
                pypi: {},
            },
        });

        expect(moduleNames(serverConfig)).toEqual(["maven", "pypi"]);
        expect(serverConfig.moduleConfigs[0].source).toBe("<programmatic>");
    });

    it("rejects an unknown name in a programmatic modules map", () => {
        expect(() => new ServerConfig({
            core: coreOptions(),
            modules: {
                what: {},
            },
        })).toThrow("unknown_module: what in <programmatic>");
    });

    it("reads port, host, database, data root, and cache settings from the environment without enabling test login", () => {
        process.env.PORT = "4321";
        process.env.HOST = "127.0.0.1";
        process.env.PACKRAT_TRUST_PROXY = "1";
        process.env.DATABASE_URL = "postgres://packrat:packrat@127.0.0.1:5432/packrat";
        process.env.PACKRAT_DATA_ROOT = path.join(root, "data");
        process.env.STATIC_CACHE = "0";
        process.env.PACKRAT_ALLOW_INSECURE_HTTP = "true";
        process.env.NODE_ENV = "production";
        process.env.TEST_LOGIN_ENABLED = "yes";

        let serverConfig: ServerConfig;
        try {
            serverConfig = ServerEnvironment.serverConfig(process.env);
        }
        finally {
            delete process.env.TEST_LOGIN_ENABLED;
        }

        expect(serverConfig.core.port).toBe(4321);
        expect(serverConfig.core.host).toBe("127.0.0.1");
        expect(serverConfig.core.trustProxy).toBe(1);
        expect(serverConfig.core.databaseUrl).toBe("postgres://packrat:packrat@127.0.0.1:5432/packrat");
        expect(serverConfig.core.dataRoot).toBe(path.join(root, "data"));
        expect(serverConfig.core.isStaticCacheEnabled).toBe(false);
        expect(serverConfig.core.isInsecureHttpAllowed).toBe(true);
        expect(serverConfig.core.cleanupIntervalMs).toBe(60 * 60 * 1000);
        expect(serverConfig.core.isTestLoginEnabled).toBe(false);
    });

    it("rejects an out-of-range or non-numeric PORT value", () => {
        process.env.PORT = "not-a-port";
        expect(() => ServerEnvironment.serverConfig(process.env)).toThrow("invalid_port");

        process.env.PORT = "70000";
        expect(() => ServerEnvironment.serverConfig(process.env)).toThrow("invalid_port");
    });

    it("defaults port, static caching, and the bind address to the safe values", () => {
        const serverConfig: ServerConfig = new ServerConfig({
            core: coreOptions(),
            modules: {},
        });

        expect(serverConfig.core.port).toBe(3000);
        expect(serverConfig.core.isStaticCacheEnabled).toBe(true);
        expect(serverConfig.core.host).toBeNull();
        expect(serverConfig.core.trustProxy).toBe(false);
        expect(serverConfig.core.isTestLoginEnabled).toBe(false);
        expect(serverConfig.core.isInsecureHttpAllowed).toBe(false);
    });

    it("parses PACKRAT_TRUST_PROXY booleans, hop counts, and CIDR lists and rejects control characters", () => {
        process.env.PACKRAT_TRUST_PROXY = "false";
        expect(ServerEnvironment.serverConfig(process.env).core.trustProxy).toBe(false);

        process.env.PACKRAT_TRUST_PROXY = "0";
        expect(ServerEnvironment.serverConfig(process.env).core.trustProxy).toBe(false);

        process.env.PACKRAT_TRUST_PROXY = "true";
        expect(ServerEnvironment.serverConfig(process.env).core.trustProxy).toBe(true);

        process.env.PACKRAT_TRUST_PROXY = "2";
        expect(ServerEnvironment.serverConfig(process.env).core.trustProxy).toBe(2);

        process.env.PACKRAT_TRUST_PROXY = "loopback, 172.16.0.0/12";
        expect(ServerEnvironment.serverConfig(process.env).core.trustProxy).toBe("loopback, 172.16.0.0/12");

        process.env.PACKRAT_TRUST_PROXY = "1\nbad";
        expect(() => ServerEnvironment.serverConfig(process.env)).toThrow("invalid_trust_proxy");
    });
});

describe("module factories", () => {
    it("names the source when a module config body fails schema validation", () => {
        expect(() => mavenModule.createMavenModule({packagesRoot: 42}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => nugetModule.createNugetModule("nope", factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => npmModule.createNpmModule({packagesRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => artifactsModule.createArtifactsModule({dataRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => pypiModule.createPypiModule({packagesRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => nugetModule.createNugetModule({packagesRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => mavenModule.createMavenModule({packagesRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
        expect(() => ociModule.createOciModule({storageRoot: root}, factoryContext())).toThrow("invalid_module_config: <test>");
    });

    it("builds every module from an empty config body", () => {
        const context: ModuleBootSettings = factoryContext();

        const maven: MavenModule = mavenModule.createMavenModule({}, context);
        const nuget: NugetModule = nugetModule.createNugetModule({}, context);
        const npm: NpmModule = npmModule.createNpmModule({}, context);
        const pypi: PypiModule = pypiModule.createPypiModule({}, context);
        const artifacts: ArtifactsModule = artifactsModule.createArtifactsModule({}, context);
        const oci: OciModule = ociModule.createOciModule({}, context);

        expect(maven.publishers.map((publisher) => publisher.moduleName)).toEqual(["maven"]);
        expect(nuget.publishers.map((publisher) => publisher.moduleName)).toEqual(["nuget"]);
        expect(npm.publishers.map((publisher) => publisher.moduleName)).toEqual(["npm"]);
        expect(pypi.publishers.map((publisher) => publisher.moduleName)).toEqual(["pypi"]);
        expect(artifacts.publishers.map((publisher) => publisher.moduleName)).toEqual(["artifacts"]);
        expect(oci.publishers).toEqual([]);
        expect(oci.mounts().map((mount) => mount.path)).toEqual(["/oci/main"]);
        expect(ociModule.createOciModule({maxBlobBytes: 4096}, context).mounts().map((mount) => mount.path)).toEqual([
            "/oci/main",
        ]);
        expect(() => ociModule.createOciModule({maxBlobBytes: 0}, context)).toThrow("invalid_module_config: <test>");
    });

    it("builds a module from its config entry through the registry", () => {
        const entry: ModuleConfigEntry = {
            name: "nuget",
            source: "<test>",
            config: {},
        };
        const built: PackRatModule = registryModule.buildModule(entry, root, factoryContext().catalogReader);

        expect(built).toBeInstanceOf(NugetModule);
        if (built instanceof NugetModule) {
            expect(built.publishers.map((publisher) => publisher.moduleName)).toEqual(["nuget"]);
        }
    });
});
