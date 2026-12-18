import fs from 'node:fs';
import path from 'node:path';
import type { FixOptions, FixPlan, FixTargetPlan, TechStack } from '../types.js';

export const MANAGED_BLOCK_START = '# >>> ctxshield managed';
export const MANAGED_BLOCK_END = '# <<< ctxshield managed';
const MANAGED_BLOCK_NOTICE = '# Managed by ctxshield — rules outside this block are preserved untouched.';

export const DEFAULT_FIX_TARGETS = [
  '.claudeignore',
  '.cursorignore',
  '.antigravityignore',
];

const COMMON_SECRET_RULES = [
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '*.sqlite',
  '*.sqlite3',
  '*.db',
  'credentials.json',
  'service-account.json',
  'terraform.tfstate',
  'terraform.tfstate.*',
];

const STACK_RULES: Record<TechStack, readonly string[]> = {
  node: [
    'node_modules/',
    'dist/',
    'build/',
    '.next/',
    '.nuxt/',
    'coverage/',
    '*.min.js',
    '*.min.css',
    '*.map',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lockb',
  ],
  python: [
    '__pycache__/',
    '*.pyc',
    '.venv/',
    'venv/',
    '.pytest_cache/',
    '.mypy_cache/',
    'dist/',
    'build/',
    '*.egg-info/',
    'poetry.lock',
  ],
  rust: ['target/', 'Cargo.lock'],
  go: ['vendor/', 'bin/', 'go.sum'],
  java: ['target/', 'build/', '.gradle/', '*.class', '*.jar'],
  dotnet: ['bin/', 'obj/'],
  generic: ['dist/', 'build/', 'coverage/', '*.min.js', '*.min.css', '*.map'],
};

/**
 * Detects repository tech stacks from root marker files.
 */
export function detectTechStacks(rootDir: string): TechStack[] {
  const stacks = new Set<TechStack>();

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(rootDir);
  } catch {
    return ['generic'];
  }

  const entrySet = new Set(entries);

  if (
    entrySet.has('package.json') ||
    entrySet.has('tsconfig.json') ||
    entrySet.has('pnpm-lock.yaml') ||
    entrySet.has('yarn.lock') ||
    entrySet.has('package-lock.json')
  ) {
    stacks.add('node');
  }

  if (
    entrySet.has('pyproject.toml') ||
    entrySet.has('requirements.txt') ||
    entrySet.has('setup.py') ||
    entrySet.has('Pipfile')
  ) {
    stacks.add('python');
  }

  if (entrySet.has('Cargo.toml')) {
    stacks.add('rust');
  }

  if (entrySet.has('go.mod')) {
    stacks.add('go');
  }

  if (
    entrySet.has('pom.xml') ||
    entrySet.has('build.gradle') ||
    entrySet.has('build.gradle.kts')
  ) {
    stacks.add('java');
  }

  if (entries.some((name) => name.endsWith('.csproj') || name.endsWith('.sln'))) {
    stacks.add('dotnet');
  }

  if (stacks.size === 0) {
    stacks.add('generic');
  }

  return [...stacks];
}

function buildDesiredRules(
  stacks: readonly TechStack[],
  detectedSensitiveFiles: readonly string[],
  detectedNoisePaths: readonly string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushRule = (rule: string): void => {
    const trimmed = rule.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  for (const rule of COMMON_SECRET_RULES) {
    pushRule(rule);
  }

  for (const stack of stacks) {
    for (const rule of STACK_RULES[stack]) {
      pushRule(rule);
    }
  }

  // Add concrete repo-specific sensitive files not already covered by generic globs.
  for (const relPath of detectedSensitiveFiles) {
    const base = path.posix.basename(relPath).toLowerCase();
    const ext = path.posix.extname(base);
    const alreadyCovered =
      base === '.env' ||
      base.startsWith('.env.') ||
      ext === '.pem' ||
      ext === '.key' ||
      ext === '.p12' ||
      ext === '.pfx' ||
      ext === '.sqlite' ||
      ext === '.sqlite3' ||
      ext === '.db' ||
      base === 'id_rsa' ||
      base === 'id_ed25519' ||
      base === 'credentials.json' ||
      base === 'service-account.json';
    if (!alreadyCovered) {
      pushRule(relPath);
    }
  }

  // Add concrete detected noise paths (e.g. large JSON/CSV fixtures or unignored build dirs).
  for (const noisePath of detectedNoisePaths) {
    pushRule(noisePath);
  }

  return ordered;
}

function extractRuleSet(lines: readonly string[]): Set<string> {
  const rules = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    rules.add(trimmed);
  }
  return rules;
}

export interface ManagedBlockMergeResult {
  hasManagedBlock: boolean;
  managedRules: string[];
  rulesToAdd: string[];
  changed: boolean;
  nextContent: string;
}

/**
 * Computes an idempotent managed-block merge while leaving all user-authored rules untouched.
 */
export function mergeManagedBlock(
  existingContent: string | null,
  desiredRules: readonly string[],
): ManagedBlockMergeResult {
  const eol = existingContent !== null && existingContent.includes('\r\n') ? '\r\n' : '\n';

  if (existingContent === null) {
    const managedRules = [...desiredRules];
    const blockLines = [
      MANAGED_BLOCK_START,
      MANAGED_BLOCK_NOTICE,
      ...managedRules,
      MANAGED_BLOCK_END,
    ];
    const nextContent = `${blockLines.join(eol)}${eol}`;
    return {
      hasManagedBlock: false,
      managedRules,
      rulesToAdd: managedRules,
      changed: true,
      nextContent,
    };
  }

  const rawLines = existingContent.split(/\r?\n/);
  // Remove a single trailing empty element caused by final newline so round-tripping stays exact.
  const hadTrailingNewline = existingContent.endsWith('\n');
  const lines = hadTrailingNewline && rawLines[rawLines.length - 1] === ''
    ? rawLines.slice(0, -1)
    : rawLines;

  const startIdx = lines.findIndex((line) => line.trim() === MANAGED_BLOCK_START);
  const endIdx =
    startIdx >= 0
      ? lines.findIndex((line, i) => i > startIdx && line.trim() === MANAGED_BLOCK_END)
      : -1;

  if (startIdx >= 0 && endIdx > startIdx) {
    const beforeLines = lines.slice(0, startIdx);
    const existingManagedLines = lines.slice(startIdx + 1, endIdx);
    const afterLines = lines.slice(endIdx + 1);

    const userRules = extractRuleSet([...beforeLines, ...afterLines]);
    const existingManagedRulesOrdered = existingManagedLines
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#') && !userRules.has(line));
    const existingManagedRuleSet = new Set(existingManagedRulesOrdered);

    const rulesToAdd = desiredRules.filter(
      (rule) => !userRules.has(rule) && !existingManagedRuleSet.has(rule),
    );
    // Preserve previously managed dynamic rules (e.g., repo-specific dumps/large files that
    // become ignored after the first fix) so re-running `ctxshield fix --write` is strictly idempotent.
    const managedRules = [...existingManagedRulesOrdered, ...rulesToAdd];

    const blockLines = [
      MANAGED_BLOCK_START,
      MANAGED_BLOCK_NOTICE,
      ...managedRules,
      MANAGED_BLOCK_END,
    ];

    const mergedLines = [...beforeLines, ...blockLines, ...afterLines];
    const nextContent = `${mergedLines.join(eol)}${eol}`;
    const changed = nextContent !== existingContent;

    return {
      hasManagedBlock: true,
      managedRules,
      rulesToAdd,
      changed,
      nextContent,
    };
  }

  // Existing file without managed block: preserve every existing line verbatim and append block.
  const userRules = extractRuleSet(lines);
  const managedRules = desiredRules.filter((rule) => !userRules.has(rule));

  const blockLines = [
    MANAGED_BLOCK_START,
    MANAGED_BLOCK_NOTICE,
    ...managedRules,
    MANAGED_BLOCK_END,
  ];

  const trimmedTailLines = [...lines];
  while (trimmedTailLines.length > 0 && trimmedTailLines[trimmedTailLines.length - 1]?.trim() === '') {
    trimmedTailLines.pop();
  }

  const mergedLines =
    trimmedTailLines.length > 0
      ? [...trimmedTailLines, '', ...blockLines]
      : [...blockLines];

  const nextContent = `${mergedLines.join(eol)}${eol}`;
  const changed = nextContent !== existingContent;

  return {
    hasManagedBlock: false,
    managedRules,
    rulesToAdd: managedRules,
    changed,
    nextContent,
  };
}

export interface PlanFixContext {
  detectedSensitiveFiles?: string[];
  detectedNoisePaths?: string[];
}

/**
 * Builds (and optionally writes when `options.write === true`) an idempotent AI ignore fix plan.
 * Defaults to dry-run (`write: false`).
 */
export function buildAndApplyFix(
  options: FixOptions,
  context: PlanFixContext = {},
): FixPlan {
  const rootDir = path.resolve(options.rootDir);
  const write = options.write === true;
  const rawTargets =
    options.targets && options.targets.length > 0 ? options.targets : DEFAULT_FIX_TARGETS;

  const targetFiles = [...new Set(rawTargets.map((t) => t.trim()).filter(Boolean))];
  const detectedStacks = detectTechStacks(rootDir);
  const detectedSensitiveFiles = context.detectedSensitiveFiles ?? [];
  const detectedNoisePaths = context.detectedNoisePaths ?? [];

  const desiredRules = buildDesiredRules(
    detectedStacks,
    detectedSensitiveFiles,
    detectedNoisePaths,
  );

  const targets: FixTargetPlan[] = [];

  for (const file of targetFiles) {
    // Prevent escaping outside rootDir via malformed target names.
    const filePath = path.resolve(rootDir, file);
    const rel = path.relative(rootDir, filePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid target ignore file outside repository root: ${file}`);
    }

    const exists = fs.existsSync(filePath);
    const existingContent = exists ? fs.readFileSync(filePath, 'utf8') : null;
    const merged = mergeManagedBlock(existingContent, desiredRules);

    if (write && merged.changed) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, merged.nextContent, 'utf8');
    }

    targets.push({
      file,
      filePath,
      exists,
      hasManagedBlock: merged.hasManagedBlock,
      rulesToAdd: merged.rulesToAdd,
      managedRules: merged.managedRules,
      changed: merged.changed,
      nextContent: merged.nextContent,
    });
  }

  return {
    rootDir,
    detectedStacks,
    detectedSensitiveFiles,
    detectedNoisePaths,
    targets,
    written: write,
  };
}
