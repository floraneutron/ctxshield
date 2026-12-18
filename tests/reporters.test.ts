import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VERSION,
  formatJson,
  formatMarkdown,
  formatPretty,
  formatSarif,
  scanRepository,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-reporters-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('reporters (pretty, json, markdown, sarif)', () => {
  it('matches package.json version', () => {
    const pkgRaw = fs.readFileSync(path.resolve('package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('renders valid pretty, json, markdown, and SARIF 2.1.0 outputs with all secrets masked', () => {
    const repo = createTempRepo();
    const syntheticToken = ['ghp', '_', 'R4mT8vW2xY6zA1bC3dE5fG7hJ9kL0nP2qS4u'].join('');

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/leak.ts'), `export const tok = "${syntheticToken}";\n`);
    fs.writeFileSync(path.join(repo, '.env'), 'MODE=dev\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n\nSee `src/nope.ts`.\n');

    const report = scanRepository({ rootDir: repo });

    // Pretty (no-color)
    const pretty = formatPretty(report, { color: false });
    expect(pretty).not.toContain('\x1b[');
    expect(pretty).toContain('ctxshield');
    expect(pretty).toContain('Health Score');
    expect(pretty).toContain('CS003');
    expect(pretty).not.toContain(syntheticToken);

    // JSON
    const jsonText = formatJson(report);
    const parsedJson = JSON.parse(jsonText) as typeof report;
    expect(parsedJson.tool.name).toBe('ctxshield');
    expect(parsedJson.summary.errorCount).toBeGreaterThanOrEqual(2);
    expect(jsonText).not.toContain(syntheticToken);

    // Markdown
    const markdown = formatMarkdown(report);
    expect(markdown).toContain('## ctxshield Report');
    expect(markdown).toContain('| Severity | Rule | Location | Details |');
    expect(markdown).toContain('`CS003`');
    expect(markdown).not.toContain(syntheticToken);

    // SARIF 2.1.0
    const sarifText = formatSarif(report);
    expect(sarifText).not.toContain(syntheticToken);
    const sarif = JSON.parse(sarifText) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: { driver: { name: string; version: string; rules: Array<{ id: string }> } };
        results: Array<{
          ruleId: string;
          level: string;
          message: { text: string };
          locations: Array<{
            physicalLocation: {
              artifactLocation: { uri: string };
              region?: { startLine: number };
            };
          }>;
          partialFingerprints?: Record<string, string>;
        }>;
      }>;
    };

    expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    const run = sarif.runs[0];
    expect(run?.tool.driver.name).toBe('ctxshield');
    expect(run?.tool.driver.rules.length).toBeGreaterThanOrEqual(9);
    expect(run?.results.length).toBe(report.findings.length);

    const secretResult = run?.results.find((r) => r.ruleId === 'CS003');
    expect(secretResult?.level).toBe('error');
    expect(secretResult?.locations[0]?.physicalLocation.artifactLocation.uri).toBe('src/leak.ts');
    expect(secretResult?.locations[0]?.physicalLocation.region?.startLine).toBe(1);
    expect(secretResult?.partialFingerprints?.['primaryLocationLineHash']).toMatch(/^[a-f0-9]{32}$/);
  });
});
