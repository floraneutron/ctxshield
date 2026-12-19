# ctxshield

**Zero-config context health, secret-leak guardrails, and instruction-rot linter for AI coding repositories.**

[![CI](https://github.com/floraneutron/ctxshield/actions/workflows/ci.yml/badge.svg)](https://github.com/floraneutron/ctxshield/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/floraneutron/ctxshield)](https://github.com/floraneutron/ctxshield/releases)
<!-- Uncomment after `npm publish`:
[![npm version](https://img.shields.io/npm/v/ctxshield)](https://www.npmjs.com/package/ctxshield)
[![npm weekly downloads](https://img.shields.io/npm/dw/ctxshield)](https://www.npmjs.com/package/ctxshield)
-->
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

[简体中文](README.zh-CN.md) | **English**

---

## Why ctxshield?

Teams using **Codex CLI**, **Claude Code**, **Cursor**, **Antigravity**, or **GitHub Copilot** routinely hit three silent repository problems:

1. **Secret leaks into AI context** — `.env`, private keys, local SQLite dumps, or hardcoded tokens sit exposed to local agents (even when listed in `.gitignore`).
2. **Token budget burn** — Unignored `dist/`, lockfiles, sourcemaps, or massive JSON fixtures quietly burn hundreds of thousands of tokens and degrade agent retrieval.
3. **Agent instruction rot** — `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, or `.github/copilot-instructions.md` reference moved files or deleted `package.json` scripts, causing agents to hallucinate or chase dead paths.

`ctxshield` audits all three in one fast, offline, zero-config command — and generates safe, idempotent AI ignore blocks without touching your hand-written rules.

---

## Quick Start

Try `ctxshield` immediately from GitHub with zero installation (no npm registry required):

```bash
# Audit the current repository directly from GitHub
npx github:floraneutron/ctxshield scan .

# Preview safe AI ignore updates (dry-run by default)
npx github:floraneutron/ctxshield fix .

# Apply idempotent managed ignore blocks to disk
npx github:floraneutron/ctxshield fix . --write
```

Once published to npm, you can also run `npx ctxshield scan .` / `npx ctxshield fix .`.

Or run from a local clone:

```bash
npm install
npm run build
node dist/cli.js scan .
```

---

## Example Output

![ctxshield real terminal output showing secret masking, token bloat, AGENTS.md context-rot detection, and Grade A clean scan](https://raw.githubusercontent.com/floraneutron/ctxshield/main/assets/demo-terminal.png)

<details>
<summary>View plain-text output</summary>

```text
ctxshield v0.1.1  AI Repository Context Health & Secret Guard
────────────────────────────────────────────────────────────────────────
  Health Score : 100 / 100  Grade [ A ]  [####################]
  Findings     : 0 error(s), 0 warning(s), 0 info
  Target View  : all  (active ignore: .gitignore, .aiignore)
  AI Context   : ~41,681 tokens  (39 visible files, 163.7 KB, 1 ignored)
  Estimator    : heuristic (ASCII/code ~4 chars/token, CJK ~1.5 chars/token)
────────────────────────────────────────────────────────────────────────
  All checks passed! No exposed secrets, noisy bloat, or context rot detected.
```

</details>

---

## Commands & Options

### `ctxshield scan [dir]`

Audit secrets, AI-visible token footprint, and agent instruction files.

| Option | Default | Description |
| :--- | :--- | :--- |
| `-f, --format <fmt>` | `pretty` | Output format: `pretty` \| `json` \| `markdown` \| `sarif` |
| `-t, --target <tool>` | `all` | AI ignore perspective: `all` \| `claude` \| `cursor` \| `codex` \| `antigravity` |
| `--fail-on <level>` | `error` | Exit with code `1` on: `error` \| `warn` \| `none` |
| `--max-tokens <n>` | — | Emit a `CS101` error if estimated AI-visible tokens exceed `<n>` |
| `-o, --output <file>` | stdout | Write the rendered report to a file |
| `--no-color` | `false` | Disable ANSI colors (also respects `NO_COLOR`) |

### `ctxshield fix [dir]`

Detect your repository's tech stack (Node/TS, Python, Rust, Go, Java, .NET), sensitive files, and noisy assets, then merge recommended rules inside a dedicated managed block (`# >>> ctxshield managed` … `# <<< ctxshield managed`).

- **Dry-run by default** — previews exact additions without modifying any file.
- **Idempotent & non-destructive** — re-running with `--write` produces zero diffs and preserves all user-authored lines outside the managed block.

| Option | Default | Description |
| :--- | :--- | :--- |
| `-w, --write` | `false` | Apply updates to disk |
| `--targets <files>` | `.claudeignore,.cursorignore,.antigravityignore` | Comma-separated ignore files to create/update |
| `--json` | `false` | Print the fix plan as JSON |
| `--no-color` | `false` | Disable ANSI colors |

### `ctxshield mcp`

Start the built-in, strictly read-only **MCP (Model Context Protocol)** JSON-RPC 2.0 server over `stdio` — zero additional runtime dependencies, compatible with both NDJSON and `Content-Length` framing (`2025-03-26` / `2024-11-05`).

---

## MCP Server (`ctxshield mcp`)

Connect `ctxshield` directly to **Codex CLI**, **Claude Code**, **Cursor**, or **Antigravity** so your coding agent can audit context health, secret exposure, and instruction rot on demand — **without ever writing to disk or leaking plaintext credentials**.

### Available Read-Only Tools

All tools are annotated with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`:

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `scan_context` | `directory?`, `target?`, `maxTokens?`, `format?` (`json` \| `markdown`) | Runs a full repository audit returning health score, top token consumers, and redacted findings |
| `check_context_rot` | `directory?` | Inspects `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, and `.github/copilot-instructions.md` for `CS201`–`CS203` issues |
| `plan_ignore_fix` | `directory?`, `targets?` | Computes a strictly dry-run (`write: false`) AI ignore fix plan with detected stacks, sensitive files, noise paths, and proposed rules |

### Client Setup Examples

#### Codex CLI

```bash
codex mcp add ctxshield -- npx -y github:floraneutron/ctxshield mcp
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.ctxshield]
command = "npx"
args = ["-y", "github:floraneutron/ctxshield", "mcp"]
```

#### Claude Code

```bash
claude mcp add ctxshield -- npx -y github:floraneutron/ctxshield mcp
```

Or add to `.mcp.json`:

```json
{
  "mcpServers": {
    "ctxshield": {
      "command": "npx",
      "args": ["-y", "github:floraneutron/ctxshield", "mcp"]
    }
  }
}
```

#### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ctxshield": {
      "command": "npx",
      "args": ["-y", "github:floraneutron/ctxshield", "mcp"]
    }
  }
}
```

#### Antigravity

Add to your Antigravity `mcp_config.json`:

```json
{
  "mcpServers": {
    "ctxshield": {
      "command": "npx",
      "args": ["-y", "github:floraneutron/ctxshield", "mcp"]
    }
  }
}
```

> Tip: If you have a local clone built with `npm run build`, replace `"command": "npx"` and `"args"` with `"command": "node"` and `"args": ["/path/to/ctxshield/dist/cli.js", "mcp"]` for instant startup.

---

## Rules Reference

| Rule ID | Category | Severity | Description |
| :--- | :--- | :--- | :--- |
| `CS001` | `secrets` | `error` | Sensitive file (`.env`, `.pem`, `.key`, `.sqlite`, `credentials.json`, etc.) exposed to both Git and AI agents |
| `CS002` | `secrets` | `warn` | Sensitive file is in `.gitignore` but not excluded by AI ignore files |
| `CS003` | `secrets` | `error` | High-confidence secret or private key detected in an AI-visible file (**always masked in output**) |
| `CS101` | `bloat` | `error` | AI-visible estimated tokens exceed `--max-tokens` budget |
| `CS102` | `bloat` | `warn` | Unignored build/cache directories, lockfiles, minified bundles, or large data files bloat context |
| `CS103` | `bloat` | `warn` | Total AI-visible context exceeds 200,000 estimated tokens |
| `CS201` | `context-rot` | `warn` | Broken relative file path referenced in an AI instruction file |
| `CS202` | `context-rot` | `warn` | Non-existent `npm` / `pnpm` / `yarn` script referenced in an AI instruction file |
| `CS203` | `context-rot` | `warn` | Always-loaded AI instruction file exceeds 12 KB or ~3,000 estimated tokens |

> **Security guarantee:** `ctxshield` runs 100% locally with zero network calls. Detected credentials are always redacted before rendering in `pretty`, `json`, `markdown`, and `sarif` outputs.

---

## GitHub Action Usage

Add `ctxshield` to any pull request workflow to get automatic Markdown Job Summaries and optional SARIF upload to GitHub Code Scanning:

```yaml
name: AI Context Health

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  security-events: write

jobs:
  ctxshield:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - name: Run ctxshield audit
        uses: floraneutron/ctxshield@v0.1.1
        with:
          target: all
          fail-on: error
          max-tokens: '150000'
          sarif-file: ctxshield.sarif

      - name: Upload SARIF to GitHub Security
        if: always()
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: ctxshield.sarif
```

---

## Programmatic API

```ts
import { scanRepository, runFix, formatMarkdown } from 'ctxshield';

const report = scanRepository({
  rootDir: process.cwd(),
  target: 'all',
  maxTokens: 120_000,
});

console.log(report.summary.score, report.summary.grade);
console.log(formatMarkdown(report));

// Dry-run fix plan (set write: true to apply)
const plan = runFix({ rootDir: process.cwd(), write: false });
```

---

## Roadmap

See [ROADMAP.md](ROADMAP.md) for upcoming releases, including `v0.1.1` (Node 24 / Actions v7 polish and npm release) and `v0.2.0` (`.ctxshieldrc.json`, cross-language `Makefile`/`pyproject.toml`/`Cargo.toml` command checks, and `ctxshield init`). Built-in read-only MCP server mode (`ctxshield mcp`) is already available on `main`.

---

## Contributing & Security

- Contributions, new framework presets, and secret-detection rule improvements are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md).
- To report a security issue privately, see [SECURITY.md](SECURITY.md).
- Released under the [MIT License](LICENSE).
