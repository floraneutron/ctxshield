# Changelog

All notable changes to `ctxshield` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Upgraded GitHub Actions workflow steps to `actions/checkout@v7`, `actions/setup-node@v7`, and `github/codeql-action/upload-sarif@v4` in documentation and CI configs.
- Migrated repository, package metadata, SARIF `informationUri`, and documentation links to `floraneutron`.

### Added
- Added `ROADMAP.md` outlining `v0.1.1`, `v0.2.0`, and `v0.3.0+` milestones.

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
