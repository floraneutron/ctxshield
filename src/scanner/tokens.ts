import path from 'node:path';
import type { FileTokenStat, Finding, WalkedFile } from '../types.js';

export const TOKEN_ESTIMATION_METHOD =
  'heuristic (ASCII/code ~4 chars/token, CJK ~1.5 chars/token)';

const CJK_CHAR_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/g;

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
]);

const NOISE_DIRECTORY_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'storybook-static',
  '__pycache__',
  'target',
  '.gradle',
  '.dart_tool',
  '.venv',
  'venv',
]);

const LARGE_DATA_EXTENSIONS = new Set([
  '.json',
  '.csv',
  '.tsv',
  '.xml',
  '.svg',
  '.log',
  '.ndjson',
  '.jsonl',
  '.txt',
]);

const DEFAULT_LARGE_CONTEXT_WARN_TOKENS = 200_000;
const LARGE_DATA_THRESHOLD_BYTES = 50 * 1024;
const SINGLE_HUGE_FILE_BYTES = 250 * 1024;
const SINGLE_NOISE_WARN_TOKENS = 5_000;
const SINGLE_NOISE_WARN_BYTES = 20 * 1024;

/**
 * Estimates LLM tokens from text using a transparent mixed ASCII/CJK heuristic.
 */
export function estimateTokensFromText(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const cjkMatches = text.match(CJK_CHAR_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = text.length - cjkCount;
  return Math.max(1, Math.ceil(nonCjkCount / 4 + cjkCount / 1.5));
}

/**
 * Estimates tokens for a walked file, extrapolating smoothly if content was sampled.
 */
export function estimateFileTokens(file: WalkedFile): number {
  if (file.isBinary || file.bytes === 0) {
    return 0;
  }
  if (!file.text || file.text.length === 0) {
    return Math.max(1, Math.ceil(file.bytes / 4));
  }

  const sampleTokens = estimateTokensFromText(file.text);
  if (!file.truncated) {
    return sampleTokens;
  }

  const sampleBytes = Buffer.byteLength(file.text, 'utf8');
  if (sampleBytes <= 0) {
    return Math.max(1, Math.ceil(file.bytes / 4));
  }
  return Math.max(sampleTokens, Math.ceil((sampleTokens / sampleBytes) * file.bytes));
}

export interface NoiseClassification {
  isNoise: boolean;
  reason?: string;
  noiseDir?: string;
}

export function classifyNoiseFile(relPath: string, bytes: number): NoiseClassification {
  const segments = relPath.split('/');
  const baseName = segments[segments.length - 1] ?? relPath;
  const lowerBase = baseName.toLowerCase();

  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i] ?? '';
    if (NOISE_DIRECTORY_NAMES.has(segment.toLowerCase())) {
      const dirPath = `${segments.slice(0, i + 1).join('/')}/`;
      return {
        isNoise: true,
        reason: `Unignored build/cache directory (${dirPath})`,
        noiseDir: dirPath,
      };
    }
  }

  if (LOCKFILE_NAMES.has(lowerBase)) {
    return {
      isNoise: true,
      reason: 'Lockfile (high token churn, low semantic signal for LLMs)',
    };
  }

  if (
    lowerBase.endsWith('.min.js') ||
    lowerBase.endsWith('.min.css') ||
    lowerBase.endsWith('.bundle.js') ||
    lowerBase.endsWith('.chunk.js') ||
    lowerBase.endsWith('.js.map') ||
    lowerBase.endsWith('.css.map') ||
    lowerBase.endsWith('.map')
  ) {
    return {
      isNoise: true,
      reason: 'Minified bundle or source map',
    };
  }

  const ext = path.posix.extname(lowerBase);
  if (LARGE_DATA_EXTENSIONS.has(ext) && bytes >= LARGE_DATA_THRESHOLD_BYTES) {
    return {
      isNoise: true,
      reason: `Large ${ext} data/asset file (${formatKilobytes(bytes)})`,
    };
  }

  if (bytes >= SINGLE_HUGE_FILE_BYTES) {
    return {
      isNoise: true,
      reason: `Very large text file (${formatKilobytes(bytes)})`,
    };
  }

  return { isNoise: false };
}

function formatKilobytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

export interface TokenAnalysisResult {
  aiVisibleFiles: number;
  binaryFiles: number;
  aiVisibleBytes: number;
  estimatedTokens: number;
  budgetExceeded: boolean;
  topFiles: FileTokenStat[];
  detectedNoisePaths: string[];
  findings: Finding[];
}

export function analyzeTokensAndBloat(
  files: readonly WalkedFile[],
  options: { maxTokens?: number; topN?: number } = {},
): TokenAnalysisResult {
  const topN = options.topN ?? 10;
  const stats: FileTokenStat[] = [];
  const findings: Finding[] = [];
  const noiseDirBuckets = new Map<string, { files: number; bytes: number; tokens: number }>();
  const standaloneNoiseFiles: FileTokenStat[] = [];
  const detectedNoisePaths = new Set<string>();

  let aiVisibleFiles = 0;
  let binaryFiles = 0;
  let aiVisibleBytes = 0;
  let estimatedTokens = 0;

  for (const file of files) {
    if (file.ignoredByAi || file.ignoredByGit) {
      continue;
    }

    aiVisibleFiles += 1;
    aiVisibleBytes += file.bytes;

    if (file.isBinary) {
      binaryFiles += 1;
      continue;
    }

    const tokens = estimateFileTokens(file);
    estimatedTokens += tokens;

    const noise = classifyNoiseFile(file.relPath, file.bytes);
    const stat: FileTokenStat = {
      path: file.relPath,
      bytes: file.bytes,
      tokens,
      isNoise: noise.isNoise,
      ...(noise.reason ? { noiseReason: noise.reason } : {}),
    };
    stats.push(stat);

    if (noise.isNoise) {
      if (noise.noiseDir) {
        detectedNoisePaths.add(noise.noiseDir);
        const bucket = noiseDirBuckets.get(noise.noiseDir) ?? { files: 0, bytes: 0, tokens: 0 };
        bucket.files += 1;
        bucket.bytes += file.bytes;
        bucket.tokens += tokens;
        noiseDirBuckets.set(noise.noiseDir, bucket);
      } else {
        if (tokens >= SINGLE_NOISE_WARN_TOKENS || file.bytes >= SINGLE_NOISE_WARN_BYTES) {
          detectedNoisePaths.add(file.relPath);
          standaloneNoiseFiles.push(stat);
        }
      }
    }
  }

  stats.sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes || a.path.localeCompare(b.path));
  const topFiles = stats.slice(0, topN);

  // Aggregated warnings per noisy build/cache directory (prevents noisy finding spam).
  const sortedNoiseDirs = [...noiseDirBuckets.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
  for (const [dirPath, bucket] of sortedNoiseDirs) {
    findings.push({
      ruleId: 'CS102',
      category: 'bloat',
      severity: 'warn',
      file: dirPath,
      message: `Unignored build/cache directory "${dirPath}" exposes ${bucket.files} file(s) (~${bucket.tokens.toLocaleString('en-US')} tokens, ${formatKilobytes(bucket.bytes)}).`,
      suggestion: `Add "${dirPath}" to your AI ignore files (for example via \`ctxshield fix --write\`).`,
    });
  }

  // Top standalone noise files (lockfiles, minified bundles, large JSON/CSV/SVG).
  standaloneNoiseFiles.sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes);
  for (const stat of standaloneNoiseFiles.slice(0, 5)) {
    findings.push({
      ruleId: 'CS102',
      category: 'bloat',
      severity: 'warn',
      file: stat.path,
      message: `${stat.noiseReason ?? 'Noisy file'} consumes ~${stat.tokens.toLocaleString('en-US')} tokens (${formatKilobytes(stat.bytes)}).`,
      suggestion: `Exclude "${stat.path}" in your AI ignore files if agents do not need to read it.`,
    });
  }

  const budgetExceeded =
    typeof options.maxTokens === 'number' && estimatedTokens > options.maxTokens;

  if (budgetExceeded && typeof options.maxTokens === 'number') {
    findings.push({
      ruleId: 'CS101',
      category: 'bloat',
      severity: 'error',
      file: '.',
      message: `Estimated AI-visible context (~${estimatedTokens.toLocaleString('en-US')} tokens) exceeds --max-tokens budget (${options.maxTokens.toLocaleString('en-US')}).`,
      suggestion:
        'Review the top token consumers and run `ctxshield fix --write` to exclude noisy files from AI context.',
    });
  } else if (
    typeof options.maxTokens !== 'number' &&
    estimatedTokens > DEFAULT_LARGE_CONTEXT_WARN_TOKENS
  ) {
    findings.push({
      ruleId: 'CS103',
      category: 'bloat',
      severity: 'warn',
      file: '.',
      message: `Total AI-visible context is very large (~${estimatedTokens.toLocaleString('en-US')} tokens across ${aiVisibleFiles} files).`,
      suggestion:
        'Consider excluding large fixtures, generated files, or lockfiles via AI ignore files to reduce token waste.',
    });
  }

  return {
    aiVisibleFiles,
    binaryFiles,
    aiVisibleBytes,
    estimatedTokens,
    budgetExceeded,
    topFiles,
    detectedNoisePaths: [...detectedNoisePaths].sort(),
    findings,
  };
}
