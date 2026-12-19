# ctxshield

**面向 AI 编程仓库的零配置「上下文体检 + 防泄密护栏 + 指令防腐」CLI 与 GitHub Action。**

[![CI](https://github.com/floraneutron/ctxshield/actions/workflows/ci.yml/badge.svg)](https://github.com/floraneutron/ctxshield/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/floraneutron/ctxshield)](https://github.com/floraneutron/ctxshield/releases)
<!-- 执行 `npm publish` 后取消下方注释即可启用 npm 版本与周下载量徽章：
[![npm version](https://img.shields.io/npm/v/ctxshield)](https://www.npmjs.com/package/ctxshield)
[![npm weekly downloads](https://img.shields.io/npm/dw/ctxshield)](https://www.npmjs.com/package/ctxshield)
-->
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

**简体中文** | [English](README.md)

---

## 为什么需要 ctxshield？

在仓库中使用 **Codex CLI**、**Claude Code**、**Cursor**、**Antigravity** 或 **GitHub Copilot** 时，最容易遇到 3 类隐蔽问题：

1. **敏感文件与密钥泄露进 AI 上下文**：`.env`、私钥、本地数据库文件或源码里的硬编码密钥暴露给 AI 工具（哪怕已经写进 `.gitignore`，很多本地 Agent 仍会直接读取）。
2. **无效噪音狂烧 Token**：未屏蔽的 `dist/`、锁文件（lockfile）、sourcemap 或超大 JSON/CSV 数据文件，默默吃掉几十万 Token 并稀释检索质量。
3. **AI 指令文件腐烂（Context Rot）**：`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.cursorrules` 或 `.github/copilot-instructions.md` 中引用的文件路径或 `package.json` 脚本早已改名/删除，导致 Agent 产生幻觉或四处报错。

`ctxshield` 仅依赖 1 个轻量包（`ignore`），100% 本地离线运行，一条命令完成体检、评分、CI 门禁与安全增量修复。

---

## 快速上手

无需等待 npm 发版、无需手动克隆，直接通过 GitHub 即可体验：

```bash
# 免安装直接扫描当前仓库
npx github:floraneutron/ctxshield scan .

# 预览将生成的 AI ignore 规则（默认 dry-run，不修改任何文件）
npx github:floraneutron/ctxshield fix .

# 将托管区块幂等写入磁盘（完整保留用户手写规则）
npx github:floraneutron/ctxshield fix . --write
```

发布到 npm 后，也可直接使用 `npx ctxshield scan .` / `npx ctxshield fix .`。

从本地源码运行：

```bash
npm install
npm run build
node dist/cli.js scan .
```

---

## 运行效果预览

![ctxshield 终端真实运行效果：展示防泄密打码、Token 膨胀、AGENTS.md 断链检测及修复后 A 级体检报告](https://raw.githubusercontent.com/floraneutron/ctxshield/main/assets/demo-terminal.png)

---

## 命令与参数

### `ctxshield scan [dir]`

执行防泄密、Token 膨胀与 AI 指令防腐体检。

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-f, --format <fmt>` | `pretty` | 输出格式：`pretty`（终端彩色报告）\| `json` \| `markdown` \| `sarif` |
| `-t, --target <tool>` | `all` | 按指定工具的 ignore 视角体检：`all` \| `claude` \| `cursor` \| `codex` \| `antigravity` |
| `--fail-on <level>` | `error` | 触发非零退出码（`1`）的级别：`error` \| `warn` \| `none` |
| `--max-tokens <n>` | — | 设置 AI 可见估算 Token 上限，超标则报 `CS101` 错误 |
| `-o, --output <file>` | stdout | 将报告写入指定文件 |
| `--no-color` | `false` | 关闭终端 ANSI 着色（同时自动遵守 `NO_COLOR` 环境变量） |

### `ctxshield fix [dir]`

自动探测项目技术栈（Node/TS、Python、Rust、Go、Java、.NET）、敏感文件与噪音大户，在目标 ignore 文件中使用托管区块（`# >>> ctxshield managed` … `# <<< ctxshield managed`）安全增量更新。

- **默认只预览（Dry-Run）**：不加 `--write` 绝不改动磁盘。
- **幂等不破坏手写规则**：重复运行不会产生多余 diff，托管区块外的任何用户规则原样保留。

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-w, --write` | `false` | 确认写入磁盘 |
| `--targets <files>` | `.claudeignore,.cursorignore,.antigravityignore` | 逗号分隔的目标 ignore 文件列表 |
| `--json` | `false` | 以 JSON 格式输出修复计划 |
| `--no-color` | `false` | 关闭终端 ANSI 着色 |

### `ctxshield mcp`

启动内建的严格只读 **MCP（Model Context Protocol）** JSON-RPC 2.0 stdio 服务器：零新增运行时依赖，同时兼容 NDJSON 与 `Content-Length` 帧格式（支持协议版本 `2025-03-26` / `2024-11-05`）。

---

## MCP Server 接入（`ctxshield mcp`）

将 `ctxshield` 直接接入 **Codex CLI**、**Claude Code**、**Cursor** 或 **Antigravity**，让 AI Agent 在对话中按需体检上下文健康度、敏感文件风险与指令腐烂问题——**严格只读不写盘，密钥强制脱敏，stdout 零杂讯**。

### 暴露的 3 个只读工具

所有工具均声明 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: false`：

| 工具名 | 参数 | 说明 |
| :--- | :--- | :--- |
| `scan_context` | `directory?`、`target?`、`maxTokens?`、`format?`（`json` \| `markdown`） | 执行全量仓库体检，返回健康评分、Top Token 消耗文件与强制脱敏后的告警 |
| `check_context_rot` | `directory?` | 聚焦体检 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`.cursorrules`、`.github/copilot-instructions.md` 的 `CS201`–`CS203` 告警 |
| `plan_ignore_fix` | `directory?`、`targets?` | 生成严格只读的 Dry-Run（`write: false`）修复计划，返回探测到的技术栈、敏感文件、噪音路径与建议新增规则 |

### 客户端配置示例

#### Codex CLI

```bash
codex mcp add ctxshield -- npx -y github:floraneutron/ctxshield mcp
```

或手动写入 `~/.codex/config.toml`：

```toml
[mcp_servers.ctxshield]
command = "npx"
args = ["-y", "github:floraneutron/ctxshield", "mcp"]
```

#### Claude Code

```bash
claude mcp add ctxshield -- npx -y github:floraneutron/ctxshield mcp
```

或在项目根目录配置 `.mcp.json`：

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

在 `.cursor/mcp.json` 中添加：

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

在 Antigravity 的 `mcp_config.json` 中添加：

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

> 提示：若已本地克隆并执行过 `npm run build`，也可将上述配置改为 `"command": "node"` 与 `"args": ["/你的路径/ctxshield/dist/cli.js", "mcp"]`，实现毫秒级冷启动。

---

## 规则一览

| 规则 ID | 分类 | 级别 | 检查内容 |
| :--- | :--- | :--- | :--- |
| `CS001` | `secrets` | `error` | 敏感文件（`.env`、`.pem`、`.key`、`.sqlite`、`credentials.json` 等）同时暴露给 Git 和 AI Agent |
| `CS002` | `secrets` | `warn` | 敏感文件已加入 `.gitignore`，但未被 AI ignore 文件排除 |
| `CS003` | `secrets` | `error` | AI 可见文本中检出高置信度密钥或私钥头（**所有报告格式均强制打码脱敏**） |
| `CS101` | `bloat` | `error` | AI 可见估算 Token 总数超出 `--max-tokens` 预算上限 |
| `CS102` | `bloat` | `warn` | 未忽略的构建/缓存目录、lockfile、压缩包或大体积数据文件造成上下文膨胀 |
| `CS103` | `bloat` | `warn` | AI 可见估算 Token 总数超过 200,000 |
| `CS201` | `context-rot` | `warn` | AI 指令文件中引用了不存在的相对路径 |
| `CS202` | `context-rot` | `warn` | AI 指令文件中引用了 `package.json` 里不存在的 `npm` / `pnpm` / `yarn` 脚本 |
| `CS203` | `context-rot` | `warn` | 常驻 AI 指令文件超过建议体积（12 KB / ~3,000 tokens） |

---

## GitHub Action 集成

在仓库的 `.github/workflows/` 下添加以下配置，即可在每次 PR 自动生成 Markdown 摘要并上传 SARIF 到 GitHub Security 面板：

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

## 演进路线（Roadmap）

详见 [ROADMAP.md](ROADMAP.md)，涵盖 `v0.1.1`（Actions v7 / Node 24 原生 runner 支持、npm 首发与边界体验打磨）与 `v0.2.0`（`.ctxshieldrc.json` 配置、`Makefile`/`pyproject.toml`/`Cargo.toml` 跨语言命令防腐、`ctxshield init`）。内建只读 MCP Server 模式（`ctxshield mcp`）现已在 `main` 提供。

---

## 参与贡献与安全反馈

- 欢迎提交新框架规则、新误报修复或功能建议，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 发现安全隐患请参考 [SECURITY.md](SECURITY.md) 进行私密反馈。
- 本项目基于 [MIT License](LICENSE) 开源。
