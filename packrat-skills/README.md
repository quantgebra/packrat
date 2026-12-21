# PackRat Agent Skills (`@quantgebra/packrat-skills`)

Agent skills for coding assistants (Claude Code, Google Antigravity, Kimi Code, Cursor, Codex) working with a
[PackRat](https://github.com/quantgebra/packrat) artifact repository:

- **`packrat-packages`** — Consume and publish Maven, npm, NuGet, PyPI, OCI container/artifact, and generic build
  packages against PackRat, or automate transactional uploads with the `packrat` CLI.
- **`packrat-server`** — Deploy, configure, administer, troubleshoot, and integrate LLMs (`/mcp`) with a self-hosted
  PackRat server.

## Install from a running PackRat server (`npx skills`)

Every PackRat server publishes a version-matched Agent Skills Discovery v0.2.0 manifest at
`/.well-known/agent-skills/index.json` (and `/.well-known/skills/index.json`). Install or update both skills directly
from your server:

```sh
npx skills add https://packrat.example -g --skill '*' -y
npx skills update -g
```

## Install from npm (`@quantgebra/packrat-skills`)

Install into `~/.agents/skills` and symlink into `~/.claude/skills`, `~/.gemini/config/skills`, and
`~/.kimi-code/skills`:

```sh
npx @quantgebra/packrat-skills install
```

Or install into a specific directory (for example a project's `.agents/skills` folder):

```sh
npx @quantgebra/packrat-skills install --target ./.agents/skills --no-agent-links
```

Commands:

- `packrat-skills install [--target <dir>] [--no-agent-links]` — copy shipped skills into `<dir>` (defaults to
  `~/.agents/skills`) and optionally symlink them into standard agent skill folders.
- `packrat-skills list` — list the shipped skill names.
- `packrat-skills path` — print the absolute filesystem path to the packaged `skills/` directory.

A running PackRat server also serves a combined `.tar.gz` fallback archive at `GET /api/skills.tar.gz` (and
`/llm-tools` in the browser UI).
