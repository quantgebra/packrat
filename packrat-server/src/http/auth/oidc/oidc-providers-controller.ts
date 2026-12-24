// administrator pages for OIDC single sign-on providers, admin lockout coverage, and active permission rules, mounted
// at /admin/auth (and /auth/settings for backward compatibility).

import * as express from "express";
import type {NextFunction, Request, Response} from "express";
import type {EntityManager} from "@mikro-orm/sql";
import * as requestEntityManagers from "@quantgebra/barnowl-http/RequestEntityManagers.js";
import * as requestOrigin from "@quantgebra/barnowl-http/RequestOrigin.js";
import {AuthError} from "@quantgebra/barnowl-auth/AuthError.js";
import {OidcProviderRecord} from "@quantgebra/barnowl-auth/oidc/OidcProviderRecord.js";
import type {OidcProviderJsonType} from "@quantgebra/barnowl-auth/oidc/OidcProviderSettings.js";
import {UserRecord} from "@quantgebra/barnowl-auth/UserRecord.js";
import {RoleMappingRecord} from "@quantgebra/barnowl-rbac/RoleMappingRecord.js";
import {RoleRecord} from "@quantgebra/barnowl-rbac/RoleRecord.js";
import type {RoleService, RoleView} from "@quantgebra/barnowl-rbac/RoleService.js";
import {UserRoleRecord} from "@quantgebra/barnowl-rbac/UserRoleRecord.js";
import type {RuleService, RulesView, RuleView} from "@/core/auth/rule-service";
import * as providerInputModule from "@/http/auth/oidc/provider-input";
import type {ProviderInput} from "@/http/auth/oidc/provider-input";
import * as providerViewModule from "@/http/auth/oidc/provider-view";
import type {ProviderView} from "@/http/auth/oidc/provider-view";
import type {PageRenderer, PageTemplate} from "@/http/pages/page-renderer";
import * as routeParams from "@/http/route-params";

// =====================================================================================================================
// one OIDC group mapping that grants administrator access, displayed in the coverage strip.
type OidcAdminMappingView = {
    providerName: string;
    providerGroup: string;
    roleName: string;
};

// =====================================================================================================================
// one group-to-role mapping belonging to a single OIDC provider, shown on its edit page.
type ProviderGroupMappingView = {
    providerGroup: string;
    roleName: string;
};

// =====================================================================================================================
// preloaded provider state and group mappings read for the edit form.
type LoadedProviderEditState = {
    provider: ProviderView | undefined;
    providerMappings: ProviderGroupMappingView[];
};

// =====================================================================================================================
// view model for /admin/auth (and /auth/settings).
type ProviderSettingsView = {
    basePath: string;
    address: string;
    providers: ProviderView[];
    hasProviders: boolean;
    rules: RuleView[];
    activeLocalAdminCount: number;
    localAccountCount: number;
    oidcAdminMappings: OidcAdminMappingView[];
    oidcAdminMappingCount: number;
    hasOidcAdminMappings: boolean;
    isSingleAdminPath: boolean;
    notice: string | null;
    error: string | null;
    csrfToken: string;
};

// =====================================================================================================================
// view model for adding or editing an OIDC provider.
type ProviderFormView = ProviderInput & {
    basePath: string;
    address: string;
    heading: string;
    action: string;
    isNew: boolean;
    error: string | null;
    isSecretPresent: boolean;
    isLogoutNone: boolean;
    isLogoutStandard: boolean;
    isLogoutAuth0: boolean;
    hasAdvancedCustomizations: boolean;
    shouldOpenAdvanced: boolean;
    providerMappings: ProviderGroupMappingView[];
    hasProviderMappings: boolean;
    csrfToken: string;
};

// =====================================================================================================================
// serves OIDC provider configuration and administrative coverage overview.
export class OidcProvidersController {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // determine the mount base path (/admin/auth or /auth/settings) for links and redirects.
    private static basePathOf(req: Request): string {
        const result: string = req.baseUrl !== "" ? req.baseUrl : "/admin/auth";
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // extract a string field from a submitted form body.
    private static text(req: Request, name: string): string {
        const value: unknown = req.body?.[name];
        const result: string = typeof value === "string" ? value : "";
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build a ProviderInput from a submitted form body.
    private static providerInputOf(req: Request, routeName: string): ProviderInput {
        return {
            name: routeName || OidcProvidersController.text(req, "name"),
            label: OidcProvidersController.text(req, "label"),
            issuer: OidcProvidersController.text(req, "issuer"),
            clientId: OidcProvidersController.text(req, "clientId"),
            secret: OidcProvidersController.text(req, "secret"),
            scopes: OidcProvidersController.text(req, "scopes"),
            groupsClaim: OidcProvidersController.text(req, "groupsClaim"),
            usernameClaim: OidcProvidersController.text(req, "usernameClaim"),
            nameClaim: OidcProvidersController.text(req, "nameClaim"),
            emailClaim: OidcProvidersController.text(req, "emailClaim"),
            logout: OidcProvidersController.text(req, "logout"),
            isInsecureHttpAllowed: req.body?.isInsecureHttpAllowed === "on",
            authorizeParameters: OidcProvidersController.text(req, "authorizeParameters"),
        };
    }

    // -----------------------------------------------------------------------------------------------------------------
    // whether any field inside the collapsible advanced OIDC section differs from PackRat's defaults.
    private static hasAdvancedCustomizations(input: ProviderInput): boolean {
        const hasCustomUsername: boolean = input.usernameClaim.trim() !== "preferred_username";
        const hasCustomName: boolean = input.nameClaim.trim() !== "name";
        const hasCustomEmail: boolean = input.emailClaim.trim() !== "email";
        const hasCustomIdentityClaims: boolean = hasCustomUsername || hasCustomName || hasCustomEmail;
        const hasCustomLogout: boolean = input.logout !== "none" && input.logout !== "";
        const hasExtraParameters: boolean = input.authorizeParameters.trim() !== "";
        const hasTransportOrLogoutCustomization: boolean =
            hasCustomLogout || hasExtraParameters || input.isInsecureHttpAllowed;
        const result: boolean = hasCustomIdentityClaims || hasTransportOrLogoutCustomization;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // collects all group-to-role mappings configured for one OIDC provider name, sorted by group and role.
    private static mappingsForProvider(roles: RoleView[], providerName: string): ProviderGroupMappingView[] {
        const rawMappings: ProviderGroupMappingView[] = roles.flatMap((role) =>
            role.mappedFrom
                .filter((mapping) => mapping.providerName === providerName)
                .map((mapping) => ({
                    providerGroup: mapping.providerGroup,
                    roleName: role.name,
                })),
        );
        const result: ProviderGroupMappingView[] = rawMappings.sort(
            (left, right) =>
                left.providerGroup.localeCompare(right.providerGroup)
                || left.roleName.localeCompare(right.roleName),
        );
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // roles and provider-group mappings.
    private readonly roleService: RoleService;
    // custom permission rules.
    private readonly ruleService: RuleService;
    // renders settings inside PackRat's shared shell.
    private readonly pageRenderer: PageRenderer;
    // provider list and provider edit form templates.
    private readonly settingsTemplate: PageTemplate<ProviderSettingsView>;
    private readonly formTemplate: PageTemplate<ProviderFormView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(roleService: RoleService, ruleService: RuleService, pageRenderer: PageRenderer) {
        this.roleService = roleService;
        this.ruleService = ruleService;
        this.pageRenderer = pageRenderer;
        this.settingsTemplate = pageRenderer.template<ProviderSettingsView>("auth/provider-settings.html");
        this.formTemplate = pageRenderer.template<ProviderFormView>("auth/provider-form.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // connect the OIDC provider and compatibility role/mapping routes and return the Express router.
    public createRouter(): express.Router {
        const result: express.Router = express.Router();
        result.get("/", this.index.bind(this));
        result.get("/providers/new", this.newProvider.bind(this));
        result.post("/providers", this.saveProvider.bind(this, true));
        result.get("/providers/:name/edit", this.editProvider.bind(this));
        result.post("/providers/:name", this.saveProvider.bind(this, false));
        result.post("/providers/:name/delete", this.deleteProvider.bind(this));
        result.post("/roles", this.createRole.bind(this));
        result.post("/mappings", this.addMapping.bind(this));
        result.post("/mappings/delete", this.removeMapping.bind(this));
        result.post("/users/:id/roles", this.setUserRoles.bind(this));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /: render the Authentication overview, admin access coverage, OIDC providers, and permission rules.
    private async index(req: Request, res: Response): Promise<void> {
        const origin: string = requestOrigin.originOf(req);
        const basePath: string = OidcProvidersController.basePathOf(req);
        const view: ProviderSettingsView = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
            async (entityManager: EntityManager): Promise<ProviderSettingsView> => {
                const providers: ProviderView[] = await providerViewModule.listProviderViews(entityManager, origin);
                const rulesView: RulesView = await this.ruleService.view(entityManager);
                const roles: RoleView[] = await this.roleService.list(entityManager);
                const users: UserRecord[] = await UserRecord.listAll(entityManager);
                const activeLocalUsers: UserRecord[] = users.filter(
                    (user) => user.issuer === UserRecord.LOCAL_ISSUER && !user.isDisabled,
                );
                const localUserIds: string[] = activeLocalUsers.map((user) => user.id);
                const directRolesByUser: Map<string, string[]> = await UserRoleRecord.roleNamesByUsers(
                    entityManager,
                    localUserIds,
                );
                const adminRuleRoles: string[] = rulesView.rules
                    .filter((rule) => rule.isAdminRule)
                    .map((rule) => rule.roleName);
                const adminRoleNames: Set<string> = new Set([RoleRecord.ADMINISTRATORS, ...adminRuleRoles]);
                const activeLocalAdmins: UserRecord[] = activeLocalUsers.filter((user) => {
                    const directRoles: string[] = directRolesByUser.get(user.id) ?? [];
                    return directRoles.some((roleName) => adminRoleNames.has(roleName));
                });
                const adminRoleViews: RoleView[] = roles.filter((role) => adminRoleNames.has(role.name));
                const oidcAdminMappings: OidcAdminMappingView[] = adminRoleViews.flatMap((role) =>
                    role.mappedFrom.map((mapping) => ({
                        providerName: mapping.providerName,
                        providerGroup: mapping.providerGroup,
                        roleName: role.name,
                    })),
                );
                return {
                    basePath,
                    address: origin,
                    providers,
                    hasProviders: providers.length > 0,
                    rules: rulesView.rules,
                    activeLocalAdminCount: activeLocalAdmins.length,
                    localAccountCount: activeLocalUsers.length,
                    oidcAdminMappings,
                    oidcAdminMappingCount: oidcAdminMappings.length,
                    hasOidcAdminMappings: oidcAdminMappings.length > 0,
                    isSingleAdminPath: activeLocalAdmins.length + oidcAdminMappings.length <= 1,
                    notice: typeof req.query.notice === "string" ? req.query.notice : null,
                    error: typeof req.query.error === "string" ? req.query.error : null,
                    csrfToken: req.loginSession?.csrfToken ?? "",
                };
            },
        );
        res.type("html").send(this.pageRenderer.page({
            title: "Authentication",
            content: this.settingsTemplate.render(view),
            actor: req.auth,
            current: {moduleName: "auth-settings"},
            breadcrumbs: [{label: "Authentication"}],
        }));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /providers/new: render the two-column Add OIDC Provider workbench with presets.
    private newProvider(req: Request, res: Response): void {
        this.renderProviderForm(
            req,
            res,
            {
                name: "",
                label: "",
                issuer: "",
                clientId: "",
                secret: "",
                scopes: "openid profile email",
                groupsClaim: "groups",
                usernameClaim: "preferred_username",
                nameClaim: "name",
                emailClaim: "email",
                logout: "none",
                isInsecureHttpAllowed: false,
                authorizeParameters: "",
            },
            true,
            null,
            false,
            [],
            200,
        );
    }

    // -----------------------------------------------------------------------------------------------------------------
    // GET /providers/:name/edit: render the Edit OIDC Provider workbench with its active group mappings.
    private async editProvider(req: Request, res: Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        const origin: string = requestOrigin.originOf(req);
        const loaded: LoadedProviderEditState = await requestEntityManagers.entityManagerOf<EntityManager>(res)
            .transactional(
                async (entityManager: EntityManager): Promise<LoadedProviderEditState> => {
                    const providers: ProviderView[] = await providerViewModule.listProviderViews(entityManager, origin);
                    const roles: RoleView[] = await this.roleService.list(entityManager);
                    const result: LoadedProviderEditState = {
                        provider: providers.find((item) => item.name === name),
                        providerMappings: OidcProvidersController.mappingsForProvider(roles, name),
                    };
                    return result;
                },
            );
        if (loaded.provider !== undefined) {
            this.renderProviderForm(
                req,
                res,
                {
                    ...loaded.provider,
                    secret: "",
                },
                false,
                null,
                loaded.provider.isSecretPresent,
                loaded.providerMappings,
                200,
            );
        }
        else {
            res.status(404).send("Unknown OIDC provider.");
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /providers(/:name): create or update an OIDC provider.
    private async saveProvider(isNew: boolean, req: Request, res: Response, next: NextFunction): Promise<void> {
        const routeName: string = isNew ? "" : routeParams.routeParam(req, "name");
        const input: ProviderInput = OidcProvidersController.providerInputOf(req, routeName);
        const basePath: string = OidcProvidersController.basePathOf(req);
        try {
            await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(
                (entityManager: EntityManager) => this.saveProviderIn(entityManager, input, isNew),
            );
            res.redirect(303, `${basePath}?notice=${encodeURIComponent(`The provider "${input.name}" was saved.`)}`);
        }
        catch (error: unknown) {
            if (error instanceof AuthError) {
                let isSecretPresent: boolean = false;
                let providerMappings: ProviderGroupMappingView[] = [];
                if (!isNew) {
                    const origin: string = requestOrigin.originOf(req);
                    const loaded: LoadedProviderEditState = await requestEntityManagers
                        .entityManagerOf<EntityManager>(res)
                        .transactional(async (entityManager: EntityManager): Promise<LoadedProviderEditState> => {
                            const providers: ProviderView[] = await providerViewModule.listProviderViews(
                                entityManager,
                                origin,
                            );
                            const roles: RoleView[] = await this.roleService.list(entityManager);
                            const result: LoadedProviderEditState = {
                                provider: providers.find((item) => item.name === routeName),
                                providerMappings: OidcProvidersController.mappingsForProvider(roles, routeName),
                            };
                            return result;
                        });
                    isSecretPresent = loaded.provider?.isSecretPresent ?? false;
                    providerMappings = loaded.providerMappings;
                }
                this.renderProviderForm(req, res, input, isNew, error.message, isSecretPresent, providerMappings, 400);
            }
            else {
                next(error);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // validate and persist an OIDC provider inside the caller's transaction.
    private async saveProviderIn(entityManager: EntityManager, input: ProviderInput, isNew: boolean): Promise<void> {
        const provider: OidcProviderJsonType = providerInputModule.parseProviderInput(input);
        const existing: OidcProviderRecord | null = await OidcProviderRecord.findByName(entityManager, provider.name);
        if (isNew && existing !== null) {
            throw new AuthError("conflict", `There is already a provider named "${provider.name}".`);
        }
        if (!isNew && existing === null) {
            throw new AuthError("not_found", `There is no provider named "${provider.name}".`);
        }
        const secret: string = input.secret.trim();
        if (secret === "" && !(existing?.hasSecret() ?? false)) {
            throw new AuthError("invalid_request", "Enter the client secret that the provider gave the server.");
        }
        let record: OidcProviderRecord;
        if (existing !== null) {
            existing.changeTo(provider);
            record = existing;
        }
        else {
            record = OidcProviderRecord.create(entityManager, provider);
        }
        if (secret !== "") {
            record.keepSecret(secret);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render the Add/Edit OIDC Provider workbench inside the shared shell.
    private renderProviderForm(
        req: Request,
        res: Response,
        input: ProviderInput,
        isNew: boolean,
        error: string | null,
        isSecretPresent: boolean,
        providerMappings: ProviderGroupMappingView[],
        status: number,
    ): void {
        const basePath: string = OidcProvidersController.basePathOf(req);
        const heading: string = isNew ? "Add OIDC provider" : "Edit OIDC provider";
        const breadcrumbLabel: string = isNew ? heading : `OIDC provider ${input.name}`;
        const pageTitle: string = isNew ? heading : `${heading} (${input.name})`;
        const action: string = isNew
            ? `${basePath}/providers`
            : `${basePath}/providers/${encodeURIComponent(input.name)}`;
        const hasAdvancedCustomizations: boolean = OidcProvidersController.hasAdvancedCustomizations(input);
        const shouldOpenAdvanced: boolean = error !== null || hasAdvancedCustomizations;
        const content: string = this.formTemplate.render({
            ...input,
            secret: "",
            basePath,
            address: requestOrigin.originOf(req),
            heading,
            action,
            isNew,
            error,
            isSecretPresent,
            isLogoutNone: input.logout === "none",
            isLogoutStandard: input.logout === "standard",
            isLogoutAuth0: input.logout === "auth0",
            hasAdvancedCustomizations,
            shouldOpenAdvanced,
            providerMappings,
            hasProviderMappings: providerMappings.length > 0,
            csrfToken: req.loginSession?.csrfToken ?? "",
        });
        res.status(status).type("html").send(this.pageRenderer.page({
            title: pageTitle,
            content,
            actor: req.auth,
            current: {moduleName: "auth-settings"},
            breadcrumbs: [
                {
                    label: "Authentication",
                    url: basePath,
                },
                {label: breadcrumbLabel},
            ],
        }));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /providers/:name/delete: delete an OIDC provider and its group mappings.
    private async deleteProvider(req: Request, res: Response): Promise<void> {
        const name: string = routeParams.routeParam(req, "name");
        await this.runChange(req, res, async (entityManager: EntityManager): Promise<string> => {
            const provider: OidcProviderRecord | null = await OidcProviderRecord.findByName(entityManager, name);
            if (provider === null) {
                throw new AuthError("not_found", `There is no provider named "${name}".`);
            }
            await provider.delete(entityManager);
            await RoleMappingRecord.deleteByProvider(entityManager, provider);
            return `The provider "${name}" was removed.`;
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /roles: compatibility endpoint creating a custom role.
    private async createRole(req: Request, res: Response): Promise<void> {
        await this.runChange(req, res, async (entityManager: EntityManager): Promise<string> => {
            const name: string = OidcProvidersController.text(req, "name");
            await this.roleService.create(
                entityManager,
                {
                    name,
                    description: OidcProvidersController.text(req, "description"),
                },
            );
            return `The role "${name}" was added.`;
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /mappings: compatibility endpoint adding a provider-group mapping.
    private async addMapping(req: Request, res: Response): Promise<void> {
        await this.runChange(req, res, async (entityManager: EntityManager): Promise<string> => {
            await this.roleService.addMapping(
                entityManager,
                {
                    providerName: OidcProvidersController.text(req, "providerName"),
                    providerGroup: OidcProvidersController.text(req, "providerGroup"),
                    roleName: OidcProvidersController.text(req, "roleName"),
                },
            );
            return "The provider-group mapping was added.";
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /mappings/delete: compatibility endpoint removing a provider-group mapping.
    private async removeMapping(req: Request, res: Response): Promise<void> {
        await this.runChange(req, res, async (entityManager: EntityManager): Promise<string> => {
            await this.roleService.removeMapping(
                entityManager,
                {
                    providerName: OidcProvidersController.text(req, "providerName"),
                    providerGroup: OidcProvidersController.text(req, "providerGroup"),
                    roleName: OidcProvidersController.text(req, "roleName"),
                },
            );
            return "The provider-group mapping was removed.";
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // POST /users/:id/roles: compatibility endpoint updating a user's direct roles.
    private async setUserRoles(req: Request, res: Response): Promise<void> {
        const userId: string = routeParams.routeParam(req, "id");
        await this.runChange(req, res, async (entityManager: EntityManager): Promise<string> => {
            const user: UserRecord = await UserRecord.findByIdOrRefuse(entityManager, userId);
            const rawRoleNames: unknown = req.body?.roleNames;
            const values: unknown[] = Array.isArray(rawRoleNames) ? rawRoleNames : [rawRoleNames];
            const roleNames: string[] = values.filter((value): value is string => typeof value === "string");
            const sanitizedRoleNames: string[] = RoleRecord.sanitizeRoleNames(roleNames);
            const roles: RoleRecord[] = await RoleRecord.listByNamesOrRefuse(entityManager, sanitizedRoleNames);
            await UserRoleRecord.setUserRoles(entityManager, user, roles);
            return `The roles of "${user.username}" were saved.`;
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // execute a change in one transaction and redirect back to basePath with notice or error.
    private async runChange(
        req: Request,
        res: Response,
        work: (entityManager: EntityManager) => Promise<string>,
    ): Promise<void> {
        const basePath: string = OidcProvidersController.basePathOf(req);
        try {
            const notice: string = await requestEntityManagers.entityManagerOf<EntityManager>(res).transactional(work);
            res.redirect(303, `${basePath}?notice=${encodeURIComponent(notice)}`);
        }
        catch (error: unknown) {
            if (error instanceof AuthError) {
                res.redirect(303, `${basePath}?error=${encodeURIComponent(error.message)}`);
            }
            else {
                throw error;
            }
        }
    }
}
