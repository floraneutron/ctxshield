# Changelog

All notable changes to `ctxshield` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-19

### Added
- Built-in strictly read-only MCP JSON-RPC 2.0 stdio server (`ctxshield mcp`, closing #4) with zero additional runtime dependencies:
  - Supports both NDJSON and `Content-Length` framing and MCP protocol versions `2025-03-26` / `2024-11-05`.
  - Exposes three read-only tools (`scan_context`, `check_context_rot`, `plan_ignore_fix`) with mandatory secret redaction and dry-run enforcement.
  - Exported programmatic MCP APIs (`MCP_TOOLS`, `createMcpRequestHandler`, `startMcpServer`, `encodeMcpMessage`) from `src/index.ts`.
- Added `"prepare": "npm run build"` to `package.json` so users can run `npx github:floraneutron/ctxshield` directly without waiting for npm publication.
- Added real terminal output preview (`assets/demo-terminal.png`) to bilingual READMEs and `ROADMAP.md` outlining `v0.1.1`, `v0.2.0`, and `v0.3.0+` milestones.
- Added `prepublishOnly` quality gate and GitHub Actions npm publish workflow (`.github/workflows/publish.yml`).

### Changed
- Upgraded GitHub Actions workflow steps to `actions/checkout@v7`, `actions/setup-node@v7`, and `github/codeql-action/upload-sarif@v4` in documentation and CI configs.
- Migrated repository, package metadata, SARIF `informationUri`, and documentation links to `floraneutron`.
- Fixed `package.json` `bin` and `repository.url` normalization for zero-warning npm publishing.

## [0.1.0] - 2026-12-18

### Added
- `ctxshield scan [dir]` CLI command and programmatic `scanRepository()` API:
  - Sensitive file detection across `.gitignore` and AI ignore layers (`CS001`, `CS002`).
  - High-confidence secret pattern detection with mandatory redaction (`CS003`).
  - Transparent ASCII/CJK token footprint estimator, Top-N token consumer table, noise/bloat warnings (`CS102`, `CS103`), and `--max-tokens` gate (`CS101`).
  - Agent instruction context-rot linter for `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, and `.github/copilot-instructions.md` (`CS201`, `CS202`, `CS203`).
  - Deterministic `0–100` health score and `A–F` grade calculation with `--fail-on` CI exit codes.
  - Four report renderers: `pretty`, `json`, `markdown`, and `sarif` (SARIF 2.1.0).
- `ctxshield fix [dir]` CLI command and programmatic `runFix()` / `planFix()` API:
  - Dry-run preview by default; writes only with `--write`.
  - Automatic tech-stack detection (Node/TS, Python, Rust, Go, Java, .NET) and idempotent managed-block updates (`# >>> ctxshield managed`).
- GitHub Composite Action (`action.yml`) with step outputs, Markdown Job Summary, and SARIF export support.
