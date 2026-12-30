// serves /account/keys, the two-column New API Key workbench at /account/keys/new, the per-key permissions and activity
// inspector at /account/keys/:keyId, and the API-key self-inspection endpoint at /api/whoami.

import * as express from "express";
import type {Request, Response} from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import {AuthError} from "@quantgebra/barnowl-auth/AuthError.js";
import {AuthService} from "@quantgebra/barnowl-auth/AuthService.js";
import {ApiKeyAuthentication} from "@quantgebra/barnowl-auth/apikey/ApiKeyAuthentication.js";
import type {ApiKeyRequest, ApiKeyRotateOptions, NewApiKey} from "@quantgebra/barnowl-auth/apikey/ApiKeyAuthentication.js";
import {ApiKeyRecord} from "@quantgebra/barnowl-auth/apikey/ApiKeyRecord.js";
import {OidcProviderRecord} from "@quantgebra/barnowl-auth/oidc/OidcProviderRecord.js";
import {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";
import type {ServiceAccountInput} from "@quantgebra/barnowl-auth/UserRecord.js";
import {RoleMappingRecord} from "@quantgebra/barnowl-rbac/RoleMappingRecord.js";
import {RoleRecord} from "@quantgebra/barnowl-rbac/RoleRecord.js";
import {UserRoleRecord} from "@quantgebra/barnowl-rbac/UserRoleRecord.js";
import {AuditLogEntity} from "@/core/audit/persistence/audit-log-entity";
import type {Actor} from "@/core/auth/actor";
import type {ApiKeyService} from "@/core/auth/api-key-service";
import {GeneratedRoles} from "@/core/auth/generated-roles";
import {GrantRule} from "@/core/auth/grant-rule";
import type {GrantJsonType, GrantRuleJsonType} from "@/core/auth/grant-rule";
import {GrantRuleRecord} from "@/core/auth/persistence/grant-rule-record";
import {Permissions} from "@/core/auth/permissions";
import type {ResolvedRoleAccess} from "@/core/auth/permissions";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as timeViewModule from "@/http/pages/time-view";
import type {TimeView} from "@/http/pages/time-view";
import * as routeParams from "@/http/route-params";
import type {SkillsArchive} from "@/http/skills/skills-archive";
import {SkillsController} from "@/http/skills/skills-controller";

// maximum number of recent audit events shown on an API key's detail page.
const KEY_ACTIVITY_LIMIT_COUNT: number = 25;

// =====================================================================================================================
// one API key row in the inventory tables: never its secret, only its prefix, owner, effective access, and timestamps.
type KeyRowView = {
    id: string;
    prefix: string;
    name: string;
    ownerName: string;
    ownerUsername: string;
    isOwnerServiceAccount: boolean;
    ownerKindAttr: string;
    publishAccessAttr: string;
    statusAttr: string;
    isReadOnly: boolean;
    canPublish: boolean;
    publishScopeSummary: string;
    ownerRoleNames: string[];
    hasOwnerRoles: boolean;
    created: TimeView | null;
    expires: TimeView | null;
    isExpired: boolean;
    lastUsed: TimeView | null;
    canRegenerate: boolean;
    csrfToken: string;
};

// =====================================================================================================================
// one selectable owner card on /account/keys/new (the signed-in user, plus active service accounts for administrators).
type OwnerCardView = {
    id: string;
    displayName: string;
    username: string;
    kindBadge: string;
    isServiceAccount: boolean;
    rolesSummary: string;
    publishPathsSummary: string;
    canPublish: boolean;
    canAdmin: boolean;
    isSelected: boolean;
};

// =====================================================================================================================
// a newly created or regenerated API key revealed once right after minting.
type NewKeyView = {
    name: string;
    token: string;
    isReadOnly: boolean;
    isRegenerated: boolean;
    installCommand: string;
};

// =====================================================================================================================
// view model for the /account/keys inventory page.
type KeysInventoryView = {
    isAdministrator: boolean;
    ownKeys: KeyRowView[];
    hasOwnKeys: boolean;
    allKeys: KeyRowView[];
    hasAllKeys: boolean;
    newKey: NewKeyView | null;
    address: string;
    csrfToken: string;
    error: string | null;
};

// =====================================================================================================================
// view model for the two-column /account/keys/new workbench.
type NewKeyFormView = {
    isAdministrator: boolean;
    name: string;
    expiresInDaysText: string;
    isReadOnly: boolean;
    owners: OwnerCardView[];
    address: string;
    csrfToken: string;
    error: string | null;
};

// =====================================================================================================================
// one ALLOW/BLOCK line in the effective permissions checklist on /account/keys/:keyId.
type KeyPermissionCheckView = {
    statusLabel: string;
    badgeTone: string;
    summary: string;
};

// =====================================================================================================================
// one OIDC provider group -> mapped roles trace line on /account/keys/:keyId.
type KeyOidcGroupTraceView = {
    groupName: string;
    mappedRoleNames: string[];
    isMapped: boolean;
};

// =====================================================================================================================
// summary of a single role's grants and whether they include write capability subject to a read-only key ceiling.
type RoleGrantDescription = {
    grantsSummary: string;
    hasWriteGrant: boolean;
};

// =====================================================================================================================
// one owner role -> grant trace line on /account/keys/:keyId, noting whether the key's ceiling suppresses write grants.
type KeyRoleTraceView = {
    roleName: string;
    sourceLabel: string;
    grantsSummary: string;
    isSuppressedByCeiling: boolean;
};

// =====================================================================================================================
// one recent audit event authenticated with the inspected API key.
type KeyAuditEventView = {
    timestamp: TimeView | null;
    action: string;
    requestSummary: string;
    resourceSummary: string;
    statusTone: string;
    statusLabel: string;
};

// =====================================================================================================================
// outcome of loading /account/keys/:keyId inside a transaction: found, missing, or belonging to another account.
type KeyDetailLookup = {
    status: "found" | "not_found" | "forbidden";
    view: KeyDetailView | null;
};

// =====================================================================================================================
// view model for the /account/keys/:keyId permissions and activity inspector page.
type KeyDetailView = {
    id: string;
    name: string;
    prefix: string;
    ownerName: string;
    ownerUsername: string;
    ownerUrl: string | null;
    isOwnerServiceAccount: boolean;
    isOwnerOidc: boolean;
    isOwnerDisabled: boolean;
    isExpired: boolean;
    isActive: boolean;
    isReadOnly: boolean;
    canPublish: boolean;
    effectiveRepositoryPaths: string[];
    hasEffectivePaths: boolean;
    createdByLabel: string;
    created: TimeView | null;
    expires: TimeView | null;
    lastUsed: TimeView | null;
    permissionChecks: KeyPermissionCheckView[];
    oidcGroups: KeyOidcGroupTraceView[];
    hasOidcGroups: boolean;
    roleTraces: KeyRoleTraceView[];
    hasRoleTraces: boolean;
    auditEvents: KeyAuditEventView[];
    hasAuditEvents: boolean;
    canRegenerate: boolean;
    expiresInDaysText: string;
    isLifetime30Days: boolean;
    isLifetime90Days: boolean;
    isLifetime365Days: boolean;
    isLifetimeNever: boolean;
    newKey: NewKeyView | null;
    error: string | null;
    isAdministrator: boolean;
    csrfToken: string;
};

// =====================================================================================================================
// JSON payload returned by GET /api/whoami when called with an API key.
export type ApiKeyWhoamiJsonType = {
    key: {
        id: string;
        name: string;
        prefix: string;
        isReadOnly: boolean;
        createdAt: string;
        expiresAt: string | null;
        lastUsedAt: string | null;
    };
    owner: {
        userId: string;
        username: string;
        displayName: string;
        isServiceAccount: boolean;
    };
    permissions: {
        roleNames: readonly string[];
        isAdmin: boolean;
        canPublish: boolean;
        repositoryPaths: readonly string[];
    };
};

// =====================================================================================================================
// serves /account/keys, /account/keys/new, /account/keys/:keyId, /api/whoami, key creation, and revocation.
export class ApiKeysController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // build the one-line command that saves a minted key to ~/.config/packrat/credentials.env with 0600 permissions.
    private static installCommandFor(token: string): string {
        const result: string = "mkdir -p ~/.config/packrat && install -m 600 /dev/null "
            + `~/.config/packrat/credentials.env && printf 'PACKRAT_API_KEY=%s\\n' '${token}' `
            + "> ~/.config/packrat/credentials.env";
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // format a newly created or regenerated secret for one-time reveal in the UI banner.
    private static newKeyViewOf(newApiKey: NewApiKey, isRegenerated: boolean): NewKeyView {
        const result: NewKeyView = {
            name: newApiKey.key.name,
            token: newApiKey.token,
            isReadOnly: newApiKey.key.isReadOnly,
            isRegenerated,
            installCommand: ApiKeysController.installCommandFor(newApiKey.token),
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether actingUser may regenerate key's secret in place (their own key, or an active service account's for admins).
    private static canRegenerateKey(
        actingUser: UserRecord,
        isAdministrator: boolean,
        key: ApiKeyRecord,
        owner: UserRecord | null,
    ): boolean {
        const isOwnKey: boolean = key.userId === actingUser.id;
        const isOwnerServiceAccount: boolean = owner?.issuer === UserRecord.SERVICE_ISSUER;
        const isOwnerDisabled: boolean = owner?.isDisabled === true;
        const isAdminForServiceAccount: boolean = isAdministrator && isOwnerServiceAccount;
        const isEligibleActor: boolean = isOwnKey || isAdminForServiceAccount;
        const result: boolean = isEligibleActor && !isOwnerDisabled;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract an optional lifetime override when expiresInDays was submitted; omit it to keep the key's duration.
    private static rotateOptionsFromBody(body: unknown): ApiKeyRotateOptions {
        let result: ApiKeyRotateOptions = {};
        const hasObjectBody: boolean = typeof body === "object" && body !== null;
        if (hasObjectBody) {
            const fields: Map<string, unknown> = new Map(Object.entries(body as object));
            const rawValue: unknown = fields.get("expiresInDays");
            if (typeof rawValue === "string") {
                result = {expiresInDays: ApiKeysController.daysIn(rawValue.trim())};
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // parse the optional day count from a form input; empty means non-expiring.
    private static daysIn(text: string): number | null {
        let result: number | null = null;
        if (text !== "") {
            result = Number(text);
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract role names from a single form string or checkbox array.
    private static roleNamesIn(value: unknown): string[] {
        let rawItems: string[];
        if (Array.isArray(value)) {
            rawItems = value.map((item) => String(item));
        }
        else {
            rawItems = [String(value ?? "")];
        }
        const result: string[] = rawItems
            .flatMap((entry) => entry.split(/[\s,]+/))
            .filter((name) => name !== "");
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // summarize a list of repository publish paths for compact badges and sentences.
    private static summarizeRepositoryPaths(repositoryPaths: readonly string[]): string {
        let result: string = "none";
        if (repositoryPaths.includes("/")) {
            result = "all repositories (/)";
        }
        else if (repositoryPaths.length > 0) {
            result = repositoryPaths.join(", ");
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // format one key row for the personal or server-wide inventory table, including resolved publish capability.
    private static rowOf(
        key: ApiKeyRecord,
        owner: UserRecord | null,
        ownerAccess: ResolvedRoleAccess,
        actingUser: UserRecord,
        isAdministrator: boolean,
        now: Date,
        csrfToken: string,
    ): KeyRowView {
        const isOwnerServiceAccount: boolean = owner?.issuer === UserRecord.SERVICE_ISSUER;
        const isExpired: boolean = key.isExpired(now);
        const effectivePaths: string[] = key.isReadOnly ? [] : ownerAccess.repositoryPaths;
        const canPublish: boolean = effectivePaths.length > 0;
        const publishScopeSummary: string = ApiKeysController.summarizeRepositoryPaths(effectivePaths);
        const ownerRoleNames: string[] = ownerAccess.roleNames;
        const canRegenerate: boolean = ApiKeysController.canRegenerateKey(
            actingUser,
            isAdministrator,
            key,
            owner,
        );
        const result: KeyRowView = {
            id: key.id,
            prefix: key.prefix,
            name: key.name,
            ownerName: owner?.displayName ?? "unknown user",
            ownerUsername: owner?.username ?? "",
            isOwnerServiceAccount,
            ownerKindAttr: isOwnerServiceAccount ? "service" : "personal",
            publishAccessAttr: canPublish ? "publish" : "readonly",
            statusAttr: isExpired ? "expired" : "active",
            isReadOnly: key.isReadOnly,
            canPublish,
            publishScopeSummary,
            ownerRoleNames,
            hasOwnerRoles: ownerRoleNames.length > 0,
            created: timeViewModule.formatTime(key.createdAt),
            expires: timeViewModule.formatTime(key.expiresAt),
            isExpired,
            lastUsed: timeViewModule.formatTime(key.lastUsedAt),
            canRegenerate,
            csrfToken,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // describe what one role confers and whether it grants write capabilities that a read-only ceiling suppresses.
    private static describeRoleGrants(
        roleName: string,
        roleRecord: RoleRecord | undefined,
        rules: GrantRule[],
    ): RoleGrantDescription {
        let grantsSummary: string = "no permission rules";
        let hasWriteGrant: boolean = false;
        if (roleName === RoleRecord.ADMINISTRATORS) {
            grantsSummary = "server administration (browser UI only; does not grant publishing)";
            hasWriteGrant = false;
        }
        else if (roleRecord?.isGenerated() === true) {
            const repositoryPath: string | null = GeneratedRoles.repositoryPathOf(roleRecord);
            if (repositoryPath === "/") {
                grantsSummary = "publish on all repositories (/)";
                hasWriteGrant = true;
            }
            else if (repositoryPath !== null) {
                grantsSummary = `publish on ${repositoryPath}`;
                hasWriteGrant = true;
            }
            else {
                grantsSummary = roleRecord.description;
            }
        }
        else {
            const grants: GrantJsonType[] = GrantRule.grantsFor(rules, [roleName]);
            if (grants.length > 0) {
                const descriptions: string[] = grants.map((grant) => {
                    let text: string;
                    if (grant.permission === "admin") {
                        text = "server administration (browser UI only; does not grant publishing)";
                    }
                    else {
                        const targetPath: string = grant.path ?? "/";
                        text = targetPath === "/" ? "publish on all repositories (/)" : `publish on ${targetPath}`;
                    }
                    return text;
                });
                grantsSummary = descriptions.join("; ");
                hasWriteGrant = grants.some((grant) => grant.permission === "publish");
            }
        }
        const result: RoleGrantDescription = {
            grantsSummary,
            hasWriteGrant,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the effective ALLOW/BLOCK capability checklist for an inspected API key.
    private static permissionChecksFor(
        ownerUsername: string,
        isOwnerDisabled: boolean,
        isExpired: boolean,
        isReadOnly: boolean,
        ownerAccess: ResolvedRoleAccess,
    ): KeyPermissionCheckView[] {
        const result: KeyPermissionCheckView[] = [];
        const isUsable: boolean = !isOwnerDisabled && !isExpired;
        if (isUsable) {
            result.push({
                statusLabel: "ALLOW",
                badgeTone: "success",
                summary: "Consume and download packages across Maven, npm, NuGet, PyPI, Generic, and Containers",
            });
            result.push({
                statusLabel: "ALLOW",
                badgeTone: "success",
                summary: "Download version-matched agent skills (/api/skills.tar.gz) and call read-only MCP tools (/mcp)",
            });
            if (isReadOnly) {
                result.push({
                    statusLabel: "BLOCK",
                    badgeTone: "failure",
                    summary: "Publish packages, push container images, or commit upload transactions (capped by this key's read-only ceiling)",
                });
            }
            else if (ownerAccess.repositoryPaths.length > 0) {
                const scopeText: string = ApiKeysController.summarizeRepositoryPaths(ownerAccess.repositoryPaths);
                const roleText: string = ownerAccess.roleNames.join(", ");
                result.push({
                    statusLabel: "ALLOW",
                    badgeTone: "success",
                    summary: `Publish packages, push container images, and commit upload transactions on ${scopeText} (via ${roleText})`,
                });
            }
            else if (ownerAccess.isAdmin) {
                result.push({
                    statusLabel: "BLOCK",
                    badgeTone: "failure",
                    summary: `Publish packages, push container images, or commit upload transactions (${ownerUsername} holds administrative access only; assign a publish:* role to allow publishing)`,
                });
            }
            else {
                result.push({
                    statusLabel: "BLOCK",
                    badgeTone: "failure",
                    summary: `Publish packages, push container images, or commit upload transactions (${ownerUsername} holds no publish roles)`,
                });
            }
        }
        else {
            const inactiveReason: string = isOwnerDisabled ? `account ${ownerUsername} is disabled` : "this key has expired";
            result.push({
                statusLabel: "BLOCK",
                badgeTone: "failure",
                summary: `Download packages, sync skills, or call MCP tools (refused with 401 because ${inactiveReason})`,
            });
            result.push({
                statusLabel: "BLOCK",
                badgeTone: "failure",
                summary: `Publish packages, push container images, or commit upload transactions (refused with 401 because ${inactiveReason})`,
            });
        }
        result.push({
            statusLabel: "BLOCK",
            badgeTone: "failure",
            summary: "Sign in to browser pages or /admin/* settings (API keys authenticate package clients, CLI, /api/*, and /mcp only)",
        });
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // format one audit log entity for the per-key activity table.
    private static auditEventViewOf(event: AuditLogEntity): KeyAuditEventView {
        let statusTone: string = "queued";
        if (event.statusCode !== null) {
            if (event.statusCode >= 200 && event.statusCode < 300) {
                statusTone = "success";
            }
            else if (event.statusCode >= 300 && event.statusCode < 500) {
                statusTone = "running";
            }
            else if (event.statusCode >= 500) {
                statusTone = "failure";
            }
        }
        const statusLabel: string = event.statusCode !== null ? String(event.statusCode) : "-";
        const methodPart: string = event.method ?? "";
        const pathPart: string = event.path ?? "";
        const combinedRequest: string = `${methodPart} ${pathPart}`.trim();
        const requestSummary: string = combinedRequest !== "" ? combinedRequest : "-";
        const typePart: string = event.resourceType ?? "";
        const idPart: string = event.resourceId ?? "";
        const combinedResource: string = `${typePart} ${idPart}`.trim();
        const resourceSummary: string = combinedResource !== "" ? combinedResource : "-";
        const result: KeyAuditEventView = {
            timestamp: timeViewModule.formatTime(event.ts),
            action: event.action,
            requestSummary,
            resourceSummary,
            statusTone,
            statusLabel,
        };
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // creates and revokes API keys.
    private readonly apiKeyService: ApiKeyService;
    // shipped agent skills archive offered for download from /account/keys/skills.tar.gz.
    private readonly skillsArchive: SkillsArchive;
    // renders templates inside PackRat's shared shell.
    private readonly pageRenderer: PageRenderer;
    // inventory, new-key workbench, and key-detail inspector templates.
    private readonly inventoryTemplate: PageTemplate<KeysInventoryView>;
    private readonly newKeyTemplate: PageTemplate<NewKeyFormView>;
    private readonly detailTemplate: PageTemplate<KeyDetailView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(apiKeyService: ApiKeyService, skillsArchive: SkillsArchive, pageRenderer: PageRenderer) {
        this.apiKeyService = apiKeyService;
        this.skillsArchive = skillsArchive;
        this.pageRenderer = pageRenderer;
        this.inventoryTemplate = pageRenderer.template<KeysInventoryView>("auth/account-keys.html");
        this.newKeyTemplate = pageRenderer.template<NewKeyFormView>("auth/account-key-new.html");
        this.detailTemplate = pageRenderer.template<KeyDetailView>("auth/account-key-detail.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the /account/keys and /api/whoami routes and return the Express router.
    public createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/account/keys", this.index.bind(this));
        result.get("/account/keys/new", this.newKeyForm.bind(this));
        result.get("/account/keys/skills.tar.gz", this.downloadSkills.bind(this));
        result.get("/account/keys/:keyId", this.detail.bind(this));
        result.post("/account/keys", this.create.bind(this));
        result.post("/account/keys/service-accounts", this.createServiceAccount.bind(this));
        result.post("/account/keys/:keyId/regenerate", this.regenerate.bind(this));
        result.post("/account/keys/:keyId/revoke", this.revoke.bind(this));
        result.get("/api/whoami", this.whoami.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /account/keys: render the signed-in user's keys and (for administrators) every key on the server.
    private async index(req: Request, res: Response): Promise<void> {
        await this.runInventoryAction(req, res, async () => null);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /account/keys/new: render the two-column New API Key workbench.
    private async newKeyForm(req: Request, res: Response): Promise<void> {
        const currentUser: UserRecord | undefined = req.authUser;
        if (currentUser !== undefined) {
            let requestedUserId: string = currentUser.id;
            if (typeof req.query.userId === "string") {
                const trimmedUserId: string = req.query.userId.trim();
                if (trimmedUserId !== "") {
                    requestedUserId = trimmedUserId;
                }
            }
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);
            const view: NewKeyFormView = await requestEntityManager.transactional(
                (entityManager: EntityManager) => this.newKeyFormViewOf(
                    entityManager,
                    req,
                    currentUser,
                    "",
                    "90",
                    requestedUserId,
                    null,
                    null,
                ),
            );
            this.sendNewKeyForm(req, res, view, 200);
        }
        else {
            res.status(403).send("Forbidden");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /account/keys/skills.tar.gz: download the shipped agent skills archive for a signed-in browser user.
    private downloadSkills(_req: Request, res: Response): void {
        SkillsController.sendArchive(res, this.skillsArchive);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /account/keys/:keyId: inspect an existing API key's effective permissions, role trace, and recent activity.
    private async detail(req: Request, res: Response): Promise<void> {
        const currentUser: UserRecord | undefined = req.authUser;
        if (currentUser !== undefined) {
            const keyId: string = routeParams.routeParam(req, "keyId");
            const isAdministrator: boolean = req.auth?.isAdmin === true;
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);
            const lookup: KeyDetailLookup = await requestEntityManager.transactional(
                (entityManager: EntityManager) => this.keyDetailLookupOf(
                    entityManager,
                    req,
                    currentUser,
                    isAdministrator,
                    keyId,
                    null,
                    null,
                    null,
                ),
            );
            if (lookup.status === "found") {
                if (lookup.view !== null) {
                    this.sendKeyDetail(req, res, lookup.view, 200);
                }
                else {
                    res.status(404).send("Unknown API key.");
                }
            }
            else if (lookup.status === "forbidden") {
                res.status(403).send("Forbidden");
            }
            else {
                res.status(404).send("Unknown API key.");
            }
        }
        else {
            res.status(403).send("Forbidden");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /account/keys: mint a personal or service-account key and reveal its secret once.
    private async create(req: Request, res: Response): Promise<void> {
        const currentUser: UserRecord | undefined = req.authUser;
        if (currentUser !== undefined) {
            const isAdministrator: boolean = req.auth?.isAdmin === true;
            const rawName: string = typeof req.body?.name === "string" ? req.body.name : "";
            let rawDays: string = "";
            if (typeof req.body?.expiresInDays === "string") {
                rawDays = req.body.expiresInDays.trim();
            }
            let chosenUserId: string = "";
            if (typeof req.body?.userId === "string") {
                chosenUserId = req.body.userId.trim();
            }
            const isExplicitFull: boolean = req.body?.ceiling === "full";
            const isExplicitReadonly: boolean = req.body?.ceiling === "readonly" || req.body?.isReadOnly === "on";
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);

            try {
                const view: KeysInventoryView = await requestEntityManager.transactional(
                    async (entityManager: EntityManager): Promise<KeysInventoryView> => {
                        let owner: UserRecord = currentUser;
                        if (chosenUserId !== "") {
                            owner = await UserRecord.findByIdOrRefuse(entityManager, chosenUserId);
                        }
                        const isOwnerServiceAccount: boolean = owner.issuer === UserRecord.SERVICE_ISSUER;
                        let effectiveReadOnly: boolean = !isOwnerServiceAccount;
                        if (isExplicitFull) {
                            effectiveReadOnly = false;
                        }
                        else if (isExplicitReadonly) {
                            effectiveReadOnly = true;
                        }
                        const keyRequest: ApiKeyRequest = {
                            name: rawName,
                            expiresInDays: ApiKeysController.daysIn(rawDays),
                            isReadOnly: effectiveReadOnly,
                        };
                        const newApiKey: NewApiKey = this.apiKeyService.createKey(
                            entityManager,
                            currentUser,
                            owner,
                            isAdministrator,
                            keyRequest,
                        );
                        const newKeyView: NewKeyView = ApiKeysController.newKeyViewOf(newApiKey, false);
                        return this.inventoryViewOf(entityManager, req, currentUser, null, newKeyView);
                    },
                );
                this.sendInventory(req, res, view, 200);
            }
            catch (error: unknown) {
                if (error instanceof AuthError) {
                    const selectedId: string = chosenUserId !== "" ? chosenUserId : currentUser.id;
                    let submittedReadOnly: boolean | null = null;
                    if (isExplicitFull) {
                        submittedReadOnly = false;
                    }
                    else if (isExplicitReadonly) {
                        submittedReadOnly = true;
                    }
                    const formView: NewKeyFormView = await requestEntityManager.transactional(
                        (entityManager: EntityManager) => this.newKeyFormViewOf(
                            entityManager,
                            req,
                            currentUser,
                            rawName,
                            rawDays,
                            selectedId,
                            submittedReadOnly,
                            error.message,
                        ),
                    );
                    this.sendNewKeyForm(req, res, formView, 400);
                }
                else {
                    throw error;
                }
            }
        }
        else {
            res.status(403).send("Forbidden");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /account/keys/service-accounts: create a service account with optional initial roles.
    private async createServiceAccount(req: Request, res: Response): Promise<void> {
        await this.runInventoryAction(req, res, async (entityManager: EntityManager): Promise<NewKeyView | null> => {
            const isAdministrator: boolean = req.auth?.isAdmin === true;
            if (!isAdministrator) {
                throw new AuthError("forbidden", "Only administrators may create service accounts.");
            }
            const rawRoles: string[] = ApiKeysController.roleNamesIn(req.body?.roleNames);
            const roleNames: string[] = RoleRecord.sanitizeRoleNames(rawRoles);
            const roles: RoleRecord[] = await RoleRecord.listByNamesOrRefuse(entityManager, roleNames);
            const accountInput: ServiceAccountInput = {
                username: typeof req.body?.username === "string" ? req.body.username : "",
                displayName: typeof req.body?.displayName === "string" ? req.body.displayName : "",
            };
            const serviceAccount: UserRecord = await UserRecord.createServiceAccount(entityManager, accountInput);
            await UserRoleRecord.setUserRoles(entityManager, serviceAccount, roles);
            return null;
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /account/keys/:keyId/regenerate: replace an existing key's secret in place and reveal the new secret once.
    private async regenerate(req: Request, res: Response): Promise<void> {
        const shouldReturnToDetail: boolean = req.body?.returnTo === "detail";
        if (shouldReturnToDetail) {
            await this.regenerateOnDetail(req, res);
        }
        else {
            const options: ApiKeyRotateOptions = ApiKeysController.rotateOptionsFromBody(req.body);
            await this.runInventoryAction(
                req,
                res,
                async (entityManager: EntityManager, currentUser: UserRecord): Promise<NewKeyView | null> => {
                    const keyId: string = routeParams.routeParam(req, "keyId");
                    const isAdministrator: boolean = req.auth?.isAdmin === true;
                    const rotated: NewApiKey = await this.rotateKeyById(
                        entityManager,
                        currentUser,
                        isAdministrator,
                        keyId,
                        options,
                    );
                    const result: NewKeyView = ApiKeysController.newKeyViewOf(rotated, true);
                    return result;
                },
            );
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /account/keys/:keyId/revoke: revoke an API key.
    private async revoke(req: Request, res: Response): Promise<void> {
        await this.runInventoryAction(
            req,
            res,
            async (entityManager: EntityManager, currentUser: UserRecord): Promise<NewKeyView | null> => {
                const keyId: string = routeParams.routeParam(req, "keyId");
                const isAdministrator: boolean = req.auth?.isAdmin === true;
                await this.apiKeyService.revokeKey(entityManager, currentUser, isAdministrator, keyId);
                return null;
            },
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /api/whoami: return the authenticated API key's metadata, owner, ceiling, and effective publish permissions.
    private async whoami(req: Request, res: Response): Promise<void> {
        const actor: Actor | undefined = req.auth;
        const hasApiKeyActor: boolean = actor !== undefined
            && actor.kind === "api_key_user"
            && actor.apiKeyId !== undefined
            && actor.userId !== undefined;
        if (hasApiKeyActor && actor !== undefined && actor.apiKeyId !== undefined && actor.userId !== undefined) {
            const apiKeyId: string = actor.apiKeyId;
            const ownerId: string = actor.userId;
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);
            const payload: ApiKeyWhoamiJsonType | null = await requestEntityManager.transactional(
                async (entityManager: EntityManager): Promise<ApiKeyWhoamiJsonType | null> => {
                    let report: ApiKeyWhoamiJsonType | null = null;
                    const key: ApiKeyRecord | null = await ApiKeyRecord.findById(entityManager, apiKeyId);
                    const owner: UserRecord | null = await UserRecord.findById(entityManager, ownerId);
                    if (key !== null && owner !== null) {
                        let expiresAt: string | null = null;
                        if (key.expiresAt !== null) {
                            expiresAt = key.expiresAt.toISOString();
                        }
                        let lastUsedAt: string | null = null;
                        if (key.lastUsedAt !== null) {
                            lastUsedAt = key.lastUsedAt.toISOString();
                        }
                        report = {
                            key: {
                                id: key.id,
                                name: key.name,
                                prefix: key.prefix,
                                isReadOnly: key.isReadOnly,
                                createdAt: key.createdAt.toISOString(),
                                expiresAt,
                                lastUsedAt,
                            },
                            owner: {
                                userId: owner.id,
                                username: owner.username,
                                displayName: owner.displayName,
                                isServiceAccount: owner.issuer === UserRecord.SERVICE_ISSUER,
                            },
                            permissions: {
                                roleNames: actor.roleNames,
                                isAdmin: actor.isAdmin,
                                canPublish: actor.repositoryPaths.length > 0,
                                repositoryPaths: actor.repositoryPaths,
                            },
                        };
                    }
                    return report;
                },
            );
            if (payload !== null) {
                res.json(payload);
            }
            else {
                res.status(401).json({error: "Unauthorized"});
            }
        }
        else {
            res.status(401).json({error: "Unauthorized"});
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // rotate a key from /account/keys/:keyId and re-render the detail page with the one-time secret reveal banner.
    private async regenerateOnDetail(req: Request, res: Response): Promise<void> {
        const currentUser: UserRecord | undefined = req.authUser;
        if (currentUser !== undefined) {
            const keyId: string = routeParams.routeParam(req, "keyId");
            const isAdministrator: boolean = req.auth?.isAdmin === true;
            const options: ApiKeyRotateOptions = ApiKeysController.rotateOptionsFromBody(req.body);
            let submittedDaysOverride: string | null = null;
            if (typeof req.body?.expiresInDays === "string") {
                submittedDaysOverride = req.body.expiresInDays.trim();
            }
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);

            try {
                const lookup: KeyDetailLookup = await requestEntityManager.transactional(
                    async (entityManager: EntityManager): Promise<KeyDetailLookup> => {
                        let outcome: KeyDetailLookup = {
                            status: "not_found",
                            view: null,
                        };
                        const existing: ApiKeyRecord | null = await ApiKeyRecord.findById(entityManager, keyId);
                        if (existing !== null) {
                            const isOwnKey: boolean = existing.userId === currentUser.id;
                            const canViewKey: boolean = isOwnKey || isAdministrator;
                            if (canViewKey) {
                                const rotated: NewApiKey = await this.rotateKeyById(
                                    entityManager,
                                    currentUser,
                                    isAdministrator,
                                    keyId,
                                    options,
                                );
                                const newKeyView: NewKeyView = ApiKeysController.newKeyViewOf(rotated, true);
                                outcome = await this.keyDetailLookupOf(
                                    entityManager,
                                    req,
                                    currentUser,
                                    isAdministrator,
                                    keyId,
                                    newKeyView,
                                    null,
                                    null,
                                );
                            }
                            else {
                                outcome = {
                                    status: "forbidden",
                                    view: null,
                                };
                            }
                        }
                        return outcome;
                    },
                );
                if (lookup.status === "found") {
                    if (lookup.view !== null) {
                        this.sendKeyDetail(req, res, lookup.view, 200);
                    }
                    else {
                        res.status(404).send("Unknown API key.");
                    }
                }
                else if (lookup.status === "forbidden") {
                    res.status(403).send("Forbidden");
                }
                else {
                    res.status(404).send("Unknown API key.");
                }
            }
            catch (error: unknown) {
                if (error instanceof AuthError) {
                    const fallbackLookup: KeyDetailLookup = await requestEntityManager.transactional(
                        (entityManager: EntityManager) => this.keyDetailLookupOf(
                            entityManager,
                            req,
                            currentUser,
                            isAdministrator,
                            keyId,
                            null,
                            error.message,
                            submittedDaysOverride,
                        ),
                    );
                    if (fallbackLookup.status === "found" && fallbackLookup.view !== null) {
                        const errorStatus: number = error.reason === "forbidden" ? 403 : 400;
                        this.sendKeyDetail(req, res, fallbackLookup.view, errorStatus);
                    }
                    else if (fallbackLookup.status === "forbidden") {
                        res.status(403).send("Forbidden");
                    }
                    else {
                        res.status(404).send("Unknown API key.");
                    }
                }
                else {
                    throw error;
                }
            }
        }
        else {
            res.status(403).send("Forbidden");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // load the target key and its owner inside the caller's transaction and rotate its secret in place.
    private async rotateKeyById(
        entityManager: EntityManager,
        actingUser: UserRecord,
        isAdministrator: boolean,
        keyId: string,
        options: ApiKeyRotateOptions,
    ): Promise<NewApiKey> {
        const key: ApiKeyRecord | null = await ApiKeyRecord.findById(entityManager, keyId);
        if (key === null) {
            throw new AuthError("not_found", "There is no such API key.");
        }
        const owner: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, key.userId);
        const result: NewApiKey = this.apiKeyService.rotateKey(
            entityManager,
            actingUser,
            owner,
            key,
            isAdministrator,
            options,
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // run an inventory mutation and read the updated inventory in one transaction, rendering after commit.
    private async runInventoryAction(
        req: Request,
        res: Response,
        action: (entityManager: EntityManager, currentUser: UserRecord) => Promise<NewKeyView | null>,
    ): Promise<void> {
        const currentUser: UserRecord | undefined = req.authUser;
        if (currentUser !== undefined) {
            const requestEntityManager: EntityManager = requestEntityManagers.entityManagerOf<EntityManager>(res);
            try {
                const view: KeysInventoryView = await requestEntityManager.transactional(
                    async (entityManager: EntityManager): Promise<KeysInventoryView> => {
                        const newKey: NewKeyView | null = await action(entityManager, currentUser);
                        return this.inventoryViewOf(entityManager, req, currentUser, null, newKey);
                    },
                );
                this.sendInventory(req, res, view, 200);
            }
            catch (error: unknown) {
                if (error instanceof AuthError) {
                    const view: KeysInventoryView = await requestEntityManager.transactional(
                        (entityManager: EntityManager) => this.inventoryViewOf(
                            entityManager,
                            req,
                            currentUser,
                            error.message,
                            null,
                        ),
                    );
                    this.sendInventory(req, res, view, 400);
                }
                else {
                    throw error;
                }
            }
        }
        else {
            res.status(403).send("Forbidden");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the /account/keys inventory view inside the caller's transaction with batch queries (no N+1).
    private async inventoryViewOf(
        entityManager: EntityManager,
        req: Request,
        currentUser: UserRecord,
        error: string | null,
        newKey: NewKeyView | null,
    ): Promise<KeysInventoryView> {
        const csrfToken: string = req.loginSession?.csrfToken ?? "";
        const isAdministrator: boolean = req.auth?.isAdmin === true;
        const ownKeys: ApiKeyRecord[] = await ApiKeyRecord.listByUser(entityManager, currentUser.id);
        let allKeys: ApiKeyRecord[] = [];
        if (isAdministrator) {
            allKeys = await ApiKeyRecord.listAll(entityManager);
        }

        const listedKeys: ApiKeyRecord[] = isAdministrator ? allKeys : ownKeys;
        const listedOwnerIds: string[] = listedKeys.map((key) => key.userId);
        const keyOwners: Map<string, UserRecord> = await UserRecord.listByIds(entityManager, listedOwnerIds);
        const distinctOwners: UserRecord[] = [...keyOwners.values()];
        const ownerRolesByUserId: Map<string, string[]> = await Permissions.roleNamesByUsers(
            entityManager,
            distinctOwners,
        );
        const ruleJsons: GrantRuleJsonType[] = await GrantRuleRecord.listRules(entityManager);
        const rules: GrantRule[] = ruleJsons.map((item) => GrantRule.fromJson(item));
        const allRoles: RoleRecord[] = await RoleRecord.listAll(entityManager);
        const generatedRoles: RoleRecord[] = allRoles.filter((role) => role.isGenerated());
        const generatedByName: Map<string, RoleRecord> = new Map(generatedRoles.map((role) => [role.name, role]));

        const accessByUserId: Map<string, ResolvedRoleAccess> = new Map();
        for (const owner of distinctOwners) {
            const roleNames: string[] = ownerRolesByUserId.get(owner.id) ?? [];
            const resolved: ResolvedRoleAccess = Permissions.resolveFromLoaded(roleNames, rules, generatedByName);
            accessByUserId.set(owner.id, resolved);
        }
        const emptyAccess: ResolvedRoleAccess = {
            roleNames: [],
            isAdmin: false,
            repositoryPaths: [],
        };

        const now: Date = new Date();
        const ownRows: KeyRowView[] = ownKeys.map((key) => ApiKeysController.rowOf(
            key,
            keyOwners.get(key.userId) ?? null,
            accessByUserId.get(key.userId) ?? emptyAccess,
            currentUser,
            isAdministrator,
            now,
            csrfToken,
        ));
        const allRows: KeyRowView[] = allKeys.map((key) => ApiKeysController.rowOf(
            key,
            keyOwners.get(key.userId) ?? null,
            accessByUserId.get(key.userId) ?? emptyAccess,
            currentUser,
            isAdministrator,
            now,
            csrfToken,
        ));
        const result: KeysInventoryView = {
            isAdministrator,
            ownKeys: ownRows,
            hasOwnKeys: ownRows.length > 0,
            allKeys: allRows,
            hasAllKeys: allRows.length > 0,
            newKey,
            address: requestOrigin.originOf(req),
            csrfToken,
            error,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build the /account/keys/new workbench view inside the caller's transaction with batch queries (no N+1).
    private async newKeyFormViewOf(
        entityManager: EntityManager,
        req: Request,
        currentUser: UserRecord,
        name: string,
        expiresInDaysText: string,
        selectedUserId: string,
        isReadOnlyOverride: boolean | null,
        error: string | null,
    ): Promise<NewKeyFormView> {
        const isAdministrator: boolean = req.auth?.isAdmin === true;
        const candidateUsers: UserRecord[] = [currentUser];
        if (isAdministrator) {
            const allUsers: UserRecord[] = await UserRecord.listAll(entityManager);
            for (const candidate of allUsers) {
                const isServiceIssuer: boolean = candidate.issuer === UserRecord.SERVICE_ISSUER;
                const isActiveServiceAccount: boolean = isServiceIssuer && !candidate.isDisabled;
                if (isActiveServiceAccount) {
                    candidateUsers.push(candidate);
                }
            }
        }

        const selectedCandidate: UserRecord | undefined = candidateUsers.find(
            (candidate) => candidate.id === selectedUserId,
        );
        const effectiveSelectedOwner: UserRecord = selectedCandidate ?? currentUser;
        const effectiveSelectedId: string = effectiveSelectedOwner.id;
        const isSelectedServiceAccount: boolean = effectiveSelectedOwner.issuer === UserRecord.SERVICE_ISSUER;
        const isReadOnly: boolean = isReadOnlyOverride !== null ? isReadOnlyOverride : !isSelectedServiceAccount;
        const roleNamesByUser: Map<string, string[]> = await Permissions.roleNamesByUsers(
            entityManager,
            candidateUsers,
        );
        const ruleJsons: GrantRuleJsonType[] = await GrantRuleRecord.listRules(entityManager);
        const rules: GrantRule[] = ruleJsons.map((item) => GrantRule.fromJson(item));
        const allRoles: RoleRecord[] = await RoleRecord.listAll(entityManager);
        const generatedList: RoleRecord[] = allRoles.filter((role) => role.isGenerated());
        const generatedByName: Map<string, RoleRecord> = new Map(generatedList.map((role) => [role.name, role]));

        const owners: OwnerCardView[] = candidateUsers.map((candidate) => {
            const roleNames: string[] = roleNamesByUser.get(candidate.id) ?? [];
            const access: ResolvedRoleAccess = Permissions.resolveFromLoaded(roleNames, rules, generatedByName);
            const isServiceAccount: boolean = candidate.issuer === UserRecord.SERVICE_ISSUER;
            let kindBadge: string = "local";
            if (isServiceAccount) {
                kindBadge = "service account";
            }
            else if (candidate.issuer !== UserRecord.LOCAL_ISSUER) {
                kindBadge = "OIDC";
            }
            const displayName: string = candidate.id === currentUser.id
                ? `Myself (${candidate.username})`
                : candidate.displayName;
            let rolesSummary: string = "no roles";
            if (roleNames.length > 0) {
                rolesSummary = roleNames.join(", ");
            }
            const publishPathsSummary: string = ApiKeysController.summarizeRepositoryPaths(access.repositoryPaths);
            return {
                id: candidate.id,
                displayName,
                username: candidate.username,
                kindBadge,
                isServiceAccount,
                rolesSummary,
                publishPathsSummary,
                canPublish: access.repositoryPaths.length > 0,
                canAdmin: access.isAdmin,
                isSelected: candidate.id === effectiveSelectedId,
            };
        });

        const result: NewKeyFormView = {
            isAdministrator,
            name,
            expiresInDaysText,
            isReadOnly,
            owners,
            address: requestOrigin.originOf(req),
            csrfToken: req.loginSession?.csrfToken ?? "",
            error,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // load an API key's effective permissions, role/OIDC trace, and recent audit activity inside one transaction.
    private async keyDetailLookupOf(
        entityManager: EntityManager,
        req: Request,
        currentUser: UserRecord,
        isAdministrator: boolean,
        keyId: string,
        newKey: NewKeyView | null,
        error: string | null,
        expiresInDaysOverride: string | null,
    ): Promise<KeyDetailLookup> {
        let result: KeyDetailLookup = {
            status: "not_found",
            view: null,
        };
        const key: ApiKeyRecord | null = await ApiKeyRecord.findById(entityManager, keyId);
        if (key !== null) {
            const isOwnKey: boolean = key.userId === currentUser.id;
            const canViewKey: boolean = isOwnKey || isAdministrator;
            if (canViewKey) {
                const relatedUsers: Map<string, UserRecord> = await UserRecord.listByIds(
                    entityManager,
                    [key.userId, key.createdBy],
                );
                const owner: UserRecord | null = relatedUsers.get(key.userId) ?? null;
                const creator: UserRecord | null = relatedUsers.get(key.createdBy) ?? null;
                const view: KeyDetailView = await this.buildKeyDetailView(
                    entityManager,
                    req,
                    currentUser,
                    isAdministrator,
                    key,
                    owner,
                    creator,
                    newKey,
                    error,
                    expiresInDaysOverride,
                );
                result = {
                    status: "found",
                    view,
                };
            }
            else {
                result = {
                    status: "forbidden",
                    view: null,
                };
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // assemble the KeyDetailView once authorization and owner records have been loaded.
    private async buildKeyDetailView(
        entityManager: EntityManager,
        req: Request,
        currentUser: UserRecord,
        isAdministrator: boolean,
        key: ApiKeyRecord,
        owner: UserRecord | null,
        creator: UserRecord | null,
        newKey: NewKeyView | null,
        error: string | null,
        expiresInDaysOverride: string | null,
    ): Promise<KeyDetailView> {
        const ruleJsons: GrantRuleJsonType[] = await GrantRuleRecord.listRules(entityManager);
        const rules: GrantRule[] = ruleJsons.map((item) => GrantRule.fromJson(item));
        const allRoles: RoleRecord[] = await RoleRecord.listAll(entityManager);
        const roleByName: Map<string, RoleRecord> = new Map(allRoles.map((role) => [role.name, role]));
        const roleNameById: Map<string, string> = new Map(allRoles.map((role) => [role.id, role.name]));
        const generatedRoles: RoleRecord[] = allRoles.filter((role) => role.isGenerated());
        const generatedByName: Map<string, RoleRecord> = new Map(generatedRoles.map((role) => [role.name, role]));

        let directRoleNames: string[] = [];
        if (owner !== null) {
            directRoleNames = await UserRoleRecord.roleNamesByUser(entityManager, owner.id);
        }
        const directSet: Set<string> = new Set(directRoleNames);
        const isOwnerLocal: boolean = owner?.issuer === AuthService.LOCAL;
        const isOwnerServiceAccount: boolean = owner?.issuer === AuthService.SERVICE;
        const isExternalIssuer: boolean = !isOwnerLocal && !isOwnerServiceAccount;
        const isOwnerOidc: boolean = owner !== null && isExternalIssuer;

        const oidcRoleSet: Set<string> = new Set();
        const oidcGroups: KeyOidcGroupTraceView[] = [];
        if (isOwnerOidc && owner !== null) {
            const providers: OidcProviderRecord[] = await OidcProviderRecord.listAll(entityManager);
            let matchedProvider: OidcProviderRecord | null = null;
            for (const provider of providers) {
                const isById: boolean = owner.providerId !== null && provider.id === owner.providerId;
                const isByIssuer: boolean = provider.toSettings().issuer === owner.issuer;
                const isFallbackIssuerMatch: boolean = matchedProvider === null && isByIssuer;
                const shouldSelectProvider: boolean = isById || isFallbackIssuerMatch;
                if (shouldSelectProvider) {
                    matchedProvider = provider;
                }
            }
            const mappings: RoleMappingRecord[] = await RoleMappingRecord.listAll(entityManager);
            const recordedGroups: string[] = owner.providerGroupNames ?? [];
            for (const groupName of recordedGroups) {
                let mappedRoleNames: string[] = [];
                if (matchedProvider !== null) {
                    const providerId: string = matchedProvider.id;
                    const matchingMappings: RoleMappingRecord[] = mappings.filter(
                        (mapping) => mapping.providerId === providerId && mapping.providerGroup === groupName,
                    );
                    const mappedRawNames: string[] = matchingMappings
                        .map((mapping) => roleNameById.get(mapping.roleId) ?? "")
                        .filter((name) => name !== "");
                    mappedRoleNames = [...new Set(mappedRawNames)].sort();
                }
                for (const roleName of mappedRoleNames) {
                    oidcRoleSet.add(roleName);
                }
                oidcGroups.push({
                    groupName,
                    mappedRoleNames,
                    isMapped: mappedRoleNames.length > 0,
                });
            }
        }

        const effectiveRoleNames: string[] = [...new Set([...oidcRoleSet, ...directSet])].sort();
        const ownerAccess: ResolvedRoleAccess = Permissions.resolveFromLoaded(
            effectiveRoleNames,
            rules,
            generatedByName,
        );
        const roleTraces: KeyRoleTraceView[] = effectiveRoleNames.map((roleName) => {
            const isDirect: boolean = directSet.has(roleName);
            const isViaOidc: boolean = oidcRoleSet.has(roleName);
            let sourceLabel: string = "direct";
            if (isViaOidc) {
                sourceLabel = isDirect ? "OIDC + direct" : "via OIDC";
            }
            const described: RoleGrantDescription = ApiKeysController.describeRoleGrants(
                roleName,
                roleByName.get(roleName),
                rules,
            );
            const isSuppressedByCeiling: boolean = key.isReadOnly && described.hasWriteGrant;
            return {
                roleName,
                sourceLabel,
                grantsSummary: described.grantsSummary,
                isSuppressedByCeiling,
            };
        });

        const now: Date = new Date();
        const isExpired: boolean = key.isExpired(now);
        const isOwnerDisabled: boolean = owner?.isDisabled === true;
        const isActive: boolean = !isExpired && !isOwnerDisabled;
        const canInheritOwnerPublishPaths: boolean = isActive && !key.isReadOnly;
        const effectiveRepositoryPaths: string[] = canInheritOwnerPublishPaths ? ownerAccess.repositoryPaths : [];
        const canPublish: boolean = effectiveRepositoryPaths.length > 0;
        const ownerName: string = owner?.displayName ?? "unknown user";
        const ownerUsername: string = owner?.username ?? key.userId;
        let ownerUrl: string | null = null;
        if (owner !== null) {
            if (isAdministrator) {
                ownerUrl = `/admin/users/${owner.id}`;
            }
            else if (owner.id === currentUser.id) {
                ownerUrl = "/account";
            }
        }
        const createdByLabel: string = creator !== null
            ? `${creator.displayName} (${creator.username})`
            : key.createdBy;

        const permissionChecks: KeyPermissionCheckView[] = ApiKeysController.permissionChecksFor(
            ownerUsername,
            isOwnerDisabled,
            isExpired,
            key.isReadOnly,
            ownerAccess,
        );
        const recentAuditEntities: AuditLogEntity[] = await AuditLogEntity.listRecent(
            entityManager,
            {actorApiKeyId: key.id},
            KEY_ACTIVITY_LIMIT_COUNT,
        );
        const auditEvents: KeyAuditEventView[] = recentAuditEntities.map(
            (event) => ApiKeysController.auditEventViewOf(event),
        );
        const canRegenerate: boolean = ApiKeysController.canRegenerateKey(
            currentUser,
            isAdministrator,
            key,
            owner,
        );
        const currentLifetimeDays: number | null = key.lifetimeDays(ApiKeyAuthentication.MAXIMUM_DAYS);
        const defaultDaysText: string = currentLifetimeDays !== null ? String(currentLifetimeDays) : "";
        const expiresInDaysText: string = expiresInDaysOverride !== null ? expiresInDaysOverride : defaultDaysText;

        const result: KeyDetailView = {
            id: key.id,
            name: key.name,
            prefix: key.prefix,
            ownerName,
            ownerUsername,
            ownerUrl,
            isOwnerServiceAccount,
            isOwnerOidc,
            isOwnerDisabled,
            isExpired,
            isActive,
            isReadOnly: key.isReadOnly,
            canPublish,
            effectiveRepositoryPaths,
            hasEffectivePaths: effectiveRepositoryPaths.length > 0,
            createdByLabel,
            created: timeViewModule.formatTime(key.createdAt),
            expires: timeViewModule.formatTime(key.expiresAt),
            lastUsed: timeViewModule.formatTime(key.lastUsedAt),
            permissionChecks,
            oidcGroups,
            hasOidcGroups: oidcGroups.length > 0,
            roleTraces,
            hasRoleTraces: roleTraces.length > 0,
            auditEvents,
            hasAuditEvents: auditEvents.length > 0,
            canRegenerate,
            expiresInDaysText,
            isLifetime30Days: expiresInDaysText === "30",
            isLifetime90Days: expiresInDaysText === "90",
            isLifetime365Days: expiresInDaysText === "365",
            isLifetimeNever: expiresInDaysText === "",
            newKey,
            error,
            isAdministrator,
            csrfToken: req.loginSession?.csrfToken ?? "",
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render the /account/keys inventory page inside the shared shell.
    private sendInventory(req: Request, res: Response, view: KeysInventoryView, status: number): void {
        res.status(status).type("html").send(this.pageRenderer.page({
            title: "API keys",
            content: this.inventoryTemplate.render(view),
            actor: req.auth,
            current: {moduleName: "account-keys"},
            breadcrumbs: [{label: "API keys"}],
        }));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render the /account/keys/new workbench inside the shared shell.
    private sendNewKeyForm(req: Request, res: Response, view: NewKeyFormView, status: number): void {
        res.status(status).type("html").send(this.pageRenderer.page({
            title: "New API key",
            content: this.newKeyTemplate.render(view),
            actor: req.auth,
            current: {moduleName: "account-keys"},
            breadcrumbs: [
                {
                    label: "API keys",
                    url: "/account/keys",
                },
                {label: "New API key"},
            ],
        }));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render the /account/keys/:keyId permissions and activity page inside the shared shell.
    private sendKeyDetail(req: Request, res: Response, view: KeyDetailView, status: number): void {
        res.status(status).type("html").send(this.pageRenderer.page({
            title: `API key — ${view.name}`,
            content: this.detailTemplate.render(view),
            actor: req.auth,
            current: {moduleName: "account-keys"},
            breadcrumbs: [
                {
                    label: "API keys",
                    url: "/account/keys",
                },
                {label: view.name},
            ],
        }));
    }
}
