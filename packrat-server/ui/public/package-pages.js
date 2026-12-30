// this adds progressive enhancements to the server-rendered pages: switching light and dark themes, toggling the
// mobile sidebar, localizing timestamps, filtering tables and role pickers, copying displayed commands or inline
// snippets, inline two-step destructive confirmations, OIDC provider presets, API key permission previews, one-click
// version jumping, keyboard search focus, and confirming package withdrawals or deletions.

// storage key holding the viewer's chosen light or dark theme.
/** @type {string} */
const THEME_STORAGE_KEY = "packrat-theme";

// =====================================================================================================================
export class PackageBrowserPage {

    // -----------------------------------------------------------------------------------------------------------------
    // determine whether the viewer's operating system prefers a dark color scheme.
    /** @returns {boolean} */
    #prefersDark() {
        /** @type {boolean} */
        const result = Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // read the active theme from the root element or fall back to the system preference.
    /** @returns {"dark" | "light"} */
    #activeTheme() {
        /** @type {string | undefined} */
        const explicit = document.documentElement.dataset.theme;
        /** @type {"dark" | "light"} */
        let result;
        if (explicit === "dark" || explicit === "light") {
            result = explicit;
        }
        else {
            result = this.#prefersDark() ? "dark" : "light";
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // update every theme toggle button so its tooltip or text label names the theme it will switch to.
    /** @returns {void} */
    #syncThemeLabels() {
        /** @type {string} */
        const nextLabel = this.#activeTheme() === "dark" ? "Switch to light mode" : "Switch to dark mode";
        /** @type {string} */
        const shortLabel = this.#activeTheme() === "dark" ? "Light mode" : "Dark mode";
        for (const button of document.querySelectorAll("[data-theme-toggle]")) {
            if (button instanceof HTMLElement) {
                button.title = nextLabel;
                button.setAttribute("aria-label", nextLabel);
                if (!button.classList.contains("theme-icon-btn")) {
                    button.textContent = shortLabel;
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // apply any saved theme preference and wire the light/dark toggle controls.
    /** @returns {void} */
    #wireThemeToggle() {
        /** @type {string | null} */
        const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
        if (saved === "dark" || saved === "light") {
            document.documentElement.dataset.theme = saved;
        }
        this.#syncThemeLabels();
        for (const button of document.querySelectorAll("[data-theme-toggle]")) {
            button.addEventListener("click", () => {
                /** @type {"dark" | "light"} */
                const next = this.#activeTheme() === "dark" ? "light" : "dark";
                document.documentElement.dataset.theme = next;
                window.localStorage.setItem(THEME_STORAGE_KEY, next);
                this.#syncThemeLabels();
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // wire the responsive sidebar drawer toggle, backdrop click, and escape shortcut.
    /** @returns {void} */
    #wireMenuToggle() {
        for (const button of document.querySelectorAll("[data-menu-toggle]")) {
            button.addEventListener("click", () => {
                document.body.classList.toggle("sidebar-open");
            });
        }
        for (const backdrop of document.querySelectorAll("[data-menu-close]")) {
            backdrop.addEventListener("click", () => {
                document.body.classList.remove("sidebar-open");
            });
        }
        window.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                document.body.classList.remove("sidebar-open");
            }
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // focus the global search input when the viewer presses "/" outside a form field.
    /** @returns {void} */
    #wireSearchShortcut() {
        window.addEventListener("keydown", (event) => {
            /** @type {Element | null} */
            const target = event.target instanceof Element ? event.target : null;
            /** @type {boolean} */
            const isEditable = target !== null && (
                target.tagName === "INPUT"
                || target.tagName === "TEXTAREA"
                || target.tagName === "SELECT"
                || target.hasAttribute("contenteditable")
            );
            if (event.key === "/" && !isEditable && !event.metaKey && !event.ctrlKey && !event.altKey) {
                /** @type {HTMLInputElement | null} */
                const searchInput = document.querySelector("input[data-global-search]");
                if (searchInput) {
                    event.preventDefault();
                    searchInput.focus();
                    searchInput.select();
                }
            }
        });
    }

    // -----------------------------------------------------------------------------------------------------------------
    // localize <time data-local datetime="..."> elements to the viewer's time zone while keeping ISO in title.
    /** @returns {void} */
    #localizeTimes() {
        /** @param {number} value @returns {string} */
        const pad = (value) => String(value).padStart(2, "0");
        for (const element of document.querySelectorAll("time[data-local]")) {
            if (element instanceof HTMLTimeElement && element.dateTime) {
                const parsed = new Date(element.dateTime);
                if (!Number.isNaN(parsed.getTime())) {
                    element.title = element.dateTime;
                    element.textContent = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // synchronize CSS-only package detail radio tabs with the URL hash (#metadata, #versions, #dependencies, etc.).
    /** @returns {void} */
    #wirePackageTabs() {
        const applyHash = () => {
            /** @type {string} */
            const rawHash = window.location.hash.replace(/^#/, "").trim();
            if (rawHash !== "") {
                /** @type {string} */
                const radioId = rawHash.startsWith("pkg-tab-") ? rawHash : `pkg-tab-${rawHash}`;
                /** @type {HTMLElement | null} */
                const candidate = document.getElementById(radioId);
                if (candidate instanceof HTMLInputElement && candidate.type === "radio") {
                    candidate.checked = true;
                }
            }
        };
        applyHash();
        window.addEventListener("hashchange", applyHash);
        for (const radio of document.querySelectorAll("input.tab-radio[name='pkg-tab']")) {
            if (radio instanceof HTMLInputElement) {
                radio.addEventListener("change", () => {
                    if (radio.checked && radio.id.startsWith("pkg-tab-")) {
                        const slug = radio.id.slice("pkg-tab-".length);
                        window.history.replaceState(null, "", `#${slug}`);
                    }
                });
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // navigate immediately when the viewer picks another version or tag from a detail-page selector.
    /** @returns {void} */
    #wireVersionSelects() {
        for (const select of document.querySelectorAll("select[data-version-select]")) {
            if (select instanceof HTMLSelectElement) {
                select.addEventListener("change", () => {
                    if (select.value) {
                        window.location.assign(select.value);
                    }
                });
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // filter table rows client-side by text search, data-* attribute dropdowns, and clickable filter chips.
    /** @returns {void} */
    #wireTableFilters() {
        for (const bar of document.querySelectorAll("[data-filter-table]")) {
            if (bar instanceof HTMLElement) {
                /** @type {string} */
                const tableId = bar.dataset.filterTable || "";
                /** @type {HTMLTableElement | null} */
                const table = tableId ? /** @type {HTMLTableElement | null} */ (document.getElementById(tableId)) : null;
                /** @type {HTMLInputElement | null} */
                const queryInput = bar.querySelector("input[data-filter-query]");
                /** @type {HTMLSelectElement[]} */
                const selects = [...bar.querySelectorAll("select[data-filter-attr]")].filter(
                    (el) => el instanceof HTMLSelectElement,
                );
                /** @type {HTMLButtonElement[]} */
                const chips = [...bar.querySelectorAll("button[data-filter-chip]")].filter(
                    (el) => el instanceof HTMLButtonElement,
                );
                /** @type {Map<string, string>} */
                const activeChips = new Map();
                if (table && (queryInput || selects.length > 0 || chips.length > 0)) {
                    const applyFilter = () => {
                        /** @type {string[]} */
                        const words = queryInput
                            ? queryInput.value.trim().toLowerCase().split(/\s+/).filter((word) => word.length > 0)
                            : [];
                        for (const row of table.querySelectorAll("tbody tr")) {
                            if (row instanceof HTMLElement) {
                                if (row.querySelector("td[colspan]")) {
                                    continue;
                                }
                                /** @type {string} */
                                const text = (row.textContent || "").toLowerCase();
                                /** @type {boolean} */
                                let isVisible = words.every((word) => text.includes(word));
                                for (const select of selects) {
                                    const expected = select.value.toLowerCase();
                                    const attrName = select.dataset.filterAttr || "";
                                    if (isVisible && expected !== "" && attrName !== "") {
                                        const metaEl = row.querySelector("[data-row-meta]");
                                        const metaDataset = metaEl instanceof HTMLElement ? metaEl.dataset : row.dataset;
                                        const actual = (row.dataset[attrName] ?? metaDataset[attrName] ?? "").toLowerCase();
                                        const tokens = actual.split(/\s+/).filter((part) => part !== "");
                                        if (actual !== expected && !tokens.includes(expected)) {
                                            isVisible = false;
                                        }
                                    }
                                }
                                for (const [attrName, expected] of activeChips.entries()) {
                                    if (isVisible && expected !== "" && attrName !== "") {
                                        const metaEl = row.querySelector("[data-row-meta]");
                                        const metaDataset = metaEl instanceof HTMLElement ? metaEl.dataset : row.dataset;
                                        const actual = (row.dataset[attrName] ?? metaDataset[attrName] ?? "").toLowerCase();
                                        const tokens = actual.split(/\s+/).filter((part) => part !== "");
                                        if (actual !== expected && !tokens.includes(expected)) {
                                            isVisible = false;
                                        }
                                    }
                                }
                                row.hidden = !isVisible;
                            }
                        }
                    };
                    if (queryInput) {
                        queryInput.addEventListener("input", applyFilter);
                    }
                    for (const select of selects) {
                        select.addEventListener("change", applyFilter);
                    }
                    for (const chip of chips) {
                        chip.addEventListener("click", () => {
                            /** @type {string} */
                            const attrName = chip.dataset.filterChip || "";
                            /** @type {string} */
                            const chipValue = (chip.dataset.filterVal || "").toLowerCase();
                            activeChips.set(attrName, chipValue);
                            for (const sibling of chips) {
                                if ((sibling.dataset.filterChip || "") === attrName) {
                                    sibling.classList.toggle("active", sibling === chip);
                                }
                            }
                            applyFilter();
                        });
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // switch inline CodeSnippet <pre> blocks between alternative formats (such as Maven pom.xml and Gradle Kotlin).
    /** @returns {void} */
    #wireSnippetSwitchers() {
        for (const chip of document.querySelectorAll("button[data-snippet-target]")) {
            if (chip instanceof HTMLButtonElement) {
                chip.addEventListener("click", () => {
                    /** @type {string} */
                    const targetId = chip.dataset.snippetTarget || "";
                    /** @type {string | undefined} */
                    const snippetValue = chip.dataset.snippetValue;
                    /** @type {HTMLElement | null} */
                    const targetEl = targetId ? document.getElementById(targetId) : null;
                    if (targetEl && snippetValue !== undefined) {
                        targetEl.textContent = snippetValue;
                        for (const sibling of document.querySelectorAll("button[data-snippet-target]")) {
                            if (sibling instanceof HTMLButtonElement && sibling.dataset.snippetTarget === targetId) {
                                sibling.classList.toggle("active", sibling === chip);
                            }
                        }
                    }
                });
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // filter grouped checkbox role pickers live as the administrator types.
    /** @returns {void} */
    #wireRoleCheckboxFilters() {
        for (const input of document.querySelectorAll("input[data-filter-roles]")) {
            if (input instanceof HTMLInputElement) {
                const containerId = input.dataset.filterRoles || "";
                const container = containerId ? document.getElementById(containerId) : null;
                if (container) {
                    input.addEventListener("input", () => {
                        const query = input.value.trim().toLowerCase();
                        for (const item of container.querySelectorAll("[data-role-item]")) {
                            if (item instanceof HTMLElement) {
                                const text = (item.textContent || "").toLowerCase();
                                item.hidden = query !== "" && !text.includes(query);
                            }
                        }
                    });
                }
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // progressive two-step inline confirmation for destructive single-click actions (revoke, disable, remove).
    /** @returns {void} */
    #wireInlineConfirm() {
        for (const button of document.querySelectorAll("button[data-confirm]")) {
            if (!(button instanceof HTMLButtonElement) || button.dataset.confirmWired === "true") {
                continue;
            }
            button.dataset.confirmWired = "true";
            button.addEventListener("click", (event) => {
                if (button.dataset.confirmed === "true") {
                    return;
                }
                event.preventDefault();
                const confirmLabel = button.dataset.confirm || "Confirm";
                const wrapper = document.createElement("span");
                wrapper.className = "inline-confirm-group";

                const confirmBtn = document.createElement("button");
                confirmBtn.type = "submit";
                confirmBtn.className = button.classList.contains("danger") ? "small danger" : "small primary";
                confirmBtn.textContent = confirmLabel;
                confirmBtn.addEventListener("click", () => {
                    button.dataset.confirmed = "true";
                });

                const cancelBtn = document.createElement("button");
                cancelBtn.type = "button";
                cancelBtn.className = "small";
                cancelBtn.textContent = "Cancel";
                cancelBtn.addEventListener("click", () => {
                    wrapper.remove();
                    button.hidden = false;
                });

                wrapper.append(confirmBtn, cancelBtn);
                button.hidden = true;
                button.after(wrapper);
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // show or hide form sections bound to [data-toggle-group] controls (e.g. publish scope fields on Add Rule).
    /** @returns {void} */
    #wireConditionalSections() {
        /** @type {HTMLSelectElement[]} */
        const controls = [...document.querySelectorAll("select[data-toggle-group]")].filter(
            (el) => el instanceof HTMLSelectElement,
        );
        if (controls.length === 0) {
            return;
        }
        const apply = () => {
            /** @type {Map<string, string>} */
            const values = new Map();
            for (const control of controls) {
                values.set(control.dataset.toggleGroup || "", control.value);
            }
            for (const element of document.querySelectorAll("[data-when-rule-permission]")) {
                if (element instanceof HTMLElement) {
                    const allowed = (element.dataset.whenRulePermission || "").split(/\s+/).filter(Boolean);
                    const current = values.get("rule-permission") || "";
                    const isVisible = allowed.includes(current);
                    element.hidden = !isVisible;
                    for (const field of element.querySelectorAll("input, select, textarea")) {
                        if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement) {
                            field.disabled = !isVisible;
                        }
                    }
                }
            }
        };
        for (const control of controls) {
            control.addEventListener("change", apply);
        }
        apply();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // wire OIDC provider presets and live callback URI preview on /admin/auth/providers/new and edit.
    /** @returns {void} */
    #wireOidcWorkbench() {
        /** @type {HTMLInputElement | null} */
        const slugInput = document.querySelector("#provider-name");
        /** @type {HTMLElement | null} */
        const callbackCode = document.querySelector("[data-callback-preview]");
        if (slugInput && callbackCode) {
            const origin = callbackCode.dataset.origin || window.location.origin;
            slugInput.addEventListener("input", () => {
                const slug = slugInput.value.trim() || "<id>";
                callbackCode.textContent = `${origin}/auth/oidc/${slug}/callback`;
            });
        }

        const presets = {
            authentik: {
                slug: "authentik",
                label: "Authentik",
                issuerPlaceholder: "https://auth.example.com/application/o/packrat/",
                scopes: "openid profile email",
                groupsClaim: "groups",
                logout: "standard",
                authorizeParameters: "",
                hint: "Use a Confidential OAuth2/OpenID provider with JWE encryption left blank",
            },
            keycloak: {
                slug: "keycloak",
                label: "Keycloak",
                issuerPlaceholder: "https://sso.example.com/realms/engineering",
                scopes: "openid profile email",
                groupsClaim: "groups",
                logout: "standard",
                authorizeParameters: "",
                hint: "Enable Client authentication + Standard flow and add a groups ID-token mapper",
            },
            auth0: {
                slug: "auth0",
                label: "Auth0",
                issuerPlaceholder: "https://tenant.us.auth0.com/",
                scopes: "openid profile email",
                groupsClaim: "https://packrat.example.com/roles",
                logout: "auth0",
                authorizeParameters: `audience=${window.location.origin}`,
                hint: "Regular Web Application; emit your custom roles array claim on api.idToken",
            },
            entra: {
                slug: "entra",
                label: "Microsoft Entra ID",
                issuerPlaceholder: "https://login.microsoftonline.com/<tenant-id>/v2.0",
                scopes: "openid profile email",
                groupsClaim: "groups",
                logout: "standard",
                authorizeParameters: "",
                hint: "Register a Web redirect URI and enable Group claims under Token Configuration",
            },
            custom: {
                slug: "",
                label: "",
                issuerPlaceholder: "https://idp.example.com/",
                scopes: "openid profile email",
                groupsClaim: "groups",
                logout: "none",
                authorizeParameters: "",
                hint: "Prefills defaults for common identity providers",
            },
        };

        for (const pill of document.querySelectorAll("[data-oidc-preset]")) {
            if (!(pill instanceof HTMLElement)) {
                continue;
            }
            pill.addEventListener("click", () => {
                const key = /** @type {keyof typeof presets} */ (pill.dataset.oidcPreset || "");
                const preset = presets[key];
                if (!preset) {
                    return;
                }
                for (const other of document.querySelectorAll("[data-oidc-preset]")) {
                    other.classList.toggle("active", other === pill);
                }
                /** @type {HTMLInputElement | null} */
                const labelInput = document.querySelector("#provider-label");
                /** @type {HTMLInputElement | null} */
                const issuerInput = document.querySelector("#provider-issuer");
                /** @type {HTMLInputElement | null} */
                const scopesInput = document.querySelector("#provider-scopes");
                /** @type {HTMLInputElement | null} */
                const groupsInput = document.querySelector("#provider-groups-claim");
                /** @type {HTMLSelectElement | null} */
                const logoutSelect = document.querySelector("#provider-logout");
                /** @type {HTMLTextAreaElement | null} */
                const paramsArea = document.querySelector("#provider-parameters");
                const presetHint = document.querySelector("[data-preset-hint]");

                if (slugInput && !slugInput.readOnly && preset.slug !== "") {
                    slugInput.value = preset.slug;
                    slugInput.dispatchEvent(new Event("input"));
                }
                if (labelInput && preset.label !== "") {
                    labelInput.value = preset.label;
                }
                if (issuerInput) {
                    issuerInput.placeholder = preset.issuerPlaceholder;
                }
                if (scopesInput) {
                    scopesInput.value = preset.scopes;
                }
                if (groupsInput) {
                    groupsInput.value = preset.groupsClaim;
                }
                if (logoutSelect) {
                    logoutSelect.value = preset.logout;
                }
                if (paramsArea && preset.authorizeParameters !== "" && paramsArea.value.trim() === "") {
                    paramsArea.value = preset.authorizeParameters;
                }
                if (presetHint) {
                    presetHint.textContent = preset.hint;
                }
            });
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // wire interactive choice cards, expiration pills, and live permission preview on /account/keys/new.
    /** @returns {void} */
    #wireApiKeyWorkbench() {
        for (const candidateForm of document.querySelectorAll("form")) {
            if (!(candidateForm instanceof HTMLFormElement)) {
                continue;
            }
            /** @type {HTMLInputElement | null} */
            const expiresField = candidateForm.querySelector("input[name='expiresInDays']");
            const pills = candidateForm.querySelectorAll("[data-expiry-days]");
            if (expiresField && pills.length > 0) {
                for (const pill of pills) {
                    if (pill instanceof HTMLElement) {
                        pill.addEventListener("click", () => {
                            for (const other of pills) {
                                other.classList.toggle("active", other === pill);
                            }
                            expiresField.value = pill.dataset.expiryDays ?? "";
                        });
                    }
                }
            }
        }

        /** @type {HTMLFormElement | null} */
        const form = document.querySelector("form[data-key-workbench]");
        if (!form) {
            return;
        }

        const syncCardsAndPreview = () => {
            for (const card of form.querySelectorAll(".choice-card")) {
                const radio = card.querySelector("input[type='radio']");
                if (radio instanceof HTMLInputElement) {
                    card.classList.toggle("selected", radio.checked);
                }
            }
            /** @type {HTMLInputElement | null} */
            const ownerField = form.querySelector("input[name='userId']:checked")
                ?? form.querySelector("input[type='hidden'][name='userId']");
            /** @type {HTMLInputElement | null} */
            const ceilingRadio = form.querySelector("input[name='ceiling']:checked");
            const isReadOnly = ceilingRadio?.value === "readonly";
            const ownerLabel = ownerField?.dataset.ownerLabel || "selected owner";
            const ownerRoles = ownerField?.dataset.ownerRoles || "";
            const ownerPaths = ownerField?.dataset.ownerPaths || "";
            const canPublish = ownerField?.dataset.canPublish === "true";
            const canAdmin = ownerField?.dataset.canAdmin === "true";

            const badge = document.querySelector("[data-key-preview-badge]");
            const list = document.querySelector("[data-key-preview-list]");
            if (badge) {
                badge.textContent = isReadOnly ? `${ownerLabel} · read-only ceiling` : `${ownerLabel} · full roles`;
            }
            if (list) {
                const lines = [
                    {
                        status: "ALLOW",
                        cls: "success",
                        text: "Consume and download packages across Maven, npm, NuGet, PyPI, Generic, and Containers",
                    },
                    {
                        status: "ALLOW",
                        cls: "success",
                        text: "Download version-matched agent skills (/api/skills.tar.gz) and call read-only MCP tools (/mcp)",
                    },
                ];
                if (isReadOnly) {
                    lines.push({
                        status: "BLOCK",
                        cls: "failure",
                        text: "Publish packages, push container images, or commit upload transactions (capped by read-only ceiling)",
                    });
                }
                else if (canPublish) {
                    lines.push({
                        status: "ALLOW",
                        cls: "success",
                        text: `Publish packages and container images to ${ownerPaths} (${ownerRoles})`,
                    });
                }
                else if (canAdmin) {
                    lines.push({
                        status: "BLOCK",
                        cls: "failure",
                        text: `Publish packages (${ownerLabel} holds administrative access only; assign a publish:* role to allow publishing)`,
                    });
                }
                else {
                    lines.push({
                        status: "BLOCK",
                        cls: "failure",
                        text: `Publish packages (${ownerLabel} currently holds no publish roles: ${ownerRoles || "none"})`,
                    });
                }
                list.replaceChildren(
                    ...lines.map((line) => {
                        const row = document.createElement("div");
                        row.className = "perm-line";
                        const tag = document.createElement("span");
                        tag.className = `badge ${line.cls}`;
                        tag.textContent = line.status;
                        const copy = document.createElement("span");
                        copy.textContent = line.text;
                        row.append(tag, copy);
                        return row;
                    }),
                );
            }
        };

        let hasChosenCeilingManually = false;
        for (const ceilingInput of form.querySelectorAll("input[name='ceiling']")) {
            ceilingInput.addEventListener("change", () => {
                hasChosenCeilingManually = true;
                syncCardsAndPreview();
            });
        }
        for (const ownerInput of form.querySelectorAll("input[name='userId'][type='radio']")) {
            ownerInput.addEventListener("change", () => {
                if (!hasChosenCeilingManually && ownerInput instanceof HTMLInputElement && ownerInput.checked) {
                    const targetCeiling = ownerInput.dataset.isServiceAccount === "true" ? "full" : "readonly";
                    const matchingCeiling = form.querySelector(`input[name='ceiling'][value='${targetCeiling}']`);
                    if (matchingCeiling instanceof HTMLInputElement) {
                        matchingCeiling.checked = true;
                    }
                }
                syncCardsAndPreview();
            });
        }
        syncCardsAndPreview();
    }

    // -----------------------------------------------------------------------------------------------------------------
    // copy text from either a referenced element id (data-copy) or an inline value (data-copy-text).
    /** @param {HTMLButtonElement} button @returns {Promise<void>} */
    async copy(button) {
        /** @type {string | undefined} */
        const inlineValue = button.dataset.copyText;
        /** @type {HTMLElement | null} */
        const source = button.dataset.copy ? document.getElementById(button.dataset.copy) : null;
        /** @type {string | null} */
        const value = inlineValue !== undefined ? inlineValue : (source ? source.textContent || "" : null);
        if (value !== null) {
            /** @type {string} */
            const original = button.textContent || "Copy";
            try {
                await navigator.clipboard.writeText(value);
                button.textContent = "Copied";
                window.setTimeout(() => {
                    button.textContent = original;
                }, 1400);
            }
            catch {
                button.textContent = "Copy failed";
                window.setTimeout(() => {
                    button.textContent = original;
                }, 1800);
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // attach behavior to existing elements instead of rebuilding server-rendered pages in JavaScript.
    /** @returns {void} */
    start() {
        this.#wireThemeToggle();
        this.#wireMenuToggle();
        this.#wireSearchShortcut();
        this.#localizeTimes();
        this.#wirePackageTabs();
        this.#wireVersionSelects();
        this.#wireTableFilters();
        this.#wireSnippetSwitchers();
        this.#wireRoleCheckboxFilters();
        this.#wireInlineConfirm();
        this.#wireConditionalSections();
        this.#wireOidcWorkbench();
        this.#wireApiKeyWorkbench();
        for (const element of document.querySelectorAll("[data-copy], [data-copy-text]")) {
            if (element instanceof HTMLButtonElement) {
                element.addEventListener("click", () => {
                    void this.copy(element);
                });
            }
        }
        for (const form of document.querySelectorAll(".package-withdraw")) {
            form.addEventListener("submit", (event) => {
                if (!window.confirm("Withdraw this version? Its files remain available, but pip will normally avoid selecting it.")) {
                    event.preventDefault();
                }
            });
        }
        for (const form of document.querySelectorAll(".maven-delete, .oci-delete")) {
            form.addEventListener("submit", (event) => {
                const message = form instanceof HTMLFormElement ? form.dataset.confirm : null;
                if (message && !window.confirm(message)) {
                    event.preventDefault();
                }
            });
        }
    }
}

// one page object owns its listeners for the lifetime of this browser document.
new PackageBrowserPage().start();
