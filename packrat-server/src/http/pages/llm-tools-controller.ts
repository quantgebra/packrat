// dedicated guide and download page at /llm-tools: explains how PackRat's shipped Agent Skills and built-in Streamable
// HTTP MCP server work together, presents `npx skills add <server-url>` against the public well-known discovery index
// alongside the offline .tar.gz fallback, and renders copy-ready MCP setup snippets for Claude Code, Antigravity, and
// Kimi Code.

import * as express from "express";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import type {McpToolDefinition, McpTools} from "@/http/mcp/mcp-tools";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import type {SkillsArchive, SkillSummary} from "@/http/skills/skills-archive";
import {SkillsController} from "@/http/skills/skills-controller";

// =====================================================================================================================
// one shipped skill as shown on the LLM tools page.
type SkillView = {
    name: string;
    description: string;
    archiveFiles: string[];
    fileCount: number;
    fileWord: string;
};

// =====================================================================================================================
// JSON snippet shape for Streamable HTTP MCP clients, with the authentication field each client supports.
type McpClientConfigJsonType = {
    mcpServers: {
        packrat: {
            type?: "http";
            url: string;
            headers?: {
                Authorization: string;
            };
            bearerTokenEnvVar?: string;
        };
    };
};

// =====================================================================================================================
// one MCP tool row in the searchable tools catalog table.
type McpToolRowView = {
    name: string;
    description: string;
    isReadOnly: boolean;
    permissionLabel: string;
};

// =====================================================================================================================
// what views/llm-tools.html is filled from.
type LlmToolsPageView = {
    address: string;
    wellKnownIndexUrl: string;
    mcpUrl: string;
    archiveFileName: string;
    skills: SkillView[];
    hasSkills: boolean;
    skillCount: number;
    skillWord: string;
    npxSkillsInstallSnippet: string;
    npxSkillsInteractiveSnippet: string;
    npxSkillsUpdateSnippet: string;
    credentialsFileSnippet: string;
    curlInstallSnippet: string;
    tarExtractSnippet: string;
    symlinkSnippet: string;
    claudeCliSnippet: string;
    claudeJsonSnippet: string;
    kimiEnvSnippet: string;
    kimiJsonSnippet: string;
    streamableHttpJsonSnippet: string;
    mcpTools: McpToolRowView[];
    mcpToolCount: number;
    mcpToolWord: string;
};

// well-known workstation file holding PACKRAT_API_KEY so curl and CLI commands keep secrets out of shell history.
const CREDENTIALS_ENV_PATH: string = "~/.config/packrat/credentials.env";
const REQUIRED_API_KEY_EXPANSION: string =
    "${PACKRAT_API_KEY:?Set PACKRAT_API_KEY in ~/.config/packrat/credentials.env}";

// =====================================================================================================================
// serves GET /llm-tools and GET /llm-tools/skills.tar.gz inside the shared shell.
export class LlmToolsController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // builds the primary `npx skills` one-liner installing all shipped skills globally across detected coding agents.
    private static buildNpxSkillsInstallSnippet(address: string): string {
        const result: string = `npx skills add ${address} -g --skill '*' -y`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the interactive `npx skills` command for choosing specific agents or project-scoped installation.
    private static buildNpxSkillsInteractiveSnippet(address: string): string {
        const result: string = [
            `# Interactive agent & skill picker (global):`,
            `npx skills add ${address} -g`,
            "",
            "# Refresh installed skills anytime after PackRat upgrades:",
            "npx skills update -g",
        ].join("\n");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the `npx skills update` command for refreshing installed skills.
    private static buildNpxSkillsUpdateSnippet(): string {
        const result: string = "npx skills update -g";
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the one-time setup snippet creating ~/.config/packrat/credentials.env with owner-only permissions.
    private static buildCredentialsFileSnippet(): string {
        const result: string = [
            "mkdir -p ~/.config/packrat && chmod 700 ~/.config/packrat",
            `cat > ${CREDENTIALS_ENV_PATH} <<'EOF'`,
            "PACKRAT_API_KEY=pr_…",
            "EOF",
            `chmod 600 ${CREDENTIALS_ENV_PATH}`,
        ].join("\n");

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the fallback curl command that downloads and extracts this server's skills into ~/.agents/skills.
    private static buildCurlInstallSnippet(address: string): string {
        const result: string = [
            "mkdir -p ~/.agents/skills",
            "(",
            `  . ${CREDENTIALS_ENV_PATH}`,
            `  curl -fsSL -H "Authorization: Bearer ${REQUIRED_API_KEY_EXPANSION}" ${address}/api/skills.tar.gz`,
            ") | tar -xz -C ~/.agents/skills",
        ].join("\n");

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the command for unpacking a browser-downloaded packrat-skills.tar.gz archive.
    private static buildTarExtractSnippet(): string {
        const result: string = [
            "mkdir -p ~/.agents/skills",
            `tar -xzf ~/Downloads/${SkillsController.ARCHIVE_FILE_NAME} -C ~/.agents/skills`,
        ].join("\n");

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the symlink commands linking every shipped skill from ~/.agents/skills into Claude Code, Antigravity, and
    // Kimi Code.
    private static buildSymlinkSnippet(skills: SkillSummary[]): string {
        const lines: string[] = [
            "mkdir -p ~/.claude/skills ~/.gemini/config/skills ~/.kimi-code/skills",
        ];

        for (const skill of skills) {
            lines.push(`ln -sfn ~/.agents/skills/${skill.name} ~/.claude/skills/${skill.name}`);
            lines.push(`ln -sfn ~/.agents/skills/${skill.name} ~/.gemini/config/skills/${skill.name}`);
            lines.push(`ln -sfn ~/.agents/skills/${skill.name} ~/.kimi-code/skills/${skill.name}`);
        }

        const result: string = lines.join("\n");

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the Claude Code CLI command registering this server's Streamable HTTP MCP endpoint.
    private static buildClaudeCliSnippet(mcpUrl: string): string {
        const result: string = [
            "(",
            `  . ${CREDENTIALS_ENV_PATH}`,
            `  claude mcp add --transport http packrat ${mcpUrl} --header "Authorization: Bearer ${REQUIRED_API_KEY_EXPANSION}"`,
            ")",
        ].join("\n");

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the .mcp.json / ~/.claude.json configuration block for Claude Code.
    private static buildClaudeJsonSnippet(mcpUrl: string): string {
        const configObject: McpClientConfigJsonType = {
            mcpServers: {
                packrat: {
                    type: "http",
                    url: mcpUrl,
                    headers: {
                        Authorization: "Bearer pr_…",
                    },
                },
            },
        };
        const result: string = JSON.stringify(configObject, null, 2);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the shell command exporting PACKRAT_API_KEY from ~/.config/packrat/credentials.env for Kimi Code.
    private static buildKimiEnvSnippet(): string {
        const result: string = `set -a && . ${CREDENTIALS_ENV_PATH} && set +a`;

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the ~/.kimi-code/mcp.json block for Kimi Code, reading its bearer token from the environment.
    private static buildKimiJsonSnippet(mcpUrl: string): string {
        const configObject: McpClientConfigJsonType = {
            mcpServers: {
                packrat: {
                    url: mcpUrl,
                    bearerTokenEnvVar: "PACKRAT_API_KEY",
                },
            },
        };
        const result: string = JSON.stringify(configObject, null, 2);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // builds the Streamable HTTP mcp_config.json block used by Antigravity and compatible clients.
    private static buildStreamableHttpJsonSnippet(mcpUrl: string): string {
        const configObject: McpClientConfigJsonType = {
            mcpServers: {
                packrat: {
                    url: mcpUrl,
                    headers: {
                        Authorization: "Bearer pr_…",
                    },
                },
            },
        };
        const result: string = JSON.stringify(configObject, null, 2);

        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // converts a tool definition into a row for the MCP tools table.
    private static toolRowOf(definition: McpToolDefinition): McpToolRowView {
        const isReadOnly: boolean = definition.annotations.readOnlyHint;
        const result: McpToolRowView = {
            name: definition.name,
            description: definition.description,
            isReadOnly,
            permissionLabel: "personal API key (read)",
        };

        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the pre-built archive of skills shipped with this server.
    private readonly skillsArchive: SkillsArchive;
    // the MCP tool registry advertised by this server.
    private readonly mcpTools: McpTools;
    // renders views/llm-tools.html inside the shared shell.
    private readonly pageRenderer: PageRenderer;
    // compiled Mustache template for views/llm-tools.html.
    private readonly template: PageTemplate<LlmToolsPageView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(skillsArchive: SkillsArchive, mcpTools: McpTools, pageRenderer: PageRenderer) {
        this.skillsArchive = skillsArchive;
        this.mcpTools = mcpTools;
        this.pageRenderer = pageRenderer;
        this.template = pageRenderer.template<LlmToolsPageView>("llm-tools.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the Express router handling GET /llm-tools and GET /llm-tools/skills.tar.gz.
    createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/llm-tools", this.showPage.bind(this));
        result.get("/llm-tools/skills.tar.gz", this.downloadSkills.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /llm-tools: renders the LLM tools guide with URLs matching the incoming request's origin.
    private showPage(request: express.Request, response: express.Response): void {
        const address: string = requestOrigin.originOf(request);
        const wellKnownIndexUrl: string = `${address}${SkillsController.WELL_KNOWN_INDEX_PATH}`;
        const mcpUrl: string = `${address}/mcp`;
        const summaries: SkillSummary[] = this.skillsArchive.summaries();
        const skillViews: SkillView[] = summaries.map((summary) => ({
            name: summary.name,
            description: summary.description,
            archiveFiles: summary.files.map((relativeFile) => `${summary.name}/${relativeFile}`),
            fileCount: summary.files.length,
            fileWord: summary.files.length === 1 ? "file" : "files",
        }));
        const toolDefinitions: McpToolDefinition[] = this.mcpTools.definitions();
        const toolRows: McpToolRowView[] = toolDefinitions.map((definition) => LlmToolsController.toolRowOf(definition));
        const content: string = this.template.render({
            address,
            wellKnownIndexUrl,
            mcpUrl,
            archiveFileName: SkillsController.ARCHIVE_FILE_NAME,
            skills: skillViews,
            hasSkills: skillViews.length > 0,
            skillCount: skillViews.length,
            skillWord: skillViews.length === 1 ? "skill" : "skills",
            npxSkillsInstallSnippet: LlmToolsController.buildNpxSkillsInstallSnippet(address),
            npxSkillsInteractiveSnippet: LlmToolsController.buildNpxSkillsInteractiveSnippet(address),
            npxSkillsUpdateSnippet: LlmToolsController.buildNpxSkillsUpdateSnippet(),
            credentialsFileSnippet: LlmToolsController.buildCredentialsFileSnippet(),
            curlInstallSnippet: LlmToolsController.buildCurlInstallSnippet(address),
            tarExtractSnippet: LlmToolsController.buildTarExtractSnippet(),
            symlinkSnippet: LlmToolsController.buildSymlinkSnippet(summaries),
            claudeCliSnippet: LlmToolsController.buildClaudeCliSnippet(mcpUrl),
            claudeJsonSnippet: LlmToolsController.buildClaudeJsonSnippet(mcpUrl),
            kimiEnvSnippet: LlmToolsController.buildKimiEnvSnippet(),
            kimiJsonSnippet: LlmToolsController.buildKimiJsonSnippet(mcpUrl),
            streamableHttpJsonSnippet: LlmToolsController.buildStreamableHttpJsonSnippet(mcpUrl),
            mcpTools: toolRows,
            mcpToolCount: toolRows.length,
            mcpToolWord: toolRows.length === 1 ? "tool" : "tools",
        });

        response.type("html").send(
            this.pageRenderer.page({
                title: "LLM tools",
                content,
                actor: request.auth,
                current: {moduleName: "llm-tools"},
            }),
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // serves GET /llm-tools/skills.tar.gz: downloads the shipped agent skills archive directly in the browser.
    private downloadSkills(_request: express.Request, response: express.Response): void {
        SkillsController.sendArchive(response, this.skillsArchive);
    }
}
