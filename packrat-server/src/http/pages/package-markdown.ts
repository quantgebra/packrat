// renders untrusted package README Markdown into HTML without pre-escaping the Markdown source, so code blocks,
// inline code spans, quotes, ampersands, and blockquotes are escaped once while raw HTML tags and unsafe link or
// image URLs are neutralized.

import {Marked} from "marked";
import type {Renderer, RendererObject, Tokens} from "marked";
import {HtmlPage} from "@/http/pages/html-page";

// =====================================================================================================================
// safe Markdown-to-HTML renderer shared by package detail and overview pages that display uploaded READMEs.
export class PackageMarkdown {

    // =================================================================================================================
    // CLASS
    // =================================================================================================================
    // control characters have no place in clickable or loadable package URLs.
    private static readonly CONTROL_CHARACTER_REGEXP: RegExp = /[\u0000-\u001f\u007f]/;
    // named colon character reference used to obfuscate URL schemes such as javascript&colon;.
    private static readonly COLON_ENTITY_REGEXP: RegExp = /&colon;?/gi;
    // named whitespace character references used to split URL scheme names inside attributes.
    private static readonly WHITESPACE_ENTITY_REGEXP: RegExp = /&(?:tab|newline);?/gi;
    // decimal and hexadecimal numeric character references used to obfuscate URL schemes.
    private static readonly NUMERIC_ENTITY_REGEXP: RegExp = /&#(?:x([0-9a-f]+)|([0-9]+));?/gi;
    // ASCII whitespace and control characters stripped by browsers before URL scheme resolution.
    private static readonly WHITESPACE_AND_CONTROL_REGEXP: RegExp = /[\u0000-\u0020\u007f]+/g;
    // backslashes treated as path separators by browsers on http and https pages.
    private static readonly BACKSLASH_REGEXP: RegExp = /\\/g;
    // characters that end the scheme candidate prefix of a URL.
    private static readonly SCHEME_SEPARATOR_REGEXP: RegExp = /[/?#]/;
    // schemes permitted for Markdown image sources.
    private static readonly WEB_URL_SCHEME_REGEXP: RegExp = /^https?:\/\//i;
    // schemes permitted for Markdown hyperlinks.
    private static readonly LINK_URL_SCHEME_REGEXP: RegExp = /^(?:https?:\/\/|mailto:)/i;
    // isolated Marked instance configured with the untrusted-package HTML, link, and image renderers.
    private static readonly marked: Marked = PackageMarkdown.createMarked();

    // -----------------------------------------------------------------------------------------------------------------
    // parse untrusted package Markdown into HTML while escaping raw HTML tags and stripping unsafe URLs.
    static render(markdown: string): string {
        const result: string = PackageMarkdown.marked.parse(markdown, {async: false});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build an isolated Marked parser whose renderer escapes raw HTML blocks/tags and validates link and image URLs.
    private static createMarked(): Marked {
        const renderer: RendererObject = {
            html(token: Tokens.HTML | Tokens.Tag): string {
                const result: string = HtmlPage.escape(token.text);
                return result;
            },
            link(this: Renderer, token: Tokens.Link): string {
                const labelHtml: string = this.parser.parseInline(token.tokens);
                const result: string = PackageMarkdown.renderLink(labelHtml, token.href, token.title ?? null);
                return result;
            },
            image(this: Renderer, token: Tokens.Image): string {
                let altText: string = token.text;
                if (Array.isArray(token.tokens)) {
                    altText = this.parser.parseInline(token.tokens, this.parser.textRenderer);
                }
                const result: string = PackageMarkdown.renderImage(altText, token.href, token.title);
                return result;
            },
        };
        const result: Marked = new Marked();
        result.use({renderer});
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render a Markdown link when its target URL uses an allowed scheme, or fall back to its inline label.
    private static renderLink(labelHtml: string, rawHref: string, title: string | null): string {
        let result: string;
        const safeHref: string | null = PackageMarkdown.sanitizeUrl(rawHref, false);
        if (safeHref !== null) {
            const titleAttribute: string = PackageMarkdown.formatTitleAttribute(title);
            result = `<a href="${HtmlPage.escape(safeHref)}"${titleAttribute}>${labelHtml}</a>`;
        }
        else {
            result = labelHtml;
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // keep safe web, mailto, anchor, and relative URLs while rejecting script, data, protocol-relative, and control URLs.
    private static sanitizeUrl(rawHref: string, isImage: boolean): string | null {
        let result: string | null = null;
        const trimmedHref: string = rawHref.trim();
        const hasHrefText: boolean = trimmedHref.length > 0;
        const hasControlCharacter: boolean = PackageMarkdown.CONTROL_CHARACTER_REGEXP.test(trimmedHref);
        const isCandidateHref: boolean = hasHrefText && !hasControlCharacter;
        if (isCandidateHref) {
            const decodedHref: string = PackageMarkdown.decodeEntitiesForSchemeCheck(trimmedHref);
            const strippedHref: string = decodedHref.replace(PackageMarkdown.WHITESPACE_AND_CONTROL_REGEXP, "");
            const normalizedHref: string = strippedHref.replace(PackageMarkdown.BACKSLASH_REGEXP, "/");
            const isProtocolRelative: boolean = normalizedHref.startsWith("//");
            if (!isProtocolRelative) {
                const prefixBeforePath: string = normalizedHref.split(PackageMarkdown.SCHEME_SEPARATOR_REGEXP, 1)[0];
                const hasExplicitScheme: boolean = prefixBeforePath.includes(":");
                if (hasExplicitScheme) {
                    const allowedSchemeRegexp: RegExp = isImage
                        ? PackageMarkdown.WEB_URL_SCHEME_REGEXP
                        : PackageMarkdown.LINK_URL_SCHEME_REGEXP;
                    if (allowedSchemeRegexp.test(trimmedHref)) {
                        result = trimmedHref;
                    }
                }
                else {
                    result = trimmedHref;
                }
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // decode character references that could disguise a URL scheme such as javascript: or data:.
    private static decodeEntitiesForSchemeCheck(href: string): string {
        const withNamedEntitiesDecoded: string = href
            .replace(PackageMarkdown.COLON_ENTITY_REGEXP, ":")
            .replace(PackageMarkdown.WHITESPACE_ENTITY_REGEXP, " ");
        const result: string = withNamedEntitiesDecoded.replace(
            PackageMarkdown.NUMERIC_ENTITY_REGEXP,
            (_match: string, hexDigits: string | undefined, decimalDigits: string | undefined): string => {
                const parsedCodePoint: number = hexDigits !== undefined
                    ? Number.parseInt(hexDigits, 16)
                    : Number.parseInt(decimalDigits ?? "0", 10);
                const isIntegerCodePoint: boolean = Number.isInteger(parsedCodePoint);
                const isWithinUnicodeRange: boolean = parsedCodePoint >= 0 && parsedCodePoint <= 0x10ffff;
                const isValidCodePoint: boolean = isIntegerCodePoint && isWithinUnicodeRange;
                const character: string = isValidCodePoint ? String.fromCodePoint(parsedCodePoint) : "";
                return character;
            },
        );
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // build an escaped HTML title attribute when the Markdown link or image carries a non-empty title.
    private static formatTitleAttribute(title: string | null): string {
        let result: string = "";
        if (title !== null) {
            if (title.length > 0) {
                result = ` title="${HtmlPage.escape(title)}"`;
            }
        }
        return result;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // render a Markdown image with escaped alt text when its source URL is safe, or fall back to escaped alt text.
    private static renderImage(altText: string, rawHref: string, title: string | null): string {
        let result: string;
        const escapedAltText: string = HtmlPage.escape(altText);
        const safeSrc: string | null = PackageMarkdown.sanitizeUrl(rawHref, true);
        if (safeSrc !== null) {
            const titleAttribute: string = PackageMarkdown.formatTitleAttribute(title);
            result = `<img src="${HtmlPage.escape(safeSrc)}" alt="${escapedAltText}"${titleAttribute}>`;
        }
        else {
            result = escapedAltText;
        }
        return result;
    }

    // =================================================================================================================
    // INSTANCE
    // =================================================================================================================
}
