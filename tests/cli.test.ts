import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { VERSION } from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-cli-'));
  tempDirs.push(dir);
  return dir;
}

function invokeCli(argv: string[]): { code: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const code = runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI end-to-end behavior', () => {
  it('supports --help, --version, and rejects invalid arguments with exit code 2', () => {
    const help = invokeCli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('ctxshield scan [dir]');
    expect(help.stdout).toContain('ctxshield mcp');

    const mcpHelp = invokeCli(['mcp', '--help']);
    expect(mcpHelp.code).toBe(0);
    expect(mcpHelp.stdout).toContain('ctxshield mcp');

    const mcpBadArg = invokeCli(['mcp', '--write']);
    expect(mcpBadArg.code).toBe(2);
    expect(mcpBadArg.stderr).toContain('Error:');

    const ver = invokeCli(['--version']);
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe(`ctxshield ${VERSION}`);

    const unknown = invokeCli(['nope']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('Unknown command');

    const badFormat = invokeCli(['scan', '.', '--format', 'xml']);
    expect(badFormat.code).toBe(2);
    expect(badFormat.stderr).toContain('Invalid --format');

    const badTokens = invokeCli(['scan', '.', '--max-tokens', '-5']);
    expect(badTokens.code).toBe(2);
    expect(badTokens.stderr).toContain('--max-tokens');

    const missingDir = invokeCli(['scan', path.join(os.tmpdir(), 'definitely-missing-ctxshield-dir')]);
    expect(missingDir.code).toBe(2);
    expect(missingDir.stderr).toContain('does not exist');
  });

  it('runs scan -> fix dry-run -> fix --write -> idempotent fix -> clean rescan workflow', () => {
    const repo = createTempRepo();
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'dirty-repo', scripts: { build: 'echo ok' } }),
    );
    fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const hello = "world";\n');
    fs.writeFileSync(path.join(repo, '.env'), 'LOCAL_KEY=demo\n');
    fs.writeFileSync(path.join(repo, 'dist/bundle.js'), 'console.log(1);\n'.repeat(200));
    fs.writeFileSync(
      path.join(repo, 'AGENTS.md'),
      '# Agents\n\nSee `src/does-not-exist.ts` and run `npm run missing-cmd`.\n',
    );

    // 1. Initial scan fails on CS001 error
    const firstScan = invokeCli(['scan', repo, '--format', 'json']);
    expect(firstScan.code).toBe(1);
    const parsed = JSON.parse(firstScan.stdout) as {
      summary: { errorCount: number; warnCount: number };
      findings: Array<{ ruleId: string }>;
    };
    expect(parsed.summary.errorCount).toBe(1);
    const ruleIds = new Set(parsed.findings.map((f) => f.ruleId));
    expect(ruleIds.has('CS001')).toBe(true);
    expect(ruleIds.has('CS102')).toBe(true);
    expect(ruleIds.has('CS201')).toBe(true);
    expect(ruleIds.has('CS202')).toBe(true);

    // --fail-on none returns exit code 0 even with errors
    const noFail = invokeCli(['scan', repo, '--fail-on', 'none', '--no-color']);
    expect(noFail.code).toBe(0);

    // --output writes valid SARIF to file
    const sarifOut = path.join(repo, 'reports', 'out.sarif');
    const sarifRun = invokeCli([
      'scan',
      repo,
      '--format',
      'sarif',
      '--output',
      sarifOut,
      '--fail-on',
      'none',
    ]);
    expect(sarifRun.code).toBe(0);
    expect(fs.existsSync(sarifOut)).toBe(true);
    const sarifObj = JSON.parse(fs.readFileSync(sarifOut, 'utf8')) as { version: string };
    expect(sarifObj.version).toBe('2.1.0');
    fs.rmSync(path.join(repo, 'reports'), { recursive: true, force: true });

    // 2. Fix dry-run does not modify disk
    const dryFix = invokeCli(['fix', repo, '--no-color']);
    expect(dryFix.code).toBe(0);
    expect(dryFix.stdout).toContain('DRY-RUN');
    expect(fs.existsSync(path.join(repo, '.claudeignore'))).toBe(false);

    // 3. Fix --write applies ignore files
    const applyFix = invokeCli(['fix', repo, '--write', '--no-color']);
    expect(applyFix.code).toBe(0);
    expect(applyFix.stdout).toContain('WRITTEN');
    expect(fs.existsSync(path.join(repo, '.claudeignore'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.cursorignore'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.antigravityignore'))).toBe(true);

    // 4. Second fix --write is idempotent
    const secondFix = invokeCli(['fix', repo, '--write', '--no-color']);
    expect(secondFix.code).toBe(0);
    expect(secondFix.stdout).toContain('already up to date');

    // 5. Rescan now has 0 errors (exit 0 under default --fail-on error), while --fail-on warn still flags AGENTS.md rot
    const rescanDefault = invokeCli(['scan', repo, '--format', 'json']);
    expect(rescanDefault.code).toBe(0);
    const rescanReport = JSON.parse(rescanDefault.stdout) as {
      summary: { errorCount: number; warnCount: number };
    };
    expect(rescanReport.summary.errorCount).toBe(0);
    expect(rescanReport.summary.warnCount).toBeGreaterThanOrEqual(2);

    const rescanStrict = invokeCli(['scan', repo, '--fail-on', 'warn', '--no-color']);
    expect(rescanStrict.code).toBe(1);
  });
});
