import type { FailOnLevel, Finding, Grade, ScanReport } from './types.js';

export interface ScoreResult {
  score: number;
  grade: Grade;
  errorCount: number;
  warnCount: number;
  infoCount: number;
}

const RULE_PENALTIES: Record<string, { points: number; cap: number }> = {
  CS003: { points: 25, cap: 75 },
  CS001: { points: 20, cap: 60 },
  CS002: { points: 8, cap: 24 },
  CS101: { points: 20, cap: 20 },
  CS102: { points: 5, cap: 20 },
  CS103: { points: 10, cap: 10 },
  CS201: { points: 5, cap: 20 },
  CS202: { points: 5, cap: 20 },
  CS203: { points: 5, cap: 15 },
};

/**
 * Computes a deterministic 0-100 health score and A-F grade from scan findings.
 * Any error-level finding caps the grade at C (score <= 79) so repositories with
 * active secret leaks or exceeded budgets never receive A or B grades.
 */
export function calculateScore(findings: readonly Finding[]): ScoreResult {
  let errorCount = 0;
  let warnCount = 0;
  let infoCount = 0;

  const penaltyByRule = new Map<string, number>();

  for (const finding of findings) {
    if (finding.severity === 'error') {
      errorCount += 1;
    } else if (finding.severity === 'warn') {
      warnCount += 1;
    } else {
      infoCount += 1;
    }

    const config = RULE_PENALTIES[finding.ruleId] ?? {
      points: finding.severity === 'error' ? 15 : finding.severity === 'warn' ? 5 : 0,
      cap: 30,
    };

    const current = penaltyByRule.get(finding.ruleId) ?? 0;
    const next = Math.min(config.cap, current + config.points);
    penaltyByRule.set(finding.ruleId, next);
  }

  let totalPenalty = 0;
  for (const penalty of penaltyByRule.values()) {
    totalPenalty += penalty;
  }

  let score = Math.max(0, Math.min(100, 100 - totalPenalty));

  // Hard ceiling: active errors cannot receive A or B.
  if (errorCount > 0 && score > 79) {
    score = 79;
  }

  const grade = scoreToGrade(score, errorCount);

  return {
    score,
    grade,
    errorCount,
    warnCount,
    infoCount,
  };
}

export function scoreToGrade(score: number, errorCount = 0): Grade {
  if (errorCount === 0 && score >= 90) return 'A';
  if (errorCount === 0 && score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

export function shouldFail(report: Pick<ScanReport, 'summary'>, failOn: FailOnLevel): boolean {
  if (failOn === 'none') {
    return false;
  }
  if (failOn === 'warn') {
    return report.summary.errorCount > 0 || report.summary.warnCount > 0;
  }
  return report.summary.errorCount > 0;
}
