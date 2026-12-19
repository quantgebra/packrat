// this keeps the settings for one server in one place: it checks the values it is given and resolves their defaults.
// It never reads the environment; the program does that (server-environment.ts) and hands it the values.

import * as z from "zod";
import {Validation} from "@/core/validation/validation";

import * as path from "node:path";
import {ServerVersion} from "@/server/server-version";
import * as moduleRegistry from "@/server/module-registry";
import type {ModuleConfigEntry} from "@/server/module-registry";

// how Express trusts X-Forwarded-* headers from reverse proxies: false (never), true, a hop count, or subnet names/CIDRs.
export type TrustProxySetting = boolean | number | string;

// =====================================================================================================================
// the always-on server settings, as supplied by the caller.
export type CoreConfigInput = {
    // TCP port the HTTP listener binds to; defaults to 3000.
    port?: number;
    // address the HTTP listener binds to; null or absent binds all interfaces.
    host?: string | null;
    // how Express trusts X-Forwarded-* headers from reverse proxies; defaults to false.
    trustProxy?: TrustProxySetting;
    // whether static files are served with caching headers; defaults to true.
    isStaticCacheEnabled?: boolean;
    // delay between background cleanup runs, in milliseconds; zero disables the timer.
    cleanupIntervalMs: number;
    // the postgres:// URL of a Postgres database, or null to use SQLite under the data root.
    databaseUrl: string | null;
    // whether the test-only sign-in operation is allowed (programmatic test configuration only).
    isTestLoginEnabled?: boolean;
    // whether session cookies omit the Secure attribute for local plain-HTTP use; defaults to false.
    isInsecureHttpAllowed?: boolean;
    // directory containing the HTML, JavaScript, CSS, and images served to browsers.
    publicPath: string;
    // directory containing the Mustache templates for server-rendered pages; defaults to the package's ui/views/.
    viewsRoot?: string;
    // directory containing the Markdown guides served to browsers; defaults to the package's docs/.
    docsRoot?: string;
    // directory containing the shipped agent skill folders; defaults to @quantgebra/packrat-skills/skills/.
    skillsRoot?: string;
    // root directory for server data: upload staging and the default base for module storage roots.
    dataRoot?: string;
    // server build version metadata; defaults to ServerVersion.load() when omitted.
    serverVersion?: ServerVersion;
};

// =====================================================================================================================
// the always-on server settings after checking and default resolution.
export type CoreConfig = {
    // TCP port the HTTP listener binds to.
    port: number;
    // address the HTTP listener binds to, or null for all interfaces.
    host: string | null;
    // how Express trusts X-Forwarded-* headers from reverse proxies.
    trustProxy: TrustProxySetting;
    // whether static files are served with caching headers.
    isStaticCacheEnabled: boolean;
    // delay between background cleanup runs, in milliseconds; zero disables the timer.
    cleanupIntervalMs: number;
    // the postgres:// URL of a Postgres database, or null to use SQLite under the data root.
    databaseUrl: string | null;
    // whether the test-only sign-in operation is allowed.
    isTestLoginEnabled: boolean;
    // whether session cookies omit the Secure attribute for local plain-HTTP use.
    isInsecureHttpAllowed: boolean;
    // directory containing the HTML, JavaScript, CSS, and images served to browsers.
    publicPath: string;
    // directory containing the Mustache templates for server-rendered pages.
    viewsRoot: string;
    // directory containing the Markdown guides served to browsers.
    docsRoot: string;
    // directory containing the shipped agent skill folders.
    skillsRoot: string;
    // root directory for server data: upload staging and the default base for module storage roots.
    dataRoot: string;
    // server build version metadata served by /health and rendered in the browser UI.
    serverVersion: ServerVersion;
};

// =====================================================================================================================
// these are the named inputs for the server config operation.
export type ServerConfigInput = {
    // always-on core services and server-wide settings.
    core: CoreConfigInput;
    // optional programmatic module subset keyed by module name; when omitted, every registered module is enabled.
    modules?: Record<string, unknown>;
};

// =====================================================================================================================
// this keeps the settings for one server in one place.
export class ServerConfig {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // valid Express trust-proxy setting variants: boolean, non-negative hop count, or non-control subnet/CIDR string.
    private static readonly trustProxyBooleanSchema: z.ZodBoolean = z.boolean();
    private static readonly trustProxyHopCountSchema: z.ZodNumber = z.number().int().nonnegative();
    private static readonly trustProxyTextSchema: z.ZodString = z.string().min(1).regex(/^[^\u0000-\u001f\u007f]+$/);
    private static readonly trustProxySchema: z.ZodType<TrustProxySetting> = z.union([
        ServerConfig.trustProxyBooleanSchema,
        ServerConfig.trustProxyHopCountSchema,
        ServerConfig.trustProxyTextSchema,
    ]);

    // -----------------------------------------------------------------------------------------------------------------
    // resolve the default skills directory from the @quantgebra/packrat-skills workspace dependency.
    private static defaultSkillsRoot(): string {
        const packageManifestPath: string = require.resolve("@quantgebra/packrat-skills/package.json");
        const result: string = path.join(path.dirname(packageManifestPath), "skills");
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the always-on core services and server-wide settings.
    readonly core: CoreConfig;
    // the enabled module configuration entries.
    readonly moduleConfigs: ModuleConfigEntry[];

    // -----------------------------------------------------------------------------------------------------------------
    // check required settings, resolve paths, and collect the enabled module entries for the registry factories.
    constructor(options: ServerConfigInput) {
        const port: number = options.core.port ?? 3000;
        const portSchema: z.ZodNumber = z.number().int().min(1).max(65535);
        Validation.parse(portSchema, port, "invalid_port");
        const trustProxy: TrustProxySetting = options.core.trustProxy ?? false;
        Validation.parse(ServerConfig.trustProxySchema, trustProxy, "invalid_trust_proxy");
        Validation.parse(z.number().nonnegative(), options.core.cleanupIntervalMs, "invalid_cleanup_interval");
        const dataRoot: string = path.resolve(options.core.dataRoot || path.resolve(__dirname, "..", ".."));
        this.core = {
            port,
            host: options.core.host ?? null,
            trustProxy,
            isStaticCacheEnabled: options.core.isStaticCacheEnabled ?? true,
            cleanupIntervalMs: options.core.cleanupIntervalMs,
            databaseUrl: options.core.databaseUrl,
            isTestLoginEnabled: options.core.isTestLoginEnabled ?? false,
            isInsecureHttpAllowed: options.core.isInsecureHttpAllowed ?? false,
            publicPath: path.resolve(options.core.publicPath),
            viewsRoot: path.resolve(options.core.viewsRoot ?? path.resolve(__dirname, "..", "..", "ui", "views")),
            docsRoot: path.resolve(options.core.docsRoot ?? path.resolve(__dirname, "..", "..", "docs")),
            skillsRoot: path.resolve(options.core.skillsRoot ?? ServerConfig.defaultSkillsRoot()),
            dataRoot,
            serverVersion: options.core.serverVersion ?? ServerVersion.load(),
        };
        if (options.modules !== undefined) {
            this.moduleConfigs = moduleRegistry.moduleConfigsFromOptions(options.modules);
        }
        else {
            this.moduleConfigs = moduleRegistry.defaultModuleConfigs();
        }
    }
}
