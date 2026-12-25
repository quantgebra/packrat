// this file checks github traceability behavior. These tests help catch changes that would break callers or stored
// data. The cases include: normalizes valid values and ignores invalid optional headers independently; keeps
// strict body errors and their original precedence.

import {describe, expect, it} from "vitest";
import {GitHubTraceability} from "@/core/transactions/github-traceability";

describe("GitHubTraceability", () => {
    it("normalizes valid values and ignores invalid optional headers independently", () => {
        // check this behavior: normalizes valid values and ignores invalid optional headers independently.
        const value: GitHubTraceability = new GitHubTraceability(
            " ABCDEF0 ", "https://github.com/example/project/?branch=main#readme"
        );
        expect(value.githubCommit).toBe("abcdef0");
        expect(value.githubRepo).toBe("https://github.com/example/project");
        const optional: GitHubTraceability = GitHubTraceability.fromOptionalValues(
            "invalid", "https://github.com/example/project"
        );
        expect(optional.githubCommit).toBeUndefined();
        expect(optional.githubRepo).toBe("https://github.com/example/project");
    });

    it("rejects invalid source values with the commit error checked first", () => {
        expect(() => new GitHubTraceability(null)).toThrow("invalid_github_commit");
        expect(() => new GitHubTraceability("bad", "bad")).toThrow("invalid_github_commit");
        expect(() => new GitHubTraceability(undefined, "http://github.com/example/project")).toThrow("invalid_github_repo");
    });

    it("validates HTTPS build URLs without credentials and trims readable build labels", () => {
        const value: GitHubTraceability = new GitHubTraceability(
            "96a97eb0",
            "https://github.com/quantgebra/packrat.git",
            " https://github.com/quantgebra/packrat/actions/runs/987654321?check_suite_focus=true#step:4:1 ",
            "  CI and Publish #69  ",
        );
        expect(GitHubTraceability.hasAnyField(value.toTransactionSource())).toBe(true);
        expect(GitHubTraceability.hasAnyField({})).toBe(false);
        expect(value.toTransactionSource()).toEqual({
            githubCommit: "96a97eb0",
            githubRepo: "https://github.com/quantgebra/packrat",
            buildUrl: "https://github.com/quantgebra/packrat/actions/runs/987654321?check_suite_focus=true#step:4:1",
            buildLabel: "CI and Publish #69",
        });

        expect(
            () => new GitHubTraceability(undefined, undefined, "http://ci.example.test/builds/1"),
        ).toThrow("invalid_build_url");
        expect(
            () => new GitHubTraceability(undefined, undefined, "https://user:secret@ci.example.test/builds/1"),
        ).toThrow("invalid_build_url");
        expect(
            () => new GitHubTraceability(undefined, undefined, undefined, "   "),
        ).toThrow("invalid_build_label");
        expect(
            () => new GitHubTraceability(undefined, undefined, undefined, "bad\nlabel"),
        ).toThrow("invalid_build_label");

        const optional: GitHubTraceability = GitHubTraceability.fromOptionalValues(
            "96a97eb0",
            "https://github.com/quantgebra/packrat",
            "http://insecure.example/run/1",
            "bad\u0000label",
        );
        expect(optional.toTransactionSource()).toEqual({
            githubCommit: "96a97eb0",
            githubRepo: "https://github.com/quantgebra/packrat",
        });
    });
});
