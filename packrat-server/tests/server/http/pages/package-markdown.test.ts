// unit tests for untrusted package README rendering: code blocks, inline code spans, and blockquotes escape special
// characters once rather than twice, while raw HTML tags and unsafe link or image URLs cannot inject markup or script.

import {describe, expect, it} from "vitest";
import {PackageMarkdown} from "@/http/pages/package-markdown";

describe("PackageMarkdown", () => {
    it("escapes quotes, apostrophes, ampersands, and angle brackets once inside fenced code blocks and inline code", () => {
        const markdown: string = [
            "# Quick Start",
            "",
            'Use `as_of="YYYY-MM-DD"` or `codes=[\'$SPX\']` for point-in-time queries.',
            "",
            "```python",
            'root = parquet_root.ParquetRoot("/data/parquet")',
            "root.list_index_codes()  # ['$RUA', '$SPX']",
            "mask = (left > 0) & (right < 10)",
            "```",
        ].join("\n");

        const html: string = PackageMarkdown.render(markdown);

        expect(html).toContain("<h1>Quick Start</h1>");
        expect(html).toContain("<code>as_of=&quot;YYYY-MM-DD&quot;</code>");
        expect(html).toContain("<code>codes=[&#39;$SPX&#39;]</code>");
        expect(html).toContain('<pre><code class="language-python">');
        expect(html).toContain("parquet_root.ParquetRoot(&quot;/data/parquet&quot;)");
        expect(html).toContain("[&#39;$RUA&#39;, &#39;$SPX&#39;]");
        expect(html).toContain("(left &gt; 0) &amp; (right &lt; 10)");
        expect(html).not.toContain("&amp;quot;");
        expect(html).not.toContain("&amp;#39;");
        expect(html).not.toContain("&amp;amp;");
        expect(html).not.toContain("&amp;lt;");
        expect(html).not.toContain("&amp;gt;");
    });

    it("renders Markdown blockquotes instead of turning leading > markers into literal text", () => {
        const markdown: string = "> Important note about \"quoted\" parameters & defaults.";

        const html: string = PackageMarkdown.render(markdown);

        expect(html).toContain("<blockquote>");
        expect(html).toContain("Important note about &quot;quoted&quot; parameters &amp; defaults.");
        expect(html).not.toContain("&amp;quot;");
    });

    it("escapes raw HTML blocks and inline HTML tags", () => {
        const markdown: string = [
            '<script>alert("package")</script>',
            "",
            "Paragraph with <img src=x onerror=alert(1)> and <svg onload=alert(1)></svg>.",
        ].join("\n");

        const html: string = PackageMarkdown.render(markdown);

        expect(html).not.toContain("<script>");
        expect(html).not.toContain("<img");
        expect(html).not.toContain("<svg");
        expect(html).toContain("&lt;script&gt;alert(&quot;package&quot;)&lt;/script&gt;");
        expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
        expect(html).toContain("&lt;svg onload=alert(1)&gt;&lt;/svg&gt;");
    });

    it("strips unsafe or obfuscated link and image schemes while preserving safe URLs and percent-encoded badges", () => {
        const markdown: string = [
            "[click-js](javascript:alert(1))",
            "[click-colon](javascript&#58;alert(1))",
            "[click-hex](&#x6a;avascript:alert(1))",
            "[click-tab](ja&Tab;vascript:alert(1))",
            "[click-data](data:text/html,<script>alert(1)</script>)",
            "[click-proto](//evil.example/phish)",
            "[click-backslash](/\\evil.example/phish)",
            '[docs](https://packrat.quantelligent.ai/docs?a=1&b=2 \'Docs "home"\')',
            "[email](mailto:team@example.com)",
            "[anchor](#quick-start)",
            "[relative](docs/screenshots.md)",
            "![Python 3.12+](https://img.shields.io/badge/python-3.12%2B-3776AB?logo=python&logoColor=white)",
            "![bad-img](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)",
            "![mailto-img](mailto:team@example.com)",
            '![a" onerror="alert(1)](https://example.com/a.png \'t" onload="alert(1)\')',
        ].join("\n\n");

        const html: string = PackageMarkdown.render(markdown);

        expect(html).not.toContain("javascript:");
        expect(html).not.toContain("javascript&");
        expect(html).not.toContain("data:text/html");
        expect(html).not.toContain("data:image/svg+xml");
        expect(html).not.toContain("evil.example");
        expect(html).toContain("<p>click-js</p>");
        expect(html).toContain("<p>click-colon</p>");
        expect(html).toContain("<p>click-hex</p>");
        expect(html).toContain("<p>click-tab</p>");
        expect(html).toContain('<a href="https://packrat.quantelligent.ai/docs?a=1&amp;b=2" title="Docs &quot;home&quot;">docs</a>');
        expect(html).toContain('<a href="mailto:team@example.com">email</a>');
        expect(html).toContain('<a href="#quick-start">anchor</a>');
        expect(html).toContain('<a href="docs/screenshots.md">relative</a>');
        expect(html).toContain(
            '<img src="https://img.shields.io/badge/python-3.12%2B-3776AB?logo=python&amp;logoColor=white" alt="Python 3.12+">',
        );
        expect(html).not.toContain("3.12%252B");
        expect(html).not.toContain('src="mailto:');
        expect(html).toContain(
            '<img src="https://example.com/a.png" alt="a&quot; onerror=&quot;alert(1)" title="t&quot; onload=&quot;alert(1)">',
        );
    });
});
