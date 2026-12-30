// this loads and formats the PackRat server's own build version, git commit hash, and UTC build timestamp written into
// dist/build-info.json during CI or release packaging, falling back to <package.json version>-dev in local runs.

import * as fs from "node:fs";
import * as path from "node:path";
import * as z from "zod";
import {Validation} from "@/core/validation/validation";

// non-empty trimmed text field shared by server version metadata schemas.
const nonEmptyTextSchema: z.ZodString = z.string().trim().min(1);
// optional build metadata string that is null in unstamped development builds.
const nullableTextSchema: z.ZodNullable<z.ZodString> = nonEmptyTextSchema.nullable();

// =====================================================================================================================
// wire shape of dist/build-info.json written at image or release build time; distinct from modules/artifacts/build-info.
export const ServerVersionJsonSchema = z.object({
    version: nonEmptyTextSchema,
    commit: nullableTextSchema,
    builtAt: nullableTextSchema,
});

export type ServerVersionJsonType = z.infer<typeof ServerVersionJsonSchema>;

// =====================================================================================================================
// minimal subset of server/package.json read when no stamped build-info.json file is present.
const PackageVersionJsonSchema = z.object({
    version: nonEmptyTextSchema,
});

type PackageVersionJsonType = z.infer<typeof PackageVersionJsonSchema>;

// =====================================================================================================================
// immutable server version metadata exposed by GET /health and rendered in the browser brand header.
export class ServerVersion {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // read dist/build-info.json or build-info.json when present; otherwise fall back to <package.json version>-dev.
    static load(buildInfoPath?: string, packageJsonPath?: string): ServerVersion {
        let result: ServerVersion;
        const packageRoot: string = path.resolve(__dirname, "..", "..");
        const defaultDistBuildInfoPath: string = path.resolve(packageRoot, "dist", "build-info.json");
        const defaultRootBuildInfoPath: string = path.resolve(packageRoot, "build-info.json");
        let resolvedBuildInfoPath: string;
        if (buildInfoPath !== undefined) {
            resolvedBuildInfoPath = buildInfoPath;
        }
        else if (fs.existsSync(defaultDistBuildInfoPath)) {
            resolvedBuildInfoPath = defaultDistBuildInfoPath;
        }
        else {
            resolvedBuildInfoPath = defaultRootBuildInfoPath;
        }
        const resolvedPackageJsonPath: string = packageJsonPath ?? path.resolve(packageRoot, "package.json");
        if (fs.existsSync(resolvedBuildInfoPath)) {
            result = ServerVersion.readStampedFile(resolvedBuildInfoPath);
        }
        else {
            result = ServerVersion.readDevelopmentFallback(resolvedPackageJsonPath);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse and validate a stamped dist/build-info.json file.
    private static readStampedFile(filePath: string): ServerVersion {
        const rawText: string = fs.readFileSync(filePath, "utf8");
        let parsedJson: unknown;
        try {
            parsedJson = JSON.parse(rawText);
        }
        catch {
            throw new Error(`invalid_server_version_json: ${filePath}`);
        }
        const validated: ServerVersionJsonType = Validation.parse(
            ServerVersionJsonSchema,
            parsedJson,
            `invalid_server_version: ${filePath}`,
        );
        const result: ServerVersion = new ServerVersion(validated.version, validated.commit, validated.builtAt);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // construct the local development fallback version from server/package.json.
    private static readDevelopmentFallback(packageJsonPath: string): ServerVersion {
        let baseVersion: string = "0.0.0";
        if (fs.existsSync(packageJsonPath)) {
            const rawText: string = fs.readFileSync(packageJsonPath, "utf8");
            const parsedJson: unknown = JSON.parse(rawText);
            const validated: PackageVersionJsonType = Validation.parse(
                PackageVersionJsonSchema,
                parsedJson,
                `invalid_package_json: ${packageJsonPath}`,
            );
            baseVersion = validated.version;
        }
        const result: ServerVersion = new ServerVersion(`${baseVersion}-dev`, null, null);
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // build version string, such as 0.1.0-142-d6f9c1d or 0.1.0-dev.
    readonly version: string;
    // git commit SHA recorded at build time, or null in unstamped local runs.
    readonly commit: string | null;
    // ISO-8601 UTC timestamp recorded at build time, or null in unstamped local runs.
    readonly builtAt: string | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(version: string, commit: string | null, builtAt: string | null) {
        this.version = version;
        this.commit = commit;
        this.builtAt = builtAt;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // 7-character short git commit SHA for compact JSON and UI display, or null when no commit was stamped.
    shortCommit(): string | null {
        const result: string | null = this.commit !== null ? this.commit.slice(0, 7) : null;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // v-prefixed version label shown under the PackRat brand title.
    displayVersion(): string {
        const result: string = this.version.startsWith("v") ? this.version : `v${this.version}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // hover tooltip text showing the commit hash and build timestamp for the brand version subtitle.
    tooltipText(): string {
        const parts: string[] = [];
        if (this.commit !== null) {
            parts.push(`Commit ${this.commit}`);
        }
        if (this.builtAt !== null) {
            parts.push(`Built ${this.builtAt}`);
        }
        const result: string = parts.length > 0 ? parts.join(" · ") : "Local development build";
        return result;
    }
}
