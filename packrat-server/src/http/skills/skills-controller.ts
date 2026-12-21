// serves the agent skills shipped with this PackRat server over both the public Agent Skills Discovery v0.2.0
// well-known endpoints (/.well-known/agent-skills/* and /.well-known/skills/* for `npx skills add <server-url>`) and
// the API-key-authenticated fallback endpoints (/api/skills and /api/skills.tar.gz).

import * as path from "node:path";
import * as express from "express";
import * as routeParams from "@/http/route-params";
import type {SkillsArchive, SkillSummary, WellKnownSkillsIndexJsonType} from "@/http/skills/skills-archive";

// =====================================================================================================================
// the JSON payload returned by GET /api/skills.
type SkillListJsonType = {
    skills: SkillSummary[];
};

// well-known prefixes probed by `npx skills` (primary v0.2.0 path and legacy alias).
const WELL_KNOWN_PREFIXES: readonly [string, string] = [
    "/.well-known/agent-skills",
    "/.well-known/skills",
];

// content-type headers used when serving individual raw files from a skill directory.
const CONTENT_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
    ".md": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
};

// =====================================================================================================================
// serves /.well-known/agent-skills/*, /.well-known/skills/*, /api/skills, and /api/skills.tar.gz from a SkillsArchive.
export class SkillsController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // filename suggested when downloading the combined skills archive.
    static readonly ARCHIVE_FILE_NAME: string = "packrat-skills.tar.gz";
    // canonical Agent Skills Discovery v0.2.0 index path.
    static readonly WELL_KNOWN_INDEX_PATH: string = "/.well-known/agent-skills/index.json";

    // -----------------------------------------------------------------------------------------------------------------
    // sends the combined gzipped tar archive of all server skills on an HTTP response.
    static sendArchive(response: express.Response, skillsArchive: SkillsArchive): void {
        response
            .status(200)
            .type("application/gzip")
            .setHeader("Content-Disposition", `attachment; filename="${SkillsController.ARCHIVE_FILE_NAME}"`)
            .send(skillsArchive.archiveBytes());
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extracts the skill name from a <skillName>.tar.gz or <skillName>.tgz filename, or null when not an archive name.
    private static parseArchiveSkillName(artifactName: string): string | null {
        let result: string | null = null;

        if (artifactName.endsWith(".tar.gz")) {
            const candidate: string = artifactName.slice(0, -".tar.gz".length);

            if (candidate !== "") {
                result = candidate;
            }
        }
        else if (artifactName.endsWith(".tgz")) {
            const candidate: string = artifactName.slice(0, -".tgz".length);

            if (candidate !== "") {
                result = candidate;
            }
        }

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // picks the HTTP Content-Type header for a raw skill file path.
    private static contentTypeForFile(relativePath: string): string {
        const extension: string = path.posix.extname(relativePath).toLowerCase();
        const result: string = CONTENT_TYPE_BY_EXTENSION[extension] ?? "application/octet-stream";
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the pre-loaded skills archive served to callers.
    private readonly skillsArchive: SkillsArchive;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(skillsArchive: SkillsArchive) {
        this.skillsArchive = skillsArchive;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the Express router handling well-known discovery endpoints and the /api/skills* fallback routes.
    createRouter(): express.Router {
        const result: express.Router = express.Router();

        for (const prefix of WELL_KNOWN_PREFIXES) {
            result.get(
                `${prefix}/index.json`,
                (_request: express.Request, response: express.Response) => this.sendWellKnownIndex(prefix, response),
            );
            result.get(`${prefix}/:artifactName`, this.sendWellKnownArtifact.bind(this));
            result.get(`${prefix}/:skillName/*filePath`, this.sendWellKnownFile.bind(this));
        }

        result.get("/api/skills", this.list.bind(this));
        result.get("/api/skills.tar.gz", this.downloadArchive.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /.well-known/{agent-skills,skills}/index.json: Agent Skills Discovery v0.2.0 manifest for `npx skills`.
    private sendWellKnownIndex(prefix: string, response: express.Response): void {
        const body: WellKnownSkillsIndexJsonType = this.skillsArchive.wellKnownIndex(prefix);
        response.status(200).json(body);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /.well-known/{agent-skills,skills}/:artifactName: per-skill .tar.gz archive with SKILL.md at the root.
    private sendWellKnownArtifact(request: express.Request, response: express.Response): void {
        const artifactName: string = routeParams.routeParam(request, "artifactName");
        const skillName: string | null = SkillsController.parseArchiveSkillName(artifactName);
        let archiveBytes: Buffer | null = null;

        if (skillName !== null) {
            archiveBytes = this.skillsArchive.skillArchiveBytes(skillName);
        }

        if (archiveBytes !== null && skillName !== null) {
            response
                .status(200)
                .type("application/gzip")
                .setHeader("Content-Disposition", `attachment; filename="${skillName}.tar.gz"`)
                .send(archiveBytes);
        }
        else {
            response.status(404).json({error: "skill_not_found"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /.well-known/{agent-skills,skills}/:skillName/*filePath: an individual raw file from a skill folder.
    private sendWellKnownFile(request: express.Request, response: express.Response): void {
        const skillName: string = routeParams.routeParam(request, "skillName");
        const relativePath: string = routeParams.wildcardPath(request, "filePath");
        const fileBytes: Buffer | null = this.skillsArchive.skillFileBytes(skillName, relativePath);

        if (fileBytes !== null) {
            response
                .status(200)
                .type(SkillsController.contentTypeForFile(relativePath))
                .send(fileBytes);
        }
        else {
            response.status(404).json({error: "skill_file_not_found"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /api/skills: lists the shipped skills with their descriptions and files.
    private list(_request: express.Request, response: express.Response): void {
        const body: SkillListJsonType = {
            skills: this.skillsArchive.summaries(),
        };
        response.json(body);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /api/skills.tar.gz: downloads the combined shipped skills as a .tar.gz archive.
    private downloadArchive(_request: express.Request, response: express.Response): void {
        SkillsController.sendArchive(response, this.skillsArchive);
    }
}
