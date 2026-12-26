// an OCI manifest or index, with the descriptors and referrer metadata used when it is published and queried.
import * as z from "zod";
import {OciDigest} from "@/modules/oci/oci-digest";
import {OciError} from "@/modules/oci/oci-error";

// =====================================================================================================================
const descriptorSchema = z.looseObject({
    mediaType: z.string().min(1),
    digest: z.string(),
    size: z.number().int().nonnegative(),
});

// =====================================================================================================================
const manifestDocumentSchema = z.looseObject({
    schemaVersion: z.literal(2),
    mediaType: z.string().min(1).optional(),
    artifactType: z.string().min(1).optional(),
    config: descriptorSchema.optional(),
    layers: z.array(descriptorSchema).optional(),
    manifests: z.array(descriptorSchema).optional(),
    subject: descriptorSchema.optional(),
    annotations: z.record(z.string(), z.string()).optional(),
});

// =====================================================================================================================
type DescriptorJsonType = z.infer<typeof descriptorSchema>;

// =====================================================================================================================
// one content descriptor, parsed into its domain digest rather than left as wire JSON.
export type OciDescriptor = {
    mediaType: string;
    digest: OciDigest;
    size: number;
};

// =====================================================================================================================
export class OciManifest {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // parse and check the common structure of image manifests, artifact manifests and indexes.
    static parse(bytes: Buffer, contentType: string | undefined): OciManifest {
        let document: unknown;
        try {
            document = JSON.parse(bytes.toString("utf8"));
        }
        catch {
            throw new OciError(400, "MANIFEST_INVALID", "The manifest is not valid JSON.");
        }
        const parsed: z.ZodSafeParseResult<z.infer<typeof manifestDocumentSchema>> = manifestDocumentSchema.safeParse(document);
        if (!parsed.success) {
            throw new OciError(400, "MANIFEST_INVALID", "The manifest does not have a valid OCI schema and descriptors.");
        }
        const headerMediaType: string = contentType?.split(";")[0].trim() ?? "";
        const documentMediaType: string = parsed.data.mediaType ?? "";
        const doesMediaTypeDisagree: boolean = headerMediaType !== "" && documentMediaType !== "" && headerMediaType !== documentMediaType;
        if (doesMediaTypeDisagree) {
            throw new OciError(400, "MANIFEST_INVALID", "The Content-Type and manifest mediaType must agree.");
        }
        const mediaType: string = headerMediaType || documentMediaType;
        if (mediaType === "") {
            throw new OciError(400, "MANIFEST_INVALID", "The manifest needs a Content-Type or mediaType.");
        }
        let configDescriptor: OciDescriptor | null = null;
        if (parsed.data.config !== undefined) {
            configDescriptor = OciManifest.descriptor(parsed.data.config);
        }
        const layerDescriptors: OciDescriptor[] = (parsed.data.layers ?? []).map(
            (descriptor) => OciManifest.descriptor(descriptor),
        );
        const blobDescriptors: OciDescriptor[] = configDescriptor === null
            ? layerDescriptors
            : [configDescriptor, ...layerDescriptors];
        const manifestDescriptors: OciDescriptor[] = (parsed.data.manifests ?? []).map(
            (descriptor) => OciManifest.descriptor(descriptor),
        );
        let subjectDescriptor: OciDescriptor | null = null;
        if (parsed.data.subject !== undefined) {
            subjectDescriptor = OciManifest.descriptor(parsed.data.subject);
        }
        const artifactType: string | null = parsed.data.artifactType ?? parsed.data.config?.mediaType ?? null;
        const result: OciManifest = new OciManifest(
            bytes,
            mediaType,
            artifactType,
            configDescriptor,
            blobDescriptors,
            manifestDescriptors,
            subjectDescriptor,
            parsed.data.annotations ?? {},
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a tag follows the OCI tag grammar and length limit.
    static isValidTag(value: string): boolean {
        const result: boolean = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(value);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // convert one validated wire descriptor to its domain form.
    private static descriptor(input: DescriptorJsonType): OciDescriptor {
        const result: OciDescriptor = {
            mediaType: input.mediaType,
            digest: OciDigest.parse(input.digest),
            size: input.size,
        };
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // exact manifest bytes, whose digest clients use to retrieve them.
    readonly bytes: Buffer;
    // digest of the exact bytes.
    readonly digest: OciDigest;
    // media type sent in manifest responses.
    readonly mediaType: string;
    // explicit artifact type, or the config media type used as its fallback.
    readonly artifactType: string | null;
    // optional image or artifact configuration blob descriptor.
    readonly configDescriptor: OciDescriptor | null;
    // config and layer blobs that must exist in the repository.
    readonly blobDescriptors: OciDescriptor[];
    // child manifests that must exist in the repository.
    readonly manifestDescriptors: OciDescriptor[];
    // subject named by a referrer; a subject is allowed to be absent from this repository.
    readonly subjectDescriptor: OciDescriptor | null;
    // annotations copied into referrer descriptors.
    readonly annotations: Record<string, string>;

    // -----------------------------------------------------------------------------------------------------------------
    private constructor(
        bytes: Buffer,
        mediaType: string,
        artifactType: string | null,
        configDescriptor: OciDescriptor | null,
        blobDescriptors: OciDescriptor[],
        manifestDescriptors: OciDescriptor[],
        subjectDescriptor: OciDescriptor | null,
        annotations: Record<string, string>,
    ) {
        this.bytes = bytes;
        this.digest = OciDigest.fromBytes(bytes);
        this.mediaType = mediaType;
        this.artifactType = artifactType;
        this.configDescriptor = configDescriptor;
        this.blobDescriptors = blobDescriptors;
        this.manifestDescriptors = manifestDescriptors;
        this.subjectDescriptor = subjectDescriptor;
        this.annotations = annotations;
    }
}
