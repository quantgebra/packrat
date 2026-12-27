// this reads what a version's package.json declares about the package for people to read: its author, license, links,
// keywords and dependencies. A package.json may write these fields in several forms, or wrongly, so each is read
// leniently and a field that cannot be read is left out rather than failing the page.
import * as z from "zod";
import type {NpmManifest} from "@/modules/npm/npm-tarball";

// =====================================================================================================================
// one declared dependency: the package and the version range it accepts.
export type NpmDependency = {
    name: string;
    range: string;
};

// =====================================================================================================================
// the dependencies of one kind, such as peer dependencies.
export type NpmDependencyGroup = {
    // what kind of dependencies they are, such as "Dependencies".
    title: string;
    dependencies: NpmDependency[];
};

// =====================================================================================================================
// one kind of dependencies: the package.json field that lists them and the title they are shown under.
type NpmDependencyKind = {
    field: string;
    title: string;
};

// =====================================================================================================================
export class NpmPackageDetails {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // a field written either as a string or as an object holding it under one key, such as {"name": "..."}.
    private static readonly text: z.ZodType<string | null> = z.string().nullable().catch(null);
    private static readonly named: z.ZodType<{name?: unknown}> = z.looseObject({name: z.unknown()});
    private static readonly typed: z.ZodType<{type?: unknown}> = z.looseObject({type: z.unknown()});
    private static readonly located: z.ZodType<{url?: unknown}> = z.looseObject({url: z.unknown()});
    private static readonly keywords: z.ZodType<string[]> = z.array(z.string()).catch([]);
    private static readonly ranges: z.ZodType<Record<string, string>> = z.record(z.string(), z.string()).catch({});
    // the kinds of dependencies shown, in the order they are shown.
    private static readonly DEPENDENCY_KINDS: NpmDependencyKind[] = [
        {
            field: "dependencies",
            title: "Dependencies",
        },
        {
            field: "peerDependencies",
            title: "Peer dependencies",
        },
        {
            field: "optionalDependencies",
            title: "Optional dependencies",
        },
    ];

    // -----------------------------------------------------------------------------------------------------------------
    // read the details of a version's package.json.
    static from(manifest: NpmManifest): NpmPackageDetails {
        const fields: Map<string, unknown> = new Map(Object.entries(manifest));
        const groups: NpmDependencyGroup[] = [];
        for (const kind of NpmPackageDetails.DEPENDENCY_KINDS) {
            const ranges: Record<string, string> = NpmPackageDetails.ranges.parse(fields.get(kind.field) ?? {});
            const dependencies: NpmDependency[] = Object.entries(ranges).map(([name, range]) => ({
                name,
                range,
            }));
            if (dependencies.length > 0) {
                groups.push({
                    title: kind.title,
                    dependencies,
                });
            }
        }
        const homepageRaw: string | null = NpmPackageDetails.text.parse(fields.get("homepage") ?? null);
        const result: NpmPackageDetails = new NpmPackageDetails(
            NpmPackageDetails.textOrMember(fields.get("author"), "name"),
            NpmPackageDetails.textOrMember(fields.get("license"), "type"),
            NpmPackageDetails.webUrl(homepageRaw),
            NpmPackageDetails.repositoryWebUrl(fields.get("repository")),
            NpmPackageDetails.keywords.parse(fields.get("keywords") ?? []),
            groups,
            NpmPackageDetails.normalizeGitHead(fields.get("gitHead")),
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize a package.json repository field (URL object, HTTPS/git+https URL, SSH URL, or github:owner/repo).
    static repositoryWebUrl(rawRepository: unknown): string | null {
        const rawText: string | null = NpmPackageDetails.textOrMember(rawRepository, "url");
        let candidate: string | null = null;
        if (rawText !== null) {
            const trimmed: string = rawText.trim();
            const shorthandMatch: RegExpExecArray | null = /^(?:github:)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(
                trimmed,
            );
            const sshColonMatch: RegExpExecArray | null = /^(?:git\+)?git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(
                trimmed,
            );
            const gitOrSshProtocolMatch: RegExpExecArray | null =
                /^(?:git\+)?(?:ssh|git):\/\/(?:git@)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
            if (trimmed.startsWith("github:") && shorthandMatch !== null) {
                candidate = `https://github.com/${shorthandMatch[1].replace(/\.git$/i, "")}`;
            }
            else if (shorthandMatch !== null && !trimmed.includes(":")) {
                candidate = `https://github.com/${shorthandMatch[1].replace(/\.git$/i, "")}`;
            }
            else if (sshColonMatch !== null) {
                candidate = `https://github.com/${sshColonMatch[1]}`;
            }
            else if (gitOrSshProtocolMatch !== null) {
                candidate = `https://github.com/${gitOrSshProtocolMatch[1]}`;
            }
            else {
                candidate = trimmed;
            }
        }
        const result: string | null = NpmPackageDetails.webUrl(candidate);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // normalize an npm gitHead commit hash (7 to 40 hex characters) when valid.
    static normalizeGitHead(rawGitHead: unknown): string | null {
        const parsed: string | null = NpmPackageDetails.text.parse(rawGitHead ?? null);
        let result: string | null = null;
        if (parsed !== null) {
            const trimmed: string = parsed.trim();
            if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
                result = trimmed.toLowerCase();
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract a git-describe commit suffix from an npm version string (such as 0.1.0-dev.11.ga598f15 or 0.1.0-9-7e53a57).
    static commitFromVersion(versionText: string): string | null {
        const trimmed: string = versionText.trim();
        const gitDescribeMatch: RegExpExecArray | null =
            /(?:[.-]g([0-9a-f]{7,40})|-\d+-([0-9a-f]{7,40}))(?:$|[.+-])/i.exec(trimmed);
        let result: string | null = null;
        if (gitDescribeMatch !== null) {
            const sha: string = gitDescribeMatch[1] ?? gitDescribeMatch[2];
            result = sha.toLowerCase();
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a field that is a string, or an object naming it under the given key; null otherwise.
    private static textOrMember(value: unknown, member: "name" | "type" | "url"): string | null {
        let result: string | null = typeof value === "string" ? value : null;
        if (result === null) {
            let inner: unknown;
            if (member === "name") {
                inner = NpmPackageDetails.named.safeParse(value).data?.name;
            }
            else if (member === "type") {
                inner = NpmPackageDetails.typed.safeParse(value).data?.type;
            }
            else {
                inner = NpmPackageDetails.located.safeParse(value).data?.url;
            }
            result = NpmPackageDetails.text.parse(inner ?? null);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // a web address people can follow, from a URL or a repository such as git+https://github.com/example/demo.git;
    // anything that is not http or https is left out, so a manifest cannot add a script link to the page.
    private static webUrl(value: string | null): string | null {
        let result: string | null = null;
        if (value !== null) {
            const cleaned: string = value.replace(/^git\+/, "").replace(/\.git$/i, "");
            try {
                const url: URL = new URL(cleaned);
                const isWebUrl: boolean = url.protocol === "https:" || url.protocol === "http:";
                if (isWebUrl) {
                    result = url.toString().replace(/\/+$/, "");
                }
            }
            catch {
                result = null;
            }
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // who wrote the package, as its package.json names them.
    readonly author: string | null;
    // the license, such as MIT.
    readonly license: string | null;
    // the package's home page, when it is a web address.
    readonly homepage: string | null;
    // the source repository, when it is a web address.
    readonly repositoryUrl: string | null;
    // the words the package is found by.
    readonly keywords: string[];
    // the dependencies, by kind; kinds without any are left out.
    readonly dependencyGroups: NpmDependencyGroup[];
    // optional Git commit hash stamped into the manifest as gitHead.
    readonly gitHead: string | null;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(
        author: string | null,
        license: string | null,
        homepage: string | null,
        repositoryUrl: string | null,
        keywords: string[],
        dependencyGroups: NpmDependencyGroup[],
        gitHead: string | null = null,
    ) {
        this.author = author;
        this.license = license;
        this.homepage = homepage;
        this.repositoryUrl = repositoryUrl;
        this.keywords = keywords;
        this.dependencyGroups = dependencyGroups;
        this.gitHead = gitHead;
    }
}
