export const VERSION = '0.1.1';

export type Severity = 'error' | 'warn' | 'info';

export type Category = 'secrets' | 'bloat' | 'context-rot';

export type TargetTool = 'all' | 'claude' | 'cursor' | 'codex' | 'antigravity';

export type OutputFormat = 'pretty' | 'json' | 'markdown' | 'sarif';

export type FailOnLevel = 'error' | 'warn' | 'none';

export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';

export type TechStack = 'node' | 'python' | 'rust' | 'go' | 'java' | 'dotnet' | 'generic';

export interface Finding {
  ruleId: string;
  category: Category;
  severity: Severity;
  message: string;
  file: string;
  line?: number;
  column?: number;
  /** Masked preview only — never raw secret plaintext. */
  snippet?: string;
  suggestion?: string;
}

export interface FileTokenStat {
  path: string;
  bytes: number;
  tokens: number;
  isNoise: boolean;
  noiseReason?: string;
}

export interface ContextFileSummary {
  path: string;
  bytes: number;
  tokens: number;
  brokenPaths: number;
  brokenScripts: number;
  bloated: boolean;
}

export interface IgnoreCoverage {
  gitignorePresent: boolean;
  aiIgnoreFilesFound: string[];
  activeIgnoreFiles: string[];
  target: TargetTool;
}

export interface ScanSummary {
  totalFilesWalked: number;
  aiVisibleFiles: number;
  ignoredFiles: number;
  binaryFiles: number;
  aiVisibleBytes: number;
  estimatedTokens: number;
  tokenEstimationMethod: string;
  errorCount: number;
  warnCount: number;
  infoCount: number;
  score: number;
  grade: Grade;
  maxTokens?: number;
  budgetExceeded: boolean;
}

export interface ScanReport {
  tool: {
    name: 'ctxshield';
    version: string;
  };
  rootDir: string;
  timestamp: string;
  target: TargetTool;
  ignoreCoverage: IgnoreCoverage;
  summary: ScanSummary;
  topFiles: FileTokenStat[];
  contextFiles: ContextFileSummary[];
  findings: Finding[];
}

export interface ScanOptions {
  rootDir: string;
  target?: TargetTool;
  maxTokens?: number;
  maxContextFileBytes?: number;
  maxContextFileTokens?: number;
  topN?: number;
  maxFileScanBytes?: number;
}

export interface WalkedFile {
  /** POSIX-style relative path from repository root (no leading slash). */
  relPath: string;
  absPath: string;
  bytes: number;
  ignoredByGit: boolean;
  ignoredByAi: boolean;
  isBinary: boolean;
  /** Text content (or prefix sample if file exceeds maxFileScanBytes). */
  text?: string;
  /** True when `text` is a prefix sample of a larger text file. */
  truncated?: boolean;
}

export interface FixTargetPlan {
  file: string;
  filePath: string;
  exists: boolean;
  hasManagedBlock: boolean;
  rulesToAdd: string[];
  managedRules: string[];
  changed: boolean;
  nextContent: string;
}

export interface FixPlan {
  rootDir: string;
  detectedStacks: TechStack[];
  detectedSensitiveFiles: string[];
  detectedNoisePaths: string[];
  targets: FixTargetPlan[];
  written: boolean;
}

export interface FixOptions {
  rootDir: string;
  targets?: string[];
  write?: boolean;
}

export interface RuleMetadata {
  id: string;
  name: string;
  category: Category;
  defaultSeverity: Severity;
  shortDescription: string;
  help: string;
  tags: string[];
}

export const RULE_CATALOG: Record<string, RuleMetadata> = {
  CS001: {
    id: 'CS001',
    name: 'ExposedSensitiveFile',
    category: 'secrets',
    defaultSeverity: 'error',
    shortDescription: 'Sensitive file is exposed to both Git and AI coding agents.',
    help: 'Add this file pattern to .gitignore and your AI ignore files (for example via `ctxshield fix --write`).',
    tags: ['security', 'secrets', 'ai-context'],
  },
  CS002: {
    id: 'CS002',
    name: 'AiVisibleGitignoredSensitiveFile',
    category: 'secrets',
    defaultSeverity: 'warn',
    shortDescription: 'Sensitive file is in .gitignore but not excluded by AI ignore files.',
    help: 'Many local AI coding agents can still read gitignored files in your workspace. Run `ctxshield fix --write` to shield them in AI ignore files.',
    tags: ['security', 'secrets', 'ai-context'],
  },
  CS003: {
    id: 'CS003',
    name: 'HighConfidenceSecret',
    category: 'secrets',
    defaultSeverity: 'error',
    shortDescription: 'High-confidence credential or private key detected in an AI-visible file.',
    help: 'Rotate the credential immediately, remove it from source files, load it from environment variables, and ignore local secret files.',
    tags: ['security', 'secrets', 'credentials'],
  },
  CS101: {
    id: 'CS101',
    name: 'TokenBudgetExceeded',
    category: 'bloat',
    defaultSeverity: 'error',
    shortDescription: 'Estimated AI-visible tokens exceed the configured --max-tokens budget.',
    help: 'Exclude build outputs, lockfiles, or large data assets from AI ignore files, or adjust --max-tokens to match your target budget.',
    tags: ['performance', 'tokens', 'context-budget'],
  },
  CS102: {
    id: 'CS102',
    name: 'ContextNoiseBloat',
    category: 'bloat',
    defaultSeverity: 'warn',
    shortDescription: 'Unignored build artifacts, lockfiles, or large generated assets bloat AI context.',
    help: 'Add noisy directories or generated assets to AI ignore files (`ctxshield fix --write`) to save tokens and improve retrieval quality.',
    tags: ['performance', 'tokens', 'context-bloat'],
  },
  CS103: {
    id: 'CS103',
    name: 'LargeRepositoryContext',
    category: 'bloat',
    defaultSeverity: 'warn',
    shortDescription: 'Total AI-visible context is very large and may overwhelm agent context windows.',
    help: 'Review the top token consumers and add non-essential fixtures, assets, or generated files to AI ignore files.',
    tags: ['performance', 'tokens', 'context-bloat'],
  },
  CS201: {
    id: 'CS201',
    name: 'BrokenContextPathReference',
    category: 'context-rot',
    defaultSeverity: 'warn',
    shortDescription: 'Relative path referenced in an AI instruction file does not exist.',
    help: 'Update or remove the stale file path so AI agents do not hallucinate or search for moved files.',
    tags: ['maintainability', 'documentation', 'context-rot'],
  },
  CS202: {
    id: 'CS202',
    name: 'BrokenPackageScriptReference',
    category: 'context-rot',
    defaultSeverity: 'warn',
    shortDescription: 'Package script referenced in an AI instruction file does not exist in package.json.',
    help: 'Update the command in your instruction file or add the missing script to package.json.',
    tags: ['maintainability', 'documentation', 'context-rot'],
  },
  CS203: {
    id: 'CS203',
    name: 'BloatedInstructionFile',
    category: 'context-rot',
    defaultSeverity: 'warn',
    shortDescription: 'Always-loaded AI instruction file exceeds recommended size or token threshold.',
    help: 'Keep root instruction files concise (<12 KB / ~3,000 tokens) and move detailed references into scoped docs or subdirectory instructions.',
    tags: ['maintainability', 'tokens', 'context-rot'],
  },
};
