import type { ScanReport } from '../types.js';

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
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

function severityLabel(severity: string): string {
  if (severity === 'error') return 'ERROR';
  if (severity === 'warn') return 'WARN';
  return 'INFO';
}

export function formatMarkdown(report: ScanReport): string {
  const { summary, ignoreCoverage } = report;
  const lines: string[] = [];

  lines.push(`## ctxshield Report — Grade **${summary.grade}** (${summary.score}/100)`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| Health Score | **${summary.score} / 100** (Grade **${summary.grade}**) |`);
  lines.push(
    `| Findings | **${summary.errorCount}** error(s), **${summary.warnCount}** warning(s), ${summary.infoCount} info |`,
  );
  lines.push(
    `| AI-Visible Context | ~**${summary.estimatedTokens.toLocaleString('en-US')}** tokens (${summary.aiVisibleFiles.toLocaleString('en-US')} files, ${formatBytes(summary.aiVisibleBytes)}) |`,
  );
  lines.push(
    `| Target View | \`${report.target}\` (active ignore: ${ignoreCoverage.activeIgnoreFiles.length > 0 ? ignoreCoverage.activeIgnoreFiles.map((f) => `\`${f}\``).join(', ') : 'none'}) |`,
  );
  if (typeof summary.maxTokens === 'number') {
    lines.push(
      `| Token Budget | ${summary.maxTokens.toLocaleString('en-US')} (${summary.budgetExceeded ? '**EXCEEDED**' : 'within budget'}) |`,
    );
  }
  lines.push(`| Token Estimation | ${summary.tokenEstimationMethod} |`);
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('All checks passed with no exposed secrets, context bloat, or agent instruction rot.');
    lines.push('');
  } else {
    lines.push(`### Findings (${report.findings.length})`);
    lines.push('');
    lines.push('| Severity | Rule | Location | Details |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const f of report.findings) {
      const loc = f.line ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``;
      const detail = f.suggestion
        ? `${f.message} _(${f.suggestion})_`
        : f.message;
      lines.push(
        `| **${severityLabel(f.severity)}** | \`${f.ruleId}\` | ${escapeMdCell(loc)} | ${escapeMdCell(detail)} |`,
      );
    }
    lines.push('');
  }

  if (report.topFiles.length > 0) {
    lines.push(`### Top ${report.topFiles.length} Token Consumers`);
    lines.push('');
    lines.push('| # | File | Size | Est. Tokens | Share | Tag |');
    lines.push('| ---: | :--- | ---: | ---: | ---: | :--- |');
    report.topFiles.forEach((item, idx) => {
      const share =
        summary.estimatedTokens > 0
          ? `${((item.tokens / summary.estimatedTokens) * 100).toFixed(1)}%`
          : '0.0%';
      const tag = item.isNoise ? '`noise`' : '';
      lines.push(
        `| ${idx + 1} | \`${escapeMdCell(item.path)}\` | ${formatBytes(item.bytes)} | ${item.tokens.toLocaleString('en-US')} | ${share} | ${tag} |`,
      );
    });
    lines.push('');
  }

  if (report.contextFiles.length > 0) {
    lines.push('### Agent Instruction Files');
    lines.push('');
    lines.push('| File | Size | Est. Tokens | Broken Paths | Broken Scripts | Status |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | :--- |');
    for (const cf of report.contextFiles) {
      const status =
        cf.brokenPaths === 0 && cf.brokenScripts === 0 && !cf.bloated
          ? 'Healthy'
          : 'Needs attention';
      lines.push(
        `| \`${escapeMdCell(cf.path)}\` | ${formatBytes(cf.bytes)} | ${cf.tokens.toLocaleString('en-US')} | ${cf.brokenPaths} | ${cf.brokenScripts} | ${status} |`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
