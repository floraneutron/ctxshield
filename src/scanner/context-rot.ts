import fs from 'node:fs';
import path from 'node:path';
import type { ContextFileSummary, Finding, WalkedFile } from '../types.js';
import { estimateFileTokens } from './tokens.js';

export interface ContextRotOptions {
  rootDir: string;
  maxContextFileBytes?: number;
  maxContextFileTokens?: number;
  isGitIgnored?: (relPath: string) => boolean;
}

export interface ContextRotResult {
  contextFiles: ContextFileSummary[];
  findings: Finding[];
}

const DEFAULT_MAX_CONTEXT_BYTES = 12 * 1024; // 12 KB
const DEFAULT_MAX_CONTEXT_TOKENS = 3_000;

const ROOT_CONTEXT_PATHS = new Set([
  '.cursorrules',
  '.github/copilot-instructions.md',
]);

const CONTEXT_BASENAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

const SHELL_FENCE_LANGS = new Set([
  '',
  'sh',
  'bash',
  'zsh',
  'shell',
  'console',
  'powershell',
  'pwsh',
  'cmd',
  'bat',
  'text',
  'txt',
]);

const KNOWN_SOURCE_TOP_DIRS = new Set([
  'src',
  'tests',
  'test',
  'lib',
  'docs',
  'doc',
  'scripts',
  'packages',
  'apps',
  'config',
  'cmd',
  'internal',
  'pkg',
  'bin',
  'public',
  'assets',
  '.github',
  '.vscode',
]);

const KNOWN_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.yml',
  '.yaml',
  '.toml',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.rb',
  '.php',
  '.cs',
  '.cpp',
  '.cc',
  '.c',
  '.h',
  '.hpp',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.vue',
  '.svelte',
  '.sh',
  '.bash',
  '.ps1',
  '.sql',
  '.txt',
  '.xml',
  '.env',
  '.lock',
]);

const MIME_PREFIXES = new Set([
  'application',
  'text',
  'image',
  'audio',
  'video',
  'font',
  'multipart',
  'model',
]);

const PLACEHOLDER_FIRST_SEGMENTS = new Set([
  'path',
  'owner',
  'org',
  'user',
  'repo',
  'your-repo',
  'example',
  'foo',
  'bar',
]);

const PNPM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'uninstall',
  'un',
  'update',
  'up',
  'upgrade',
  'exec',
  'dlx',
  'create',
  'init',
  'publish',
  'pack',
  'login',
  'logout',
  'whoami',
  'audit',
  'outdated',
  'list',
  'ls',
  'why',
  'prune',
  'store',
  'env',
  'config',
  'patch',
  'patch-commit',
  'setup',
  'self-update',
  'help',
  'run',
  'version',
  'link',
  'unlink',
  'rebuild',
  'fetch',
  'dedupe',
  'licenses',
  'deploy',
  'root',
  'bin',
  'server',
  'recursive',
  'import',
  'approve-builds',
]);

const YARN_BUILTINS = new Set([
  'install',
  'add',
  'remove',
  'upgrade',
  'up',
  'dlx',
  'exec',
  'create',
  'init',
  'publish',
  'pack',
  'login',
  'logout',
  'npm',
  'info',
  'why',
  'list',
  'cache',
  'config',
  'workspaces',
  'workspace',
  'set',
  'plugin',
  'patch',
  'patch-commit',
  'audit',
  'outdated',
  'version',
  'link',
  'unlink',
  'help',
  'run',
  'node',
  'bin',
  'constraints',
  'dedupe',
  'rebuild',
  'stage',
  'unplug',
]);

const PLACEHOLDER_SCRIPT_NAMES = new Set([
  'script',
  'script-name',
  'your-script',
  'command',
  'cmd',
  'name',
  'task',
  'foo',
  'bar',
]);

export function isAgentContextFile(relPath: string): boolean {
  if (ROOT_CONTEXT_PATHS.has(relPath)) {
    return true;
  }
  const baseName = path.posix.basename(relPath);
  return CONTEXT_BASENAMES.has(baseName);
}

function readPackageScripts(rootDir: string): Set<string> | null {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed || typeof parsed !== 'object' || !parsed.scripts || typeof parsed.scripts !== 'object') {
      return new Set<string>();
    }
    return new Set(Object.keys(parsed.scripts));
  } catch {
    return null;
  }
}

function collectTopLevelDirs(rootDir: string): Set<string> {
  const dirs = new Set<string>();
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== '.git') {
        dirs.add(entry.name);
      }
    }
  } catch {
    // Ignore read errors
  }
  return dirs;
}

function cleanCandidatePath(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('<') && cleaned.endsWith('>')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  // Strip optional markdown link title: `path "title"` or `path 'title'`
  const spaceIdx = cleaned.search(/\s+/);
  if (spaceIdx > 0) {
    cleaned = cleaned.slice(0, spaceIdx);
  }
  // Strip query string and fragment anchor
  cleaned = cleaned.split('#')[0] ?? '';
  cleaned = cleaned.split('?')[0] ?? '';
  // Strip trailing sentence punctuation
  cleaned = cleaned.replace(/[,;:.)]+$/, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep original if malformed URI encoding
  }
  return cleaned.trim();
}

function isLikelyRepoPath(
  candidate: string,
  source: 'markdown-link' | 'backtick',
  topLevelDirs: ReadonlySet<string>,
): boolean {
  if (!candidate || candidate.length > 240) {
    return false;
  }

  // Skip anchors, absolute paths, URLs, URI schemes, and Windows drive paths.
  if (
    candidate.startsWith('#') ||
    candidate.startsWith('/') ||
    candidate.startsWith('//') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)
  ) {
    return false;
  }

  // Skip CLI flags, scoped packages, wildcards, placeholders, and code expressions.
  if (
    candidate.startsWith('-') ||
    candidate.startsWith('@') ||
    /[*?<>"{}$[\]|'`();=\s]/.test(candidate) ||
    candidate.includes('...')
  ) {
    return false;
  }

  const normalized = candidate.replace(/\\/g, '/');
  if (normalized === '.' || normalized === '..') {
    return false;
  }

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) {
    return false;
  }

  // Filter MIME types like `application/json`, `text/plain`.
  const firstSegment = segments[0] ?? '';
  const lastSegment = segments[segments.length - 1] ?? '';
  if (
    segments.length === 2 &&
    MIME_PREFIXES.has(firstSegment.toLowerCase()) &&
    !lastSegment.includes('.')
  ) {
    return false;
  }

  if (source === 'markdown-link') {
    return true;
  }

  // Backtick extraction is stricter to avoid false positives on prose/labels/examples.
  const hasExplicitRelativePrefix =
    normalized.startsWith('./') || normalized.startsWith('../');
  const hasSlash = normalized.includes('/');

  if (!hasSlash && !hasExplicitRelativePrefix) {
    return false;
  }

  if (hasExplicitRelativePrefix) {
    return true;
  }

  // Filter obvious placeholder paths like `owner/repo` or `path/to/file.ts`.
  if (PLACEHOLDER_FIRST_SEGMENTS.has(firstSegment.toLowerCase())) {
    return false;
  }

  if (topLevelDirs.has(firstSegment) || KNOWN_SOURCE_TOP_DIRS.has(firstSegment)) {
    return true;
  }

  const ext = path.posix.extname(lastSegment).toLowerCase();
  if (ext && KNOWN_FILE_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

function pathExistsWithinRepo(
  rootDir: string,
  contextFileRelPath: string,
  candidate: string,
  isGitIgnored?: (relPath: string) => boolean,
): boolean {
  const normalizedRoot = path.resolve(rootDir);
  const normalizedCandidate = candidate.replace(/\\/g, '/');
  const contextDir = path.posix.dirname(contextFileRelPath);

  const probePaths: string[] = [];
  if (contextDir && contextDir !== '.') {
    probePaths.push(path.resolve(normalizedRoot, contextDir, normalizedCandidate));
  }
  probePaths.push(path.resolve(normalizedRoot, normalizedCandidate));

  for (const resolved of probePaths) {
    const relative = path.relative(normalizedRoot, resolved);
    // Reject paths escaping the repository root.
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      continue;
    }
    if (fs.existsSync(resolved)) {
      return true;
    }
  }

  // Do not flag generated/build artifacts explicitly listed in .gitignore (e.g. dist/cli.js before build).
  if (isGitIgnored) {
    const cleanRel = normalizedCandidate.replace(/^\.\//, '');
    if (cleanRel && !cleanRel.startsWith('../')) {
      if (isGitIgnored(cleanRel) || isGitIgnored(`${cleanRel.replace(/\/$/, '')}/`)) {
        return true;
      }
    }
  }

  return false;
}

interface ExtractedScriptRef {
  manager: 'npm' | 'pnpm' | 'yarn';
  scriptName: string;
}

function extractScriptRefsFromSegment(
  segment: string,
  allowBareNpmTestStart: boolean,
): ExtractedScriptRef[] {
  const refs: ExtractedScriptRef[] = [];

  // npm run <script> / npm run-script <script>
  const npmRunRegex = /\bnpm\s+run(?:-script)?\s+([A-Za-z0-9:._-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = npmRunRegex.exec(segment)) !== null) {
    const scriptName = match[1];
    if (scriptName && !scriptName.startsWith('-')) {
      refs.push({ manager: 'npm', scriptName });
    }
  }

  // npm test / npm start (only in command contexts to avoid prose false positives)
  if (allowBareNpmTestStart) {
    const npmBuiltInRunRegex = /\bnpm\s+(test|start)\b/g;
    while ((match = npmBuiltInRunRegex.exec(segment)) !== null) {
      const scriptName = match[1];
      if (scriptName) {
        refs.push({ manager: 'npm', scriptName });
      }
    }
  }

  // pnpm run <script>
  const pnpmRunRegex = /\bpnpm\s+run\s+([A-Za-z0-9:._-]+)/g;
  while ((match = pnpmRunRegex.exec(segment)) !== null) {
    const scriptName = match[1];
    if (scriptName && !scriptName.startsWith('-')) {
      refs.push({ manager: 'pnpm', scriptName });
    }
  }

  // pnpm <script> (in command contexts, excluding built-in subcommands)
  if (allowBareNpmTestStart) {
    const pnpmShortRegex = /\bpnpm\s+([A-Za-z0-9:._-]+)/g;
    while ((match = pnpmShortRegex.exec(segment)) !== null) {
      const scriptName = match[1];
      if (
        scriptName &&
        !scriptName.startsWith('-') &&
        !PNPM_BUILTINS.has(scriptName)
      ) {
        refs.push({ manager: 'pnpm', scriptName });
      }
    }
  }

  // yarn run <script>
  const yarnRunRegex = /\byarn\s+run\s+([A-Za-z0-9:._-]+)/g;
  while ((match = yarnRunRegex.exec(segment)) !== null) {
    const scriptName = match[1];
    if (scriptName && !scriptName.startsWith('-')) {
      refs.push({ manager: 'yarn', scriptName });
    }
  }

  // yarn <script> (in command contexts, excluding built-in subcommands)
  if (allowBareNpmTestStart) {
    const yarnShortRegex = /\byarn\s+([A-Za-z0-9:._-]+)/g;
    while ((match = yarnShortRegex.exec(segment)) !== null) {
      const scriptName = match[1];
      if (
        scriptName &&
        !scriptName.startsWith('-') &&
        !YARN_BUILTINS.has(scriptName)
      ) {
        refs.push({ manager: 'yarn', scriptName });
      }
    }
  }

  return refs;
}

/**
 * Analyzes AI instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules,
 * .github/copilot-instructions.md) for broken relative paths, stale package scripts,
 * and oversized always-loaded context.
 */
export function scanContextRot(
  files: readonly WalkedFile[],
  options: ContextRotOptions,
): ContextRotResult {
  const maxBytes = options.maxContextFileBytes ?? DEFAULT_MAX_CONTEXT_BYTES;
  const maxTokens = options.maxContextFileTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const packageScripts = readPackageScripts(options.rootDir);
  const topLevelDirs = collectTopLevelDirs(options.rootDir);

  const contextFiles: ContextFileSummary[] = [];
  const findings: Finding[] = [];

  for (const file of files) {
    if (file.ignoredByGit || file.ignoredByAi || file.isBinary || !isAgentContextFile(file.relPath)) {
      continue;
    }

    const content = file.text ?? '';
    const tokens = estimateFileTokens(file);
    const bloated = file.bytes > maxBytes || tokens > maxTokens;

    let brokenPaths = 0;
    let brokenScripts = 0;

    if (bloated) {
      findings.push({
        ruleId: 'CS203',
        category: 'context-rot',
        severity: 'warn',
        file: file.relPath,
        message: `AI instruction file "${file.relPath}" is oversized (${(file.bytes / 1024).toFixed(1)} KB, ~${tokens.toLocaleString('en-US')} tokens; recommended <= ${(maxBytes / 1024).toFixed(0)} KB / ${maxTokens.toLocaleString('en-US')} tokens).`,
        suggestion:
          'Split deep reference material into linked docs or scoped subdirectory instruction files to reduce per-turn token overhead.',
      });
    }

    const lines = content.split(/\r?\n/);
    let inFence = false;
    let fenceChar = '';
    let fenceLang = '';

    const reportedPaths = new Set<string>();
    const reportedScripts = new Set<string>();

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      const lineNum = idx + 1;
      const trimmed = line.trim();

      // Track fenced code blocks (``` or ~~~)
      const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/.exec(trimmed);
      if (fenceMatch) {
        const marker = fenceMatch[1] ?? '';
        const char = marker[0] ?? '`';
        if (!inFence) {
          inFence = true;
          fenceChar = char;
          fenceLang = (fenceMatch[2] ?? '').toLowerCase();
        } else if (char === fenceChar) {
          inFence = false;
          fenceChar = '';
          fenceLang = '';
        }
        continue;
      }

      if (inFence) {
        // Inside fenced code blocks: skip path linting, only lint package scripts in shell blocks.
        if (packageScripts && SHELL_FENCE_LANGS.has(fenceLang)) {
          const refs = extractScriptRefsFromSegment(line, true);
          for (const ref of refs) {
            if (PLACEHOLDER_SCRIPT_NAMES.has(ref.scriptName.toLowerCase())) {
              continue;
            }
            if (!packageScripts.has(ref.scriptName)) {
              const key = `${ref.manager}:${ref.scriptName}`;
              if (!reportedScripts.has(key)) {
                reportedScripts.add(key);
                brokenScripts += 1;
                findings.push(buildBrokenScriptFinding(file.relPath, lineNum, ref, packageScripts));
              }
            }
          }
        }
        continue;
      }

      // Outside fenced code blocks: check Markdown links [label](target)
      const mdLinkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;
      let mdMatch: RegExpExecArray | null;
      while ((mdMatch = mdLinkRegex.exec(line)) !== null) {
        const rawTarget = mdMatch[1] ?? '';
        const cleaned = cleanCandidatePath(rawTarget);
        if (!isLikelyRepoPath(cleaned, 'markdown-link', topLevelDirs)) {
          continue;
        }
        if (
          !reportedPaths.has(cleaned) &&
          !pathExistsWithinRepo(options.rootDir, file.relPath, cleaned, options.isGitIgnored)
        ) {
          reportedPaths.add(cleaned);
          brokenPaths += 1;
          findings.push({
            ruleId: 'CS201',
            category: 'context-rot',
            severity: 'warn',
            file: file.relPath,
            line: lineNum,
            message: `Broken relative path "${cleaned}" referenced in ${file.relPath}.`,
            snippet: trimmed.slice(0, 96),
            suggestion: `Verify whether "${cleaned}" was renamed or deleted and update ${file.relPath}.`,
          });
        }
      }

      // Outside fenced code blocks: check inline backticks `...`
      const backtickRegex = /`([^`\n]+)`/g;
      let btMatch: RegExpExecArray | null;
      while ((btMatch = backtickRegex.exec(line)) !== null) {
        const rawCode = (btMatch[1] ?? '').trim();
        if (!rawCode) {
          continue;
        }

        // Check scripts inside inline backticks (command context)
        if (packageScripts) {
          const refs = extractScriptRefsFromSegment(rawCode, true);
          for (const ref of refs) {
            if (PLACEHOLDER_SCRIPT_NAMES.has(ref.scriptName.toLowerCase())) {
              continue;
            }
            if (!packageScripts.has(ref.scriptName)) {
              const key = `${ref.manager}:${ref.scriptName}`;
              if (!reportedScripts.has(key)) {
                reportedScripts.add(key);
                brokenScripts += 1;
                findings.push(buildBrokenScriptFinding(file.relPath, lineNum, ref, packageScripts));
              }
            }
          }
        }

        // Check file paths inside inline backticks
        const cleaned = cleanCandidatePath(rawCode);
        if (!isLikelyRepoPath(cleaned, 'backtick', topLevelDirs)) {
          continue;
        }
        if (
          !reportedPaths.has(cleaned) &&
          !pathExistsWithinRepo(options.rootDir, file.relPath, cleaned, options.isGitIgnored)
        ) {
          reportedPaths.add(cleaned);
          brokenPaths += 1;
          findings.push({
            ruleId: 'CS201',
            category: 'context-rot',
            severity: 'warn',
            file: file.relPath,
            line: lineNum,
            message: `Broken relative path "${cleaned}" referenced in ${file.relPath}.`,
            snippet: trimmed.slice(0, 96),
            suggestion: `Verify whether "${cleaned}" was renamed or deleted and update ${file.relPath}.`,
          });
        }
      }

      // Also catch explicit `npm run <script>` / `pnpm run <script>` / `yarn run <script>` in plain prose
      if (packageScripts) {
        const lineWithoutBackticks = line.replace(/`[^`\n]+`/g, ' ');
        const plainRefs = extractScriptRefsFromSegment(lineWithoutBackticks, false);
        for (const ref of plainRefs) {
          if (PLACEHOLDER_SCRIPT_NAMES.has(ref.scriptName.toLowerCase())) {
            continue;
          }
          if (!packageScripts.has(ref.scriptName)) {
            const key = `${ref.manager}:${ref.scriptName}`;
            if (!reportedScripts.has(key)) {
              reportedScripts.add(key);
              brokenScripts += 1;
              findings.push(buildBrokenScriptFinding(file.relPath, lineNum, ref, packageScripts));
            }
          }
        }
      }
    }

    contextFiles.push({
      path: file.relPath,
      bytes: file.bytes,
      tokens,
      brokenPaths,
      brokenScripts,
      bloated,
    });
  }

  return { contextFiles, findings };
}

function buildBrokenScriptFinding(
  file: string,
  line: number,
  ref: ExtractedScriptRef,
  availableScripts: ReadonlySet<string>,
): Finding {
  const available = [...availableScripts].sort().slice(0, 8);
  const availableHint =
    available.length > 0
      ? `Available package.json scripts: ${available.join(', ')}.`
      : 'package.json currently defines no scripts.';

  return {
    ruleId: 'CS202',
    category: 'context-rot',
    severity: 'warn',
    file,
    line,
    message: `Referenced ${ref.manager} script "${ref.scriptName}" does not exist in package.json.`,
    suggestion: `Update the command in ${file} or add "${ref.scriptName}" to package.json scripts. ${availableHint}`,
  };
}
