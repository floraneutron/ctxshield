# AGENTS.md

Repository instructions for AI coding agents contributing to `ctxshield`.

## Architecture Overview

- `src/cli.ts`: Zero-dependency CLI entry point (`util.parseArgs`) implementing `scan`, `fix`, and `mcp`.
- `src/index.ts`: Public programmatic API entry barrel (`scanRepository`, `runFix`, `planFix`, MCP exports, reporters, scoring).
- `src/core.ts`: Core repository scan and fix orchestration (`scanRepository`, `runFix`, `planFix`).
- `src/mcp/server.ts`: Zero-dependency read-only MCP JSON-RPC 2.0 stdio server (`scan_context`, `check_context_rot`, `plan_ignore_fix`).
- `src/types.ts`: Shared interfaces and `RULE_CATALOG` (`CS001`–`CS203`).
- `src/scoring.ts`: Deterministic `0–100` score and `A–F` grade calculation.
- `src/scanner/ignore.ts`: `.gitignore` and AI ignore file loader across `claude`, `cursor`, `codex`, `antigravity`, and `all` targets.
- `src/scanner/walker.ts`: Safe repository traversal (no symlink traversal, skips `.git`, binary probe).
- `src/scanner/secrets.ts`: Sensitive filename classifier and high-confidence secret scanner with mandatory masking.
- `src/scanner/tokens.ts`: Transparent ASCII/CJK token heuristic and noise/bloat detector.
- `src/scanner/context-rot.ts`: Broken path, stale script, and instruction-size linter for AI instruction files.
- `src/fixer/ignore-fixer.ts`: Stack detection and idempotent managed-block writer (`# >>> ctxshield managed`).
- `src/reporters/pretty.ts`, `src/reporters/json.ts`, `src/reporters/markdown.ts`, `src/reporters/sarif.ts`: Report renderers.
- `action.yml`: GitHub Composite Action definition.

## Key Engineering Rules

1. **Minimal runtime dependencies**: Keep `ignore` as the sole runtime dependency unless explicitly approved.
2. **Never leak plaintext secrets**: Every secret finding must pass through `maskSecret` before reaching any reporter. In tests (such as `tests/scanner.test.ts`), construct synthetic secret strings dynamically at runtime instead of embedding realistic credential literals.
3. **Non-destructive fixer**: `fix` must remain dry-run by default and never alter lines outside `# >>> ctxshield managed` … `# <<< ctxshield managed`.
4. **Cross-platform paths**: Normalize scanned relative paths to POSIX `/` separators so outputs and ignore matching stay identical across Windows, macOS, and Linux.

## Verification Commands

Run all checks before committing or opening a PR:

```bash
npm run typecheck
npm test
npm run build
npm run scan:self
```
