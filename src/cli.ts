#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_FIX_TARGETS,
  VERSION,
  formatJson,
  formatMarkdown,
  formatPretty,
  formatSarif,
  runFix,
  scanRepository,
  shouldFail,
  startMcpServer,
  type FailOnLevel,
  type FixPlan,
  type OutputFormat,
  type TargetTool,
} from './index.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const VALID_FORMATS = new Set<OutputFormat>(['pretty', 'json', 'markdown', 'sarif']);
const VALID_FAIL_ON = new Set<FailOnLevel>(['error', 'warn', 'none']);
const VALID_TARGETS = new Set<TargetTool>(['all', 'claude', 'cursor', 'codex', 'antigravity']);

const HELP_TEXT = `ctxshield v${VERSION} — AI coding repository context health & secret-leak guardrails

Usage:
  ctxshield scan [dir] [options]
  ctxshield fix  [dir] [options]
  ctxshield mcp  [options]
  ctxshield --help | --version

Commands:
  scan [dir]   Audit secrets, AI context bloat/tokens, and agent instruction rot (default: ".")
  fix  [dir]   Preview (dry-run) or apply idempotent AI ignore managed blocks (default: ".")
  mcp          Start the strictly read-only MCP JSON-RPC 2.0 stdio server

Scan options:
  -f, --format <fmt>      Output format: pretty | json | markdown | sarif (default: pretty)
  -t, --target <tool>     AI ignore view: all | claude | cursor | codex | antigravity (default: all)
      --fail-on <level>   Exit non-zero on: error | warn | none (default: error)
      --max-tokens <n>    Fail with error if AI-visible estimated tokens exceed <n>
  -o, --output <file>     Write formatted report to a file instead of stdout
      --no-color          Disable ANSI colors in pretty output

Fix options:
  -w, --write             Write changes to disk (default is dry-run preview)
      --targets <files>   Comma-separated ignore files (default: ${DEFAULT_FIX_TARGETS.join(',')})
      --json              Output fix plan as JSON
      --no-color          Disable ANSI colors

Examples:
  ctxshield scan .
  ctxshield scan . --format sarif --output ctxshield.sarif
  ctxshield scan . --target claude --max-tokens 120000 --fail-on warn
  ctxshield fix .
  ctxshield fix . --write --targets .claudeignore,.cursorignore,.antigravityignore
  ctxshield mcp
`;

function formatFixPretty(plan: FixPlan, noColor: boolean): string {
  const useColor =
    !noColor &&
    process.env['NO_COLOR'] === undefined &&
    (process.env['FORCE_COLOR'] !== undefined || Boolean(process.stdout.isTTY));

  const c = useColor
    ? {
        reset: '\x1b[0m',
        bold: '\x1b[1m',
        dim: '\x1b[2m',
        green: '\x1b[32m',
        yellow: '\x1b[33m',
        cyan: '\x1b[36m',
        gray: '\x1b[90m',
      }
    : {
        reset: '',
        bold: '',
        dim: '',
        green: '',
        yellow: '',
        cyan: '',
        gray: '',
      };

  const lines: string[] = [];
  const modeBadge = plan.written
    ? `${c.green}${c.bold}WRITTEN${c.reset}`
    : `${c.yellow}${c.bold}DRY-RUN${c.reset}`;

  lines.push('');
  lines.push(`${c.bold}${c.cyan}ctxshield fix${c.reset} ${c.dim}v${VERSION}${c.reset}  [${modeBadge}]`);
  lines.push(`${c.gray}${'─'.repeat(72)}${c.reset}`);
  lines.push(`  Detected stack(s) : ${c.bold}${plan.detectedStacks.join(', ')}${c.reset}`);
  if (plan.detectedSensitiveFiles.length > 0) {
    lines.push(
      `  Sensitive files   : ${c.yellow}${plan.detectedSensitiveFiles.join(', ')}${c.reset}`,
    );
  }
  if (plan.detectedNoisePaths.length > 0) {
    lines.push(`  Noise paths       : ${c.yellow}${plan.detectedNoisePaths.join(', ')}${c.reset}`);
  }
  lines.push('');

  for (const target of plan.targets) {
    if (!target.changed) {
      lines.push(
        `  ${c.green}[ok]${c.reset} ${c.cyan}${target.file}${c.reset} ${c.dim}— already up to date (idempotent, no changes)${c.reset}`,
      );
      continue;
    }

    const action = !target.exists
      ? plan.written
        ? 'created'
        : 'would create'
      : target.hasManagedBlock
        ? plan.written
          ? 'updated managed block'
          : 'would update managed block'
        : plan.written
          ? 'appended managed block'
          : 'would append managed block';

    lines.push(
      `  ${plan.written ? c.green : c.yellow}[${action}]${c.reset} ${c.cyan}${target.file}${c.reset} ${c.dim}(+${target.rulesToAdd.length} rule(s))${c.reset}`,
    );
    const preview = target.rulesToAdd.slice(0, 12);
    for (const rule of preview) {
      lines.push(`      ${c.green}+${c.reset} ${rule}`);
    }
    if (target.rulesToAdd.length > preview.length) {
      lines.push(
        `      ${c.dim}... and ${target.rulesToAdd.length - preview.length} more rule(s)${c.reset}`,
      );
    }
  }

  lines.push('');
  if (!plan.written) {
    const anyChanges = plan.targets.some((t) => t.changed);
    if (anyChanges) {
      lines.push(
        `${c.dim}Dry-run only — no files were modified. Re-run with ${c.reset}${c.bold}--write${c.reset}${c.dim} to apply.${c.reset}`,
      );
    } else {
      lines.push(`${c.green}All target ignore files are already up to date.${c.reset}`);
    }
  } else {
    lines.push(`${c.green}Applied managed ignore updates safely without altering user rules.${c.reset}`);
  }
  lines.push('');

  return lines.join('\n');
}

function handleScan(args: string[], io: CliIo): number {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      format: { type: 'string', short: 'f', default: 'pretty' },
      target: { type: 'string', short: 't', default: 'all' },
      'fail-on': { type: 'string', default: 'error' },
      'max-tokens': { type: 'string' },
      output: { type: 'string', short: 'o' },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const format = parsed.values.format as OutputFormat;
  if (!VALID_FORMATS.has(format)) {
    io.stderr(`Error: Invalid --format "${format}". Expected one of: pretty, json, markdown, sarif.\n`);
    return 2;
  }

  const target = parsed.values.target as TargetTool;
  if (!VALID_TARGETS.has(target)) {
    io.stderr(
      `Error: Invalid --target "${target}". Expected one of: all, claude, cursor, codex, antigravity.\n`,
    );
    return 2;
  }

  const failOn = parsed.values['fail-on'] as FailOnLevel;
  if (!VALID_FAIL_ON.has(failOn)) {
    io.stderr(`Error: Invalid --fail-on "${failOn}". Expected one of: error, warn, none.\n`);
    return 2;
  }

  let maxTokens: number | undefined;
  if (parsed.values['max-tokens'] !== undefined) {
    const raw = parsed.values['max-tokens'];
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
      io.stderr(`Error: --max-tokens must be a positive integer, got "${raw}".\n`);
      return 2;
    }
    maxTokens = Number(raw);
  }

  const dir = parsed.positionals[0] ?? '.';
  const report = scanRepository({
    rootDir: dir,
    target,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  });

  let rendered: string;
  switch (format) {
    case 'json':
      rendered = formatJson(report);
      break;
    case 'markdown':
      rendered = formatMarkdown(report);
      break;
    case 'sarif':
      rendered = formatSarif(report);
      break;
    case 'pretty':
      rendered = formatPretty(report, {
        ...(parsed.values['no-color'] ? { color: false } : {}),
      });
      break;
  }

  if (parsed.values.output) {
    const outPath = path.resolve(parsed.values.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, 'utf8');
  } else {
    io.stdout(rendered);
  }

  return shouldFail(report, failOn) ? 1 : 0;
}

function handleFix(args: string[], io: CliIo): number {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      write: { type: 'boolean', short: 'w', default: false },
      targets: { type: 'string' },
      json: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const dir = parsed.positionals[0] ?? '.';
  const targets = parsed.values.targets
    ? parsed.values.targets
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;

  const plan = runFix({
    rootDir: dir,
    write: parsed.values.write === true,
    ...(targets && targets.length > 0 ? { targets } : {}),
  });

  if (parsed.values.json) {
    io.stdout(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    io.stdout(formatFixPretty(plan, parsed.values['no-color'] === true));
  }

  return 0;
}

function handleMcp(args: string[], io: CliIo): number {
  const parsed = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  startMcpServer();
  return 0;
}

export function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): number {
  if (argv.length === 0) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const first = argv[0] ?? '';

  if (first === '--help' || first === '-h' || first === 'help') {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (first === '--version' || first === '-v') {
    io.stdout(`ctxshield ${VERSION}\n`);
    return 0;
  }

  try {
    if (first === 'scan') {
      return handleScan(argv.slice(1), io);
    }
    if (first === 'fix') {
      return handleFix(argv.slice(1), io);
    }
    if (first === 'mcp') {
      return handleMcp(argv.slice(1), io);
    }

    io.stderr(`Error: Unknown command "${first}". Run "ctxshield --help" for usage.\n`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}\n`);
    return 2;
  }
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const currentFile = fs.realpathSync(fileURLToPath(import.meta.url));
    const invokedFile = fs.realpathSync(path.resolve(entry));
    return currentFile === invokedFile;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const exitCode = runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
