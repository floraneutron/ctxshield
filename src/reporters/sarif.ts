import crypto from 'node:crypto';
import { RULE_CATALOG, type Finding, type ScanReport, type Severity } from '../types.js';

type SarifLevel = 'error' | 'warning' | 'note';

function toSarifLevel(severity: Severity): SarifLevel {
  if (severity === 'error') return 'error';
  if (severity === 'warn') return 'warning';
  return 'note';
}

function normalizeArtifactUri(file: string): string {
  const posix = file.replace(/\\/g, '/').replace(/^\/+/, '');
  return posix.length > 0 ? posix : '.';
}

function buildFingerprint(finding: Finding): string {
  const input = `${finding.ruleId}|${finding.file}|${finding.line ?? 0}|${finding.message}`;
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 32);
}

/**
 * Renders a valid SARIF 2.1.0 document compatible with GitHub Code Scanning.
 */
export function formatSarif(report: ScanReport): string {
  const rules = Object.values(RULE_CATALOG).map((rule) => ({
    id: rule.id,
    name: rule.name,
    shortDescription: {
      text: rule.shortDescription,
    },
    help: {
      text: rule.help,
    },
    defaultConfiguration: {
      level: toSarifLevel(rule.defaultSeverity),
    },
    properties: {
      category: rule.category,
      tags: rule.tags,
    },
  }));

  const results = report.findings.map((finding) => {
    const region =
      typeof finding.line === 'number' && finding.line >= 1
        ? {
            startLine: finding.line,
            ...(typeof finding.column === 'number' && finding.column >= 1
              ? { startColumn: finding.column }
              : {}),
            ...(finding.snippet
              ? { snippet: { text: finding.snippet } }
              : {}),
          }
        : undefined;

    return {
      ruleId: finding.ruleId,
      level: toSarifLevel(finding.severity),
      message: {
        text: finding.suggestion
          ? `${finding.message} ${finding.suggestion}`
          : finding.message,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: normalizeArtifactUri(finding.file),
            },
            ...(region ? { region } : {}),
          },
        },
      ],
      partialFingerprints: {
        primaryLocationLineHash: buildFingerprint(finding),
      },
    };
  });

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: report.tool.name,
            version: report.tool.version,
            informationUri: 'https://github.com/yingkangning46-oss/ctxshield',
            rules,
          },
        },
        results,
        properties: {
          score: report.summary.score,
          grade: report.summary.grade,
          estimatedTokens: report.summary.estimatedTokens,
          target: report.target,
        },
      },
    ],
  };

  return `${JSON.stringify(sarif, null, 2)}\n`;
}
