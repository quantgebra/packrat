// this is the document npm publish sends: the new version's manifest and its tarball, base64-encoded, as an attachment.
// It is read at the boundary into the one version and tarball it publishes; the tarball is checked against the hashes
// the client computed, and everything the registry says about the version is later read from the tarball itself.
import * as crypto from "node:crypto";
import * as z from "zod";
import {GitHubTraceability} from "@/core/transactions/github-traceability";
import type {TransactionSource} from "@/core/transactions/transaction";
import {NpmPackageDetails} from "@/modules/npm/npm-package-details";
import {NpmPackageName} from "@/modules/npm/npm-package-name";

// =====================================================================================================================
// the hashes the client computed for a version's tarball.
const NpmPublishDistSchema = z.looseObject({
    integrity: z.string().optional(),
    shasum: z.string().optional(),
});

// =====================================================================================================================
// the manifest of the version published.
const NpmPublishVersionSchema = z.looseObject({
    name: z.string(),
    version: z.string(),
    gitHead: z.unknown().optional(),
    repository: z.unknown().optional(),
    dist: NpmPublishDistSchema.optional(),
});
type NpmPublishVersionJson = z.infer<typeof NpmPublishVersionSchema>;

// =====================================================================================================================
// one attached file, base64-encoded.
const NpmPublishAttachmentSchema = z.looseObject({
    data: z.string(),
    length: z.number().int().nonnegative().optional(),
});
type NpmPublishAttachmentJson = z.infer<typeof NpmPublishAttachmentSchema>;

// =====================================================================================================================
// what npm publish sends; other fields, such as the readme and the dist-tags, are not used.
const NpmPublishDocumentSchema = z.looseObject({
    name: z.string(),
    repository: z.unknown().optional(),
    versions: z.record(z.string(), NpmPublishVersionSchema),
    _attachments: z.record(z.string(), NpmPublishAttachmentSchema).optional(),
});
type NpmPublishDocumentJson = z.infer<typeof NpmPublishDocumentSchema>;

// =====================================================================================================================
// a publish document that cannot be accepted, with the error code reported to the client.
export class NpmPublishError extends Error {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the HTTP status to answer with.
    readonly status: number;
    // what the client is told.
    readonly detail: string;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(status: number, code: string, detail: string) {
        super(code);
        this.status = status;
        this.detail = detail;
    }
}

// =====================================================================================================================
export class NpmPublishDocument {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // read the document sent to the URL of a package; anything but the publication of one new version with its tarball,
    // such as npm deprecate, which sends the whole package document back, is refused.
    static parse(body: unknown, urlName: NpmPackageName): NpmPublishDocument {
        const parsed: z.ZodSafeParseResult<NpmPublishDocumentJson> = NpmPublishDocumentSchema.safeParse(body);
        if (!parsed.success) {
            throw new NpmPublishError(400, "invalid_publish_document", "The request is not an npm publish document.");
        }
        const document: NpmPublishDocumentJson = parsed.data;
        if (document.name !== urlName.fullName) {
            throw new NpmPublishError(400, "package_identity_mismatch", `The document publishes ${document.name}, not ${urlName.fullName}.`);
        }
        const versions: string[] = Object.keys(document.versions);
        const attachments: string[] = Object.keys(document._attachments ?? {});
        const isOneNewVersion: boolean = versions.length === 1 && attachments.length === 1;
        if (!isOneNewVersion) {
            throw new NpmPublishError(400, "unsupported_publish", "Only publishing one new version with its tarball is supported.");
        }
        const manifest: NpmPublishVersionJson = document.versions[versions[0]];
        if (manifest.name !== urlName.fullName) {
            throw new NpmPublishError(400, "package_identity_mismatch", `The version names ${manifest.name}, not ${urlName.fullName}.`);
        }
        const attachment: NpmPublishAttachmentJson = document._attachments![attachments[0]];
        const tarball: Buffer = Buffer.from(attachment.data, "base64");
        const isLengthWrong: boolean = attachment.length !== undefined && attachment.length !== tarball.length;
        if (isLengthWrong) {
            throw new NpmPublishError(400, "checksum_mismatch", "The tarball is not as long as the document says.");
        }
        NpmPublishDocument.requireHashes(tarball, manifest.dist?.integrity, manifest.dist?.shasum);
        const repositoryUrl: string | null = NpmPackageDetails.repositoryWebUrl(manifest.repository)
            ?? NpmPackageDetails.repositoryWebUrl(document.repository);
        const commitSha: string | null = NpmPackageDetails.normalizeGitHead(manifest.gitHead)
            ?? NpmPackageDetails.commitFromVersion(manifest.version);
        const source: TransactionSource = GitHubTraceability.fromOptionalValues(
            commitSha,
            repositoryUrl,
        ).toTransactionSource();
        const result: NpmPublishDocument = new NpmPublishDocument(urlName, manifest.version, tarball, source);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the tarball must hash to what the client computed, when it says.
    private static requireHashes(tarball: Buffer, integrity: string | undefined, shasum: string | undefined): void {
        const isSha512: boolean = integrity !== undefined && integrity.startsWith("sha512-");
        if (isSha512) {
            const expected: string = `sha512-${crypto.createHash("sha512").update(tarball).digest("base64")}`;
            if (integrity !== expected) {
                throw new NpmPublishError(400, "checksum_mismatch", "The tarball does not match its integrity.");
            }
        }
        if (shasum !== undefined) {
            const expected: string = crypto.createHash("sha1").update(tarball).digest("hex");
            if (shasum.toLowerCase() !== expected) {
                throw new NpmPublishError(400, "checksum_mismatch", "The tarball does not match its shasum.");
            }
        }
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the package published.
    readonly packageName: NpmPackageName;
    // the version published, as the document names it.
    readonly version: string;
    // the tarball's bytes.
    readonly tarball: Buffer;
    // optional provenance extracted from the npm publish document (gitHead and repository).
    readonly source: TransactionSource;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(packageName: NpmPackageName, version: string, tarball: Buffer, source: TransactionSource = {}) {
        this.packageName = packageName;
        this.version = version;
        this.tarball = tarball;
        this.source = source;
    }
}
