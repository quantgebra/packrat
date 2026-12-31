// this stores file contents once, under their SHA-256 hash, and never changes them. A blob is written to a temporary
// file, flushed to disk, renamed into place and its directory flushed, so it is either complete and durable or absent.
// Blobs nothing refers to are removed by a sweep, never inline, so a writer about to refer to a blob cannot lose it.
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as nodeFs from "node:fs";
import type {Dirent, Stats} from "node:fs";
import type {FileHandle} from "node:fs/promises";

// =====================================================================================================================
// answers which of the given blobs nothing refers to any more.
export type UnreferencedBlobs = (sha256s: string[]) => Promise<string[]>;

// =====================================================================================================================
export class BlobStore {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // a blob's name is its lower-case hex SHA-256.
    static isAddress(value: string): boolean {
        return /^[a-f0-9]{64}$/.test(value);
    }

    // -----------------------------------------------------------------------------------------------------------------
    static address(buffer: Buffer): string {
        return crypto.createHash("sha256").update(buffer).digest("hex");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // flush a directory so a rename into it survives a crash; some platforms cannot open a directory for that.
    private static async syncDirectory(directory: string): Promise<void> {
        let handle: FileHandle | null = null;
        try {
            handle = await fs.open(directory, "r");
            await handle.sync();
        }
        catch (error: unknown) {
            const code: unknown = (error as {code?: unknown}).code;
            const isUnsupported: boolean = code === "EISDIR" || code === "EPERM" || code === "EINVAL";
            if (!isUnsupported) {
                throw error;
            }
        }
        finally {
            await handle?.close();
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether a file was last written before the cutoff; a file that has gone is not.
    private static async wasWrittenBefore(file: string, cutoff: Date): Promise<boolean> {
        const stats: Stats | null = await fs.stat(file).catch(() => null);
        const result: boolean = stats !== null && stats.mtimeMs < cutoff.getTime();
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // the files in a directory last written before the cutoff whose names pass the filter.
    private static async filesWrittenBefore(directory: string, cutoff: Date, accept: (name: string) => boolean): Promise<string[]> {
        const result: string[] = [];
        const entries: Dirent[] = await fs.readdir(directory, {withFileTypes: true}).catch(() => []);
        for (const entry of entries) {
            const isWanted: boolean = entry.isFile() && accept(entry.name);
            if (isWanted && await BlobStore.wasWrittenBefore(path.join(directory, entry.name), cutoff)) {
                result.push(entry.name);
            }
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the directory holding one subdirectory per first two hex digits, and temporary files under tmp/.
    private readonly root: string;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(root: string) {
        this.root = path.resolve(root);
    }

    // -----------------------------------------------------------------------------------------------------------------
    private location(sha256: string): string {
        if (!BlobStore.isAddress(sha256)) {
            throw new Error("invalid_blob_address");
        }
        return path.join(this.root, sha256.slice(0, 2), sha256);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether an intact blob is stored at this address, verified by streaming so multi-GB layers never load into RAM.
    private async isIntact(sha256: string): Promise<boolean> {
        const filePath: string = this.location(sha256);
        let result: boolean = false;
        const stats: Stats | null = await fs.stat(filePath).catch(() => null);
        if (stats !== null && stats.isFile()) {
            try {
                const hash: crypto.Hash = crypto.createHash("sha256");
                const input: nodeFs.ReadStream = nodeFs.createReadStream(filePath);
                for await (const chunk of input) {
                    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    hash.update(bytes);
                }
                result = hash.digest("hex") === sha256;
            }
            catch {
                result = false;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // store the bytes and return their address. Storing bytes already present writes nothing, but marks the blob as
    // recently written so a sweep running now leaves it alone.
    async put(buffer: Buffer): Promise<string> {
        const result: string = BlobStore.address(buffer);
        const destination: string = this.location(result);
        if (await this.isIntact(result)) {
            const now: Date = new Date();
            await fs.utimes(destination, now, now);
        }
        else {
            const temporary: string = path.join(this.root, "tmp", `${crypto.randomUUID()}.part`);
            await fs.mkdir(path.dirname(temporary), {recursive: true});
            await fs.mkdir(path.dirname(destination), {recursive: true});
            const handle: FileHandle = await fs.open(temporary, "wx");
            try {
                await handle.writeFile(buffer);
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            await fs.rename(temporary, destination);
            await BlobStore.syncDirectory(path.dirname(destination));
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // stream a file into the store without holding a complete OCI layer in memory; the source file remains in place.
    async putFile(source: string): Promise<string> {
        let result: string = "";
        const temporary: string = path.join(this.root, "tmp", `${crypto.randomUUID()}.part`);
        let handle: FileHandle | null = null;
        try {
            await fs.mkdir(path.dirname(temporary), {recursive: true});
            handle = await fs.open(temporary, "wx");
            const hash: crypto.Hash = crypto.createHash("sha256");
            const input: nodeFs.ReadStream = nodeFs.createReadStream(source);
            for await (const chunk of input) {
                const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                hash.update(bytes);
                await handle.writeFile(bytes);
            }
            await handle.sync();
            await handle.close();
            handle = null;
            result = hash.digest("hex");
            const destination: string = this.location(result);
            if (await this.isIntact(result)) {
                const now: Date = new Date();
                await fs.utimes(destination, now, now);
            }
            else {
                await fs.mkdir(path.dirname(destination), {recursive: true});
                await fs.rename(temporary, destination);
                await BlobStore.syncDirectory(path.dirname(destination));
            }
        }
        finally {
            await handle?.close();
            await fs.rm(temporary, {force: true});
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read a blob and check that its bytes still match its name.
    async get(sha256: string): Promise<Buffer> {
        const result: Buffer = await fs.readFile(this.location(sha256));
        if (BlobStore.address(result) !== sha256) {
            throw new Error("blob_corrupted");
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // open a readable file stream for a stored blob (or an inclusive byte range) without buffering the blob in memory.
    async openReadStream(sha256: string, range?: {start: number; end: number}): Promise<nodeFs.ReadStream> {
        const filePath: string = this.location(sha256);
        await fs.stat(filePath);
        let result: nodeFs.ReadStream;
        if (range !== undefined) {
            result = nodeFs.createReadStream(filePath, {
                start: range.start,
                end: range.end,
            });
        }
        else {
            result = nodeFs.createReadStream(filePath);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove the blobs of one prefix directory written before the cutoff that nothing refers to. A blob written again
    // after it was listed is kept.
    private async sweepPrefix(directory: string, cutoff: Date, unreferenced: UnreferencedBlobs): Promise<number> {
        let result: number = 0;
        const candidates: string[] = await BlobStore.filesWrittenBefore(directory, cutoff, (name) => BlobStore.isAddress(name));
        const removable: string[] = candidates.length > 0 ? await unreferenced(candidates) : [];
        for (const sha256 of removable) {
            if (await BlobStore.wasWrittenBefore(this.location(sha256), cutoff)) {
                await fs.rm(this.location(sha256), {force: true});
                result += 1;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // remove blobs written before the cutoff that nothing refers to, and temporary files of interrupted writes; returns
    // how many blobs were removed.
    async sweep(cutoff: Date, unreferenced: UnreferencedBlobs): Promise<number> {
        let result: number = 0;
        const entries: Dirent[] = await fs.readdir(this.root, {withFileTypes: true}).catch(() => []);
        for (const entry of entries) {
            const directory: string = path.join(this.root, entry.name);
            if (entry.isDirectory()) {
                if (/^[a-f0-9]{2}$/.test(entry.name)) {
                    result += await this.sweepPrefix(directory, cutoff, unreferenced);
                }
                else if (entry.name === "tmp") {
                    for (const name of await BlobStore.filesWrittenBefore(directory, cutoff, () => true)) {
                        await fs.rm(path.join(directory, name), {force: true});
                    }
                }
            }
        }
        return result;
    }
}
