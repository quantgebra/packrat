// this renders the browser pages from the Mustache templates in the views directory. A controller loads its content
// templates once, when it is built, fills them from a view object it prepares, and hands the result to page(), which
// places it in the shared shell (views/shell.html) with the flat sidebar, account summary and location trail.
// every value interpolated with {{name}} is escaped with HtmlPage.escape; {{{name}}} is reserved for markup that the
// server built itself, such as rendered page content or trusted documentation.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import Mustache from "mustache";
import {HtmlPage} from "@/http/pages/html-page";
import type {HtmlPageBreadcrumb, HtmlPageLocation, HtmlPageViewer, ModuleNavigation} from "@/http/pages/html-page";
import {ServerVersion} from "@/server/server-version";

// =====================================================================================================================
// one page to render inside the shell: its title and content, who is viewing it, and where it sits in the sidebar.
export type PageContent = {
    // page title shown in the browser tab.
    title: string;
    // page body markup rendered inside the shell's main pane, already built from a content template.
    content: string;
    // the signed-in viewer, when the request carried one.
    actor: HtmlPageViewer | null | undefined;
    // sidebar location to mark as current, when the page belongs to one.
    current?: HtmlPageLocation;
    // location trail rendered at the top of the main pane, from module down to the current page.
    breadcrumbs?: HtmlPageBreadcrumb[];
    // URL of a browser module the page runs, loaded with the import map that resolves @/public/ and zod.
    pageScript?: string;
};

// =====================================================================================================================
// one module link in the flat sidebar: leads directly to its first repository page and marks the active module.
type ShellModuleView = {
    moduleName: string;
    label: string;
    primaryUrl: string;
    isCurrent: boolean;
    repositoryCount: number;
    hasMultipleRepositories: boolean;
};

// =====================================================================================================================
// one segment of the location trail; leading segments link, and every segment after the first has a separator.
type ShellBreadcrumbView = {
    label: string;
    url: string | null;
    hasSeparator: boolean;
};

// =====================================================================================================================
// what views/shell.html is filled from.
type ShellView = {
    title: string;
    assetVersion: string;
    versionDisplay: string;
    versionTooltip: string;
    loginName: string | null;
    userInitials: string;
    modules: ShellModuleView[];
    isAdmin: boolean;
    isOverviewCurrent: boolean;
    isLlmToolsCurrent: boolean;
    isAccountKeysCurrent: boolean;
    isAccountCurrent: boolean;
    isAuthSettingsCurrent: boolean;
    isAdminRolesCurrent: boolean;
    isAdminUsersCurrent: boolean;
    isMonitoringCurrent: boolean;
    breadcrumbs: ShellBreadcrumbView[];
    hasBreadcrumbs: boolean;
    content: string;
    pageScript: string | null;
};

// =====================================================================================================================
// one Mustache template, read once and rendered from views of its own type.
export class PageTemplate<TView extends object> {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // the template text.
    private readonly source: string;

    // -----------------------------------------------------------------------------------------------------------------
    // read the template now, so that a missing file fails when the server starts and not during a request.
    constructor(file: string) {
        this.source = fs.readFileSync(file, "utf8");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Mustache hands a custom escape numbers as they are, so every value becomes text before it is escaped.
    render(view: TView): string {
        const escape: (value: unknown) => string = (value) => HtmlPage.escape(String(value));
        const result: string = Mustache.render(
            this.source,
            view,
            {},
            {escape},
        );
        return result;
    }
}

// =====================================================================================================================
// renders content templates and the shared shell around them, with the live sidebar of the enabled modules.
export class PageRenderer {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // -----------------------------------------------------------------------------------------------------------------
    // build a deterministic cache-busting query token from serverVersion and the current public CSS/JS asset bytes.
    private static computeAssetVersion(viewsRoot: string, serverVersion: ServerVersion): string {
        const publicRoot: string = path.resolve(viewsRoot, "..", "public");
        const hash: crypto.Hash = crypto.createHash("sha256");
        hash.update(serverVersion.displayVersion());
        for (const assetName of ["style.css", "package-pages.js"]) {
            try {
                hash.update(fs.readFileSync(path.join(publicRoot, assetName)));
            }
            catch {
                // tests pointing viewsRoot at a synthetic temp directory fall back to serverVersion alone.
            }
        }
        const shortHash: string = hash.digest("hex").slice(0, 10);
        const cleanVersion: string = serverVersion.displayVersion().replace(/[^A-Za-z0-9._-]+/g, "-");
        const result: string = `${cleanVersion}-${shortHash}`;
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // derive one or two initials from a login name for the sidebar user avatar.
    private static initials(loginName: string | null): string {
        let result: string = "U";
        if (loginName !== null) {
            const parts: string[] = loginName.trim().split(/[\s._-]+/).filter((part) => part.length > 0);
            if (parts.length >= 2) {
                result = (parts[0][0] + parts[1][0]).toUpperCase();
            }
            else if (parts.length === 1) {
                result = parts[0].slice(0, 2).toUpperCase();
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // each module renders as a direct one-click link to its default repository page rather than an accordion.
    private static moduleView(group: ModuleNavigation, current: HtmlPageLocation | undefined): ShellModuleView {
        const isCurrent: boolean = current?.moduleName === group.moduleName;
        const primaryUrl: string = group.repositories[0]?.url ?? group.url;
        const repositoryCount: number = group.repositories.length;
        const result: ShellModuleView = {
            moduleName: group.moduleName,
            label: group.label,
            primaryUrl,
            isCurrent,
            repositoryCount,
            hasMultipleRepositories: repositoryCount > 1,
        };
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // only leading segments link; the current page stays plain text.
    private static breadcrumbViews(items: HtmlPageBreadcrumb[]): ShellBreadcrumbView[] {
        const result: ShellBreadcrumbView[] = items.map((item, index) => {
            const isLast: boolean = index === items.length - 1;
            const view: ShellBreadcrumbView = {
                label: item.label,
                url: isLast ? null : item.url ?? null,
                hasSeparator: index > 0,
            };
            return view;
        });
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
    // directory holding the Mustache templates.
    private readonly viewsRoot: string;
    // the sidebar entries of the enabled modules, collected again on every render.
    private readonly navigation: () => ModuleNavigation[];
    // server build version metadata shown in the brand subtitle.
    readonly serverVersion: ServerVersion;
    // cache-busting token appended to shell static asset URLs (/style.css?v=..., /package-pages.js?v=...).
    private readonly assetVersion: string;
    // the shared shell every page is placed in.
    private readonly shell: PageTemplate<ShellView>;

    // -----------------------------------------------------------------------------------------------------------------
    constructor(viewsRoot: string, navigation: () => ModuleNavigation[], serverVersion: ServerVersion = ServerVersion.load()) {
        this.viewsRoot = viewsRoot;
        this.navigation = navigation;
        this.serverVersion = serverVersion;
        this.assetVersion = PageRenderer.computeAssetVersion(viewsRoot, serverVersion);
        this.shell = this.template<ShellView>("shell.html");
    }

    // -----------------------------------------------------------------------------------------------------------------
    // load one content template by its path under the views directory, such as "nuget/package.html".
    template<TView extends object>(name: string): PageTemplate<TView> {
        const result: PageTemplate<TView> = new PageTemplate<TView>(path.join(this.viewsRoot, name));
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // place rendered content in the shell; administrators also see the upload keys, auth, and monitoring links.
    page(page: PageContent): string {
        const current: HtmlPageLocation | undefined = page.current;
        const loginName: string | null = page.actor ? page.actor.loginName || "service" : null;
        const breadcrumbs: ShellBreadcrumbView[] = PageRenderer.breadcrumbViews(page.breadcrumbs ?? []);
        const modules: ShellModuleView[] = this.navigation().map((group) => PageRenderer.moduleView(group, current));
        let versionedPageScript: string | null = null;
        if (page.pageScript !== undefined) {
            const separator: string = page.pageScript.includes("?") ? "&" : "?";
            versionedPageScript = `${page.pageScript}${separator}v=${encodeURIComponent(this.assetVersion)}`;
        }
        const view: ShellView = {
            title: page.title,
            assetVersion: encodeURIComponent(this.assetVersion),
            versionDisplay: this.serverVersion.displayVersion(),
            versionTooltip: this.serverVersion.tooltipText(),
            loginName,
            userInitials: PageRenderer.initials(loginName),
            modules,
            isAdmin: page.actor?.isAdmin === true,
            isOverviewCurrent: current?.moduleName === "overview",
            isLlmToolsCurrent: current?.moduleName === "llm-tools",
            isAccountKeysCurrent: current?.moduleName === "account-keys",
            isAccountCurrent: current?.moduleName === "account" || current?.moduleName === "profile",
            isAuthSettingsCurrent: current?.moduleName === "auth-settings",
            isAdminRolesCurrent: current?.moduleName === "admin-roles",
            isAdminUsersCurrent: current?.moduleName === "admin-users",
            isMonitoringCurrent: current?.moduleName === "monitoring",
            breadcrumbs,
            hasBreadcrumbs: breadcrumbs.length > 0,
            content: page.content,
            pageScript: versionedPageScript,
        };
        const result: string = this.shell.render(view);
        return result;
    }
}
