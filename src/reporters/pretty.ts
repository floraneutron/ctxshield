import type { Finding, Grade, ScanReport } from '../types.js';

export interface PrettyOptions {
  color?: boolean;
}

interface Palette {
  reset: string;
  bold: string;
  dim: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  cyan: string;
  magenta: string;
  gray: string;
}

function shouldUseColor(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') {
    return explicit;
  }
  if (process.env['NO_COLOR'] !== undefined) {
    return false;
  }
  if (process.env['FORCE_COLOR'] !== undefined && process.env['FORCE_COLOR'] !== '0') {
    return true;
  }
  return Boolean(process.stdout.isTTY);
}

function createPalette(useColor: boolean): Palette {
  if (!useColor) {
    return {
      reset: '',
      bold: '',
      dim: '',
      red: '',
      green: '',
      yellow: '',
      blue: '',
      cyan: '',
      magenta: '',
      gray: '',
    };
  }
  return {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    cyan: '\x1b[36m',
    magenta: '\x1b[35m',
    gray: '\x1b[90m',
  };
}

function gradeColor(grade: Grade, p: Palette): string {
  switch (grade) {
    case 'A':
      return p.green;
    case 'B':
      return p.cyan;
    case 'C':
      return p.yellow;
    case 'D':
    case 'F':
      return p.red;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

function padRight(str: string, width: number): string {
  if (str.length >= width) {
    return str;
  }
  return `${str}${' '.repeat(width - str.length)}`;
}

function padLeft(str: string, width: number): string {
  if (str.length >= width) {
    return str;
  }
  return `${' '.repeat(width - str.length)}${str}`;
}

function truncateMiddle(str: string, maxLen: number): string {
  if (str.length <= maxLen) {
    return str;
  }
  const keep = Math.max(4, Math.floor((maxLen - 3) / 2));
  return `${str.slice(0, keep)}...${str.slice(-(maxLen - 3 - keep))}`;
}

function renderScoreBar(score: number, p: Palette, grade: Grade): string {
  const width = 20;
  const filled = Math.round((score / 100) * width);
  const bar = `${'#'.repeat(filled)}${'-'.repeat(Math.max(0, width - filled))}`;
  return `${gradeColor(grade, p)}[${bar}]${p.reset}`;
}

function formatFindingLine(finding: Finding, p: Palette): string[] {
  const sevBadge =
    finding.severity === 'error'
      ? `${p.red}${p.bold}ERROR${p.reset}`
      : finding.severity === 'warn'
        ? `${p.yellow}${p.bold}WARN ${p.reset}`
        : `${p.blue}INFO ${p.reset}`;

  const location = finding.line ? `${finding.file}:${finding.line}` : finding.file;
  const out: string[] = [];
  out.push(
    `  ${sevBadge} ${p.dim}[${finding.ruleId}]${p.reset} ${p.cyan}${location}${p.reset}`,
  );
  out.push(`        ${finding.message}`);
  if (finding.snippet) {
    out.push(`        ${p.gray}> ${finding.snippet}${p.reset}`);
  }
  if (finding.suggestion) {
    out.push(`        ${p.dim}Fix: ${finding.suggestion}${p.reset}`);
  }
  return out;
}

export function formatPretty(report: ScanReport, options: PrettyOptions = {}): string {
  const p = createPalette(shouldUseColor(options.color));
  const { summary, ignoreCoverage } = report;
  const lines: string[] = [];

  const divider = `${p.gray}${'─'.repeat(72)}${p.reset}`;
  const gColor = gradeColor(summary.grade, p);

  lines.push('');
  lines.push(
    `${p.bold}${p.cyan}ctxshield${p.reset} ${p.dim}v${report.tool.version}${p.reset}  ${p.gray}AI Repository Context Health & Secret Guard${p.reset}`,
  );
  lines.push(divider);

  // Score Card
  lines.push(
    `  Health Score : ${gColor}${p.bold}${summary.score} / 100${p.reset}  Grade ${gColor}${p.bold}[ ${summary.grade} ]${p.reset}  ${renderScoreBar(summary.score, p, summary.grade)}`,
  );
  lines.push(
    `  Findings     : ${summary.errorCount > 0 ? p.red : p.green}${summary.errorCount} error(s)${p.reset}, ${summary.warnCount > 0 ? p.yellow : p.green}${summary.warnCount} warning(s)${p.reset}, ${p.dim}${summary.infoCount} info${p.reset}`,
  );
  lines.push(
    `  Target View  : ${p.bold}${report.target}${p.reset}  ${p.dim}(active ignore: ${ignoreCoverage.activeIgnoreFiles.length > 0 ? ignoreCoverage.activeIgnoreFiles.join(', ') : 'none'})${p.reset}`,
  );

  // Context Footprint
  const budgetSuffix =
    typeof summary.maxTokens === 'number'
      ? summary.budgetExceeded
        ? ` ${p.red}(EXCEEDS budget ${formatNumber(summary.maxTokens)})${p.reset}`
        : ` ${p.green}(within budget ${formatNumber(summary.maxTokens)})${p.reset}`
      : '';

  lines.push(
    `  AI Context   : ${p.bold}~${formatNumber(summary.estimatedTokens)} tokens${p.reset}${budgetSuffix}  ${p.dim}(${formatNumber(summary.aiVisibleFiles)} visible files, ${formatBytes(summary.aiVisibleBytes)}, ${formatNumber(summary.ignoredFiles)} ignored)${p.reset}`,
  );
  lines.push(`  Estimator    : ${p.dim}${summary.tokenEstimationMethod}${p.reset}`);
  lines.push(divider);

  // Findings Section
  if (report.findings.length === 0) {
    lines.push(`  ${p.green}${p.bold}All checks passed!${p.reset} No exposed secrets, noisy bloat, or context rot detected.`);
  } else {
    const categories: Array<{ key: Finding['category']; title: string }> = [
      { key: 'secrets', title: 'Secrets & Sensitive Files' },
      { key: 'bloat', title: 'Context Bloat & Token Budget' },
      { key: 'context-rot', title: 'Agent Context Rot' },
    ];

    for (const cat of categories) {
      const group = report.findings.filter((f) => f.category === cat.key);
      if (group.length === 0) {
        continue;
      }
      lines.push('');
      lines.push(`${p.bold}${cat.title}${p.reset} ${p.dim}(${group.length})${p.reset}`);
      for (const finding of group) {
        lines.push(...formatFindingLine(finding, p));
      }
    }
  }

  // Top Token Consumers
  if (report.topFiles.length > 0) {
    lines.push('');
    lines.push(`${p.bold}Top ${report.topFiles.length} AI-Visible Token Consumers${p.reset}`);
    lines.push(
      `  ${p.dim}${padRight('#', 3)} ${padRight('File', 42)} ${padLeft('Size', 9)} ${padLeft('Tokens', 10)} ${padLeft('Share', 7)}${p.reset}`,
    );

    for (let i = 0; i < report.topFiles.length; i += 1) {
      const item = report.topFiles[i];
      if (!item) continue;
      const share =
        summary.estimatedTokens > 0
          ? `${((item.tokens / summary.estimatedTokens) * 100).toFixed(1)}%`
          : '0.0%';
      const noiseTag = item.isNoise ? ` ${p.yellow}[noise]${p.reset}` : '';
      lines.push(
        `  ${padRight(String(i + 1), 3)} ${padRight(truncateMiddle(item.path, 42), 42)} ${padLeft(formatBytes(item.bytes), 9)} ${padLeft(formatNumber(item.tokens), 10)} ${padLeft(share, 7)}${noiseTag}`,
      );
    }
  }

  // Agent Instruction Files Summary
  if (report.contextFiles.length > 0) {
    lines.push('');
    lines.push(`${p.bold}Agent Instruction Files${p.reset}`);
    for (const cf of report.contextFiles) {
      const issues: string[] = [];
      if (cf.brokenPaths > 0) issues.push(`${cf.brokenPaths} broken path(s)`);
      if (cf.brokenScripts > 0) issues.push(`${cf.brokenScripts} broken script(s)`);
      if (cf.bloated) issues.push('oversized');
      const status =
        issues.length === 0
          ? `${p.green}healthy${p.reset}`
          : `${p.yellow}${issues.join(', ')}${p.reset}`;
      lines.push(
        `  - ${p.cyan}${cf.path}${p.reset} ${p.dim}(${formatBytes(cf.bytes)}, ~${formatNumber(cf.tokens)} tokens)${p.reset} — ${status}`,
      );
    }
  }

  // Action Hint
  if (
    report.findings.some((f) => f.ruleId === 'CS001' || f.ruleId === 'CS002' || f.ruleId === 'CS102')
  ) {
    lines.push('');
    lines.push(
      `${p.dim}Tip: Run ${p.reset}${p.bold}ctxshield fix${p.reset}${p.dim} to preview safe AI ignore rules, or ${p.reset}${p.bold}ctxshield fix --write${p.reset}${p.dim} to apply them.${p.reset}`,
    );
  }

  lines.push('');
  return lines.join('\n');
}
