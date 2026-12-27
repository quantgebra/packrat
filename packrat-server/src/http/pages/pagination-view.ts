// shared server-side URL pagination model and window builder for multi-page package and version tables.

// default number of versions shown per page on a package's Level 2 All Versions table.
export const DEFAULT_VERSIONS_PAGE_SIZE: number = 15;

// =====================================================================================================================
// one numbered page button or ellipsis marker inside a server-rendered pagination bar.
export type PaginationLinkView = {
    label: string;
    url: string | null;
    isCurrent: boolean;
    isEllipsis: boolean;
};

// =====================================================================================================================
// server-rendered pagination footer state for views rendering .table-pagination.
export type PaginationView = {
    rangeStart: string;
    rangeEnd: string;
    totalItems: string;
    itemWord: string;
    currentPage: number;
    totalPages: number;
    hasMultiplePages: boolean;
    previousUrl: string | null;
    nextUrl: string | null;
    pages: PaginationLinkView[];
};

// =====================================================================================================================
// slice of items for the active page paired with its Mustache pagination view model.
export type PaginatedSlice<T> = {
    items: T[];
    pagination: PaginationView | null;
};

// =====================================================================================================================
// slice items for the requested 1-indexed page and build windowed page links using buildPageUrl.
export function paginateItems<T>(
    allItems: readonly T[],
    rawPage: unknown,
    pageSize: number,
    singularWord: string,
    pluralWord: string,
    buildPageUrl: (page: number) => string,
): PaginatedSlice<T> {
    const safePageSize: number = Math.max(1, Math.trunc(pageSize));
    const totalCount: number = allItems.length;
    let result: PaginatedSlice<T>;

    if (totalCount === 0) {
        result = {
            items: [],
            pagination: null,
        };
    }
    else {
        const requestedPage: number = parsePageNumber(rawPage);
        const totalPages: number = Math.max(1, Math.ceil(totalCount / safePageSize));
        const currentPage: number = Math.min(requestedPage, totalPages);
        const startIndex: number = (currentPage - 1) * safePageSize;
        const pageItems: T[] = allItems.slice(startIndex, startIndex + safePageSize);
        const endIndex: number = startIndex + pageItems.length;
        let previousUrl: string | null = null;
        if (currentPage > 1) {
            previousUrl = buildPageUrl(currentPage - 1);
        }
        let nextUrl: string | null = null;
        if (currentPage < totalPages) {
            nextUrl = buildPageUrl(currentPage + 1);
        }
        const itemWord: string = totalCount === 1 ? singularWord : pluralWord;
        let pagination: PaginationView | null = null;
        if (totalPages > 1) {
            pagination = {
                rangeStart: (startIndex + 1).toLocaleString("en-US"),
                rangeEnd: endIndex.toLocaleString("en-US"),
                totalItems: totalCount.toLocaleString("en-US"),
                itemWord,
                currentPage,
                totalPages,
                hasMultiplePages: true,
                previousUrl,
                nextUrl,
                pages: buildPageLinks(currentPage, totalPages, buildPageUrl),
            };
        }
        result = {
            items: pageItems,
            pagination,
        };
    }

    return result;
}

// =====================================================================================================================
// parse a positive 1-indexed page number from an Express query value, defaulting to 1.
export function parsePageNumber(rawPage: unknown): number {
    let result: number = 1;
    if (typeof rawPage === "string") {
        const parsed: number = Number.parseInt(rawPage.trim(), 10);
        if (Number.isFinite(parsed) && parsed >= 1) {
            result = parsed;
        }
    }
    return result;
}

// =====================================================================================================================
// build windowed page buttons (always including page 1, totalPages, and currentPage +/- 1) with ellipses.
function buildPageLinks(
    currentPage: number,
    totalPages: number,
    buildPageUrl: (page: number) => string,
): PaginationLinkView[] {
    const visiblePages: number[] = [];
    for (let pageNumber: number = 1; pageNumber <= totalPages; pageNumber += 1) {
        const isEdge: boolean = pageNumber === 1 || pageNumber === totalPages;
        const isNearCurrent: boolean = Math.abs(pageNumber - currentPage) <= 1;
        if (isEdge || isNearCurrent) {
            visiblePages.push(pageNumber);
        }
    }
    const result: PaginationLinkView[] = [];
    let previousPage: number = 0;
    for (const pageNumber of visiblePages) {
        if (previousPage > 0 && pageNumber - previousPage > 1) {
            if (pageNumber - previousPage === 2) {
                const middlePage: number = previousPage + 1;
                result.push({
                    label: String(middlePage),
                    url: buildPageUrl(middlePage),
                    isCurrent: middlePage === currentPage,
                    isEllipsis: false,
                });
            }
            else {
                result.push({
                    label: "…",
                    url: null,
                    isCurrent: false,
                    isEllipsis: true,
                });
            }
        }
        result.push({
            label: String(pageNumber),
            url: buildPageUrl(pageNumber),
            isCurrent: pageNumber === currentPage,
            isEllipsis: false,
        });
        previousPage = pageNumber;
    }
    return result;
}
