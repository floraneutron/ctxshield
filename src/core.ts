import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION,
  type Finding,
  type FixOptions,
  type FixPlan,
  type ScanOptions,
  type ScanReport,
  type ScanSummary,
  type Severity,
  type TargetTool,
} from './types.js';
import { loadIgnoreContext } from './scanner/ignore.js';
import { walkRepository } from './scanner/walker.js';
import { scanSecrets } from './scanner/secrets.js';
import { TOKEN_ESTIMATION_METHOD, analyzeTokensAndBloat } from './scanner/tokens.js';
import { scanContextRot } from './scanner/context-rot.js';
import { calculateScore } from './scoring.js';
import { buildAndApplyFix } from './fixer/ignore-fixer.js';

export function assertDirectoryExists(rootDir: string): string {
  const resolved = path.resolve(rootDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target directory does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${resolved}`);
  }
  return resolved;
}

const SEVERITY_ORDER: Record<Severity, number> = {
  error: 0,
  warn: 1,
  info: 2,
};

/**
 * Runs a full repository health audit (secrets, token bloat, agent context rot).
 */
export function scanRepository(options: ScanOptions): ScanReport {
  const rootDir = assertDirectoryExists(options.rootDir);
  const target: TargetTool = options.target ?? 'all';
  const ignoreContext = loadIgnoreContext(rootDir, target);

  const walked = walkRepository({
    rootDir,
    ignoreContext,
    ...(options.maxFileScanBytes !== undefined
      ? { maxFileScanBytes: options.maxFileScanBytes }
      : {}),
  });

  const secretResult = scanSecrets(walked.files);
  const tokenResult = analyzeTokensAndBloat(walked.files, {
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.topN !== undefined ? { topN: options.topN } : {}),
  });
  const contextRotResult = scanContextRot(walked.files, {
    rootDir,
    ...(options.maxContextFileBytes !== undefined
      ? { maxContextFileBytes: options.maxContextFileBytes }
      : {}),
    ...(options.maxContextFileTokens !== undefined
      ? { maxContextFileTokens: options.maxContextFileTokens }
      : {}),
    isGitIgnored: (relPath) => ignoreContext.isIgnoredByGit(relPath, false),
  });

  const findings: Finding[] = [
    ...secretResult.findings,
    ...tokenResult.findings,
    ...contextRotResult.findings,
  ].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0),
  );

  const scored = calculateScore(findings);

  const summary: ScanSummary = {
    totalFilesWalked: walked.totalFilesWalked,
    aiVisibleFiles: tokenResult.aiVisibleFiles,
    ignoredFiles: walked.ignoredFiles,
    binaryFiles: tokenResult.binaryFiles,
    aiVisibleBytes: tokenResult.aiVisibleBytes,
    estimatedTokens: tokenResult.estimatedTokens,
    tokenEstimationMethod: TOKEN_ESTIMATION_METHOD,
    errorCount: scored.errorCount,
    warnCount: scored.warnCount,
    infoCount: scored.infoCount,
    score: scored.score,
    grade: scored.grade,
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    budgetExceeded: tokenResult.budgetExceeded,
  };

  return {
    tool: {
      name: 'ctxshield',
      version: VERSION,
    },
    rootDir,
    timestamp: new Date().toISOString(),
    target,
    ignoreCoverage: ignoreContext.coverage,
    summary,
    topFiles: tokenResult.topFiles,
    contextFiles: contextRotResult.contextFiles,
    findings,
  };
}

/**
 * Generates an AI ignore fix plan (dry-run by default; writes only when `write: true`).
 */
export function runFix(options: FixOptions): FixPlan {
  const rootDir = assertDirectoryExists(options.rootDir);
  const ignoreContext = loadIgnoreContext(rootDir, 'all');
  const walked = walkRepository({ rootDir, ignoreContext });
  const secretResult = scanSecrets(walked.files);
  const tokenResult = analyzeTokensAndBloat(walked.files);

  return buildAndApplyFix(
    {
      ...options,
      rootDir,
      write: options.write === true,
    },
    {
      detectedSensitiveFiles: secretResult.sensitiveFiles,
      detectedNoisePaths: tokenResult.detectedNoisePaths,
    },
  );
}

/**
 * Convenience alias for dry-run fix planning.
 */
export function planFix(options: Omit<FixOptions, 'write'>): FixPlan {
  return runFix({ ...options, write: false });
}
