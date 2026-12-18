# ctxshield Roadmap

This document outlines the planned evolution of `ctxshield`. Priorities may shift based on community feedback and real-world agent workflow needs.

> **中文导览**：本路线图规划了 `ctxshield` 接下来三个阶段的核心演进方向——`v0.1.1`（稳定性打磨与 npm 首发）、`v0.2.0`（可配置化、跨语言指令防腐、初始化脚手架与内建只读 MCP Server）以及 `v0.3.0+`（生态与 Monorepo 支持）。

---

## `v0.1.1` — Stability & Polish

Focus: harden runtime compatibility, ship the initial public npm release, and polish secret-scanning edge cases.

- **GitHub Actions v7 & Node 24 Native Runner Support**: Ensure CI workflows, composite action (`action.yml`), and documentation align with `actions/checkout@v7`, `actions/setup-node@v7`, and Node.js 24 native execution.
- **Public npm Release & Badges**: Publish `ctxshield` to the npm registry and activate live npm version and weekly download badges in `README.md` / `README.zh-CN.md`.
- **Credential & Edge-Case Refinements**: Improve detection and placeholder handling for `.npmrc` auth tokens, quoted credentials in config files, and cross-platform path normalization edge cases.

> 中文简述：完善 Actions v7 / Node 24 原生 runner 兼容性；完成 npm 公开首发并启用版本与周下载量徽章；打磨 `.npmrc` 与带引号凭据识别及跨平台路径边界体验。

---

## `v0.2.0` — Configurable & Multi-Ecosystem

Focus: move from zero-config defaults to customizable team policies, multi-language context-rot checks, and direct agent integration.

1. **`.ctxshieldrc.json` Configuration Support**
   - Per-rule severity overrides and rule enable/disable toggles.
   - Custom path allowlists/ignore overrides to suppress known safe fixtures or patterns.
   - Default token budget (`maxTokens`) and custom secret regex patterns with mandatory redaction.
2. **Cross-Language Command-Rot Validation**
   - Extend `CS202` beyond `package.json` scripts (`npm` / `pnpm` / `yarn`) to detect stale command references in agent instruction files against:
     - `Makefile` targets (`make <target>`)
     - `pyproject.toml` scripts / Poetry / uv / Hatch entrypoints
     - `Cargo.toml` workspaces and binary/package targets
3. **`ctxshield init`**
   - Inspect repository layout, language toolchains, and verified scripts to generate a clean, minimal, hallucination-free starter `AGENTS.md`.
4. **Built-in Read-Only MCP Server (`ctxshield mcp`)**
   - Expose read-only stdio MCP tools (`scan_context`, `check_context_rot`, `plan_ignore_fix`) so **Codex CLI**, **Claude Code**, **Cursor**, and **Antigravity** can invoke `ctxshield` natively without shelling out.

> 中文简述：支持 `.ctxshieldrc.json` 自定义规则/白名单/Token 预算/敏感模式；扩展 `Makefile`、`pyproject.toml`、`Cargo.toml` 的跨语言命令断链校验；提供 `ctxshield init` 生成无幻觉初始 `AGENTS.md`；新增 `ctxshield mcp` 只读 stdio MCP Server 模式。

---

## `v0.3.0+` — Ecosystem & Community

Focus: developer workflow automation and large-scale repository ergonomics.

- **Pre-commit Hook Integration**: First-class `pre-commit` / `lefthook` / `husky` presets to catch exposed secrets and instruction rot locally before commit.
- **Monorepo Per-Package Budget Reports**: Workspace-aware token footprint breakdowns and per-package health scores for pnpm/npm/Cargo/uv monorepos.

> 中文简述：提供 `pre-commit` 等本地 Git Hook 集成方案，以及面向 Monorepo 的分包 Token 预算与健康度报告。
