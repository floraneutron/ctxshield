import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calculateScore,
  classifySensitiveFile,
  estimateTokensFromText,
  maskSecret,
  scanRepository,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-scanner-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string | Buffer): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('classifySensitiveFile', () => {
  it('flags sensitive env, key, database, and credential files', () => {
    expect(classifySensitiveFile('.env').isSensitive).toBe(true);
    expect(classifySensitiveFile('.env.production').isSensitive).toBe(true);
    expect(classifySensitiveFile('certs/server.pem').isSensitive).toBe(true);
    expect(classifySensitiveFile('keys/id_rsa').isSensitive).toBe(true);
    expect(classifySensitiveFile('data/local.sqlite').isSensitive).toBe(true);
    expect(classifySensitiveFile('config/credentials.json').isSensitive).toBe(true);
    expect(classifySensitiveFile('dumps/prod-backup.sql').isSensitive).toBe(true);
  });

  it('does not flag safe templates, public keys, or schema migrations', () => {
    expect(classifySensitiveFile('.env.example').isSensitive).toBe(false);
    expect(classifySensitiveFile('.env.sample').isSensitive).toBe(false);
    expect(classifySensitiveFile('.env.template').isSensitive).toBe(false);
    expect(classifySensitiveFile('keys/id_rsa.pub').isSensitive).toBe(false);
    expect(classifySensitiveFile('migrations/001_init.sql').isSensitive).toBe(false);
    expect(classifySensitiveFile('db/schema.sql').isSensitive).toBe(false);
    expect(classifySensitiveFile('src/index.ts').isSensitive).toBe(false);
  });
});

describe('secret detection & mandatory masking', () => {
  it('detects exposed sensitive files across .gitignore and AI ignore layers', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, '.env', 'APP_MODE=local\n');
    writeRepoFile(repo, '.env.example', 'APP_MODE=example\n');
    writeRepoFile(repo, 'src/app.ts', 'export const ok = true;\n');

    // Case 1: unignored by both Git and AI -> CS001 error
    const exposedReport = scanRepository({ rootDir: repo });
    expect(exposedReport.findings.some((f) => f.ruleId === 'CS001' && f.file === '.env')).toBe(
      true,
    );
    expect(exposedReport.findings.some((f) => f.file === '.env.example')).toBe(false);
    expect(exposedReport.summary.errorCount).toBeGreaterThanOrEqual(1);
    expect(exposedReport.summary.score).toBeLessThanOrEqual(79);

    // Case 2: ignored by .gitignore only -> CS002 warn
    writeRepoFile(repo, '.gitignore', '.env\n');
    const gitOnlyReport = scanRepository({ rootDir: repo });
    expect(gitOnlyReport.findings.some((f) => f.ruleId === 'CS002' && f.file === '.env')).toBe(
      true,
    );
    expect(gitOnlyReport.findings.some((f) => f.ruleId === 'CS001')).toBe(false);

    // Case 3: ignored by AI ignore too -> clean
    writeRepoFile(repo, '.claudeignore', '.env\n');
    const shieldedReport = scanRepository({ rootDir: repo, target: 'claude' });
    expect(shieldedReport.findings.some((f) => f.file === '.env')).toBe(false);
    expect(shieldedReport.summary.grade).toBe('A');

    // Case 4: different tool perspective (--target cursor) still sees CS002
    const cursorReport = scanRepository({ rootDir: repo, target: 'cursor' });
    expect(cursorReport.findings.some((f) => f.ruleId === 'CS002' && f.file === '.env')).toBe(
      true,
    );
  });

  it('detects high-confidence secrets and never exposes plaintext in findings', () => {
    const repo = createTempRepo();

    // Construct synthetic high-entropy test tokens dynamically at runtime so repo never embeds literals.
    const fakeGithub = ['ghp', '_', 'K9mP2xL7qR4vT8wN1yB5cF0hJ3dG6sA9eZ2u'].join('');
    const fakeOpenAi = ['sk', '-proj-', 'A7bC9dE2fG4hI6jK8lM0nO2pQ4rS6tU8vW'].join('');
    const fakeAnthropic = ['sk', '-ant-api03-', 'Z9yX7wV5uT3sR1qP8oN6mL4kJ2iH0gF'].join('');
    const fakeAws = ['AKIA', 'M7N3P9Q2R5S8T4V6'].join('');
    const fakePrivateKey = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const fakeDbUrl = ['postgres://', 'prod_admin', ':', 'S3cur3P@ss99xK', '@db.prod.acme.internal:5432/app'].join('');

    writeRepoFile(
      repo,
      'src/config.ts',
      [
        `export const gh = "${fakeGithub}";`,
        `export const openai = "${fakeOpenAi}";`,
        `export const anthropic = "${fakeAnthropic}";`,
        `export const aws = "${fakeAws}";`,
        `export const key = "${fakePrivateKey}";`,
        `export const db = "${fakeDbUrl}";`,
      ].join('\n'),
    );

    const report = scanRepository({ rootDir: repo });
    const secretFindings = report.findings.filter((f) => f.ruleId === 'CS003');
    expect(secretFindings.length).toBe(6);

    const serialized = JSON.stringify(report);
    for (const secret of [fakeGithub, fakeOpenAi, fakeAnthropic, fakeAws, 'S3cur3P@ss99xK']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[REDACTED]');
    expect(serialized).toContain('***:***');
  });

  it('ignores obvious placeholder tokens and local development db URLs', () => {
    const repo = createTempRepo();
    const dummyRepeated = ['ghp', '_', 'x'.repeat(38)].join('');
    const dummyExample = ['sk', '-example_placeholder_token_1234567890'].join('');

    writeRepoFile(
      repo,
      'src/docs-sample.ts',
      [
        `const a = "${dummyRepeated}";`,
        `const b = "${dummyExample}";`,
        'const localDb = "postgres://postgres:postgres@localhost:5432/dev";',
        'const regexDoc = "/:_authToken=(?!\\$\\{)[A-Za-z0-9._~+/=-]{12,}/g";',
      ].join('\n'),
    );

    const report = scanRepository({ rootDir: repo });
    expect(report.findings.filter((f) => f.ruleId === 'CS003')).toHaveLength(0);
  });

  it('detects and masks real-looking npmrc auth tokens', () => {
    const repo = createTempRepo();
    const fakeNpmrcToken = ['a9b8c7d6', '-', 'e5f4', '-', '4c21', '-', '9b76', '-', '7f2e91c4d8ab'].join('');
    const fakeQuotedToken = ['f1e2d3c4', '-', 'b5a6', '-', '4d89', '-', '8c12', '-', '9a7b6c5d4e3f'].join('');
    writeRepoFile(
      repo,
      '.npmrc',
      [
        `//registry.npmjs.org/:_authToken=${fakeNpmrcToken}`,
        `_authToken="${fakeQuotedToken}"`,
      ].join('\n'),
    );

    const report = scanRepository({ rootDir: repo });
    const findings = report.findings.filter((f) => f.ruleId === 'CS003');
    expect(findings).toHaveLength(2);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(fakeNpmrcToken);
    expect(serialized).not.toContain(fakeQuotedToken);
  });

  it('masks short and long tokens safely', () => {
    expect(maskSecret('short')).toBe('****');
    const masked = maskSecret(['npm', '_', 'AbCdEf9876543210GhIjKlMnOpQrStUvWxYz'].join(''));
    expect(masked).toContain('...****...');
    expect(masked.length).toBeLessThan(25);
    const rawNpmrcMasked = maskSecret('a9b8c7d6-e5f4-4c21-9b76-7f2e91c4d8ab', 'npmrc');
    expect(rawNpmrcMasked.startsWith('a9b8c7...****...')).toBe(true);
    expect(rawNpmrcMasked).not.toContain('7f2e91c4');
  });
});

describe('token estimation, bloat detection & scoring', () => {
  it('estimates ASCII and CJK tokens sensibly', () => {
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText('const hello = "world";')).toBeGreaterThan(0);
    const cjkTokens = estimateTokensFromText('这是一段用于测试中文上下文估算的文本内容');
    expect(cjkTokens).toBeGreaterThan(10);
  });

  it('aggregates unignored build dirs, detects large JSON noise, and enforces --max-tokens', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'src/index.ts', 'export const version = 1;\n');
    writeRepoFile(repo, 'dist/a.js', 'console.log("a");\n'.repeat(300));
    writeRepoFile(repo, 'dist/b.js', 'console.log("b");\n'.repeat(300));
    writeRepoFile(repo, 'data/big.json', JSON.stringify({ rows: 'x'.repeat(60_000) }));
    // Binary file should not crash or inflate text tokens.
    writeRepoFile(repo, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

    const report = scanRepository({ rootDir: repo, maxTokens: 500 });
    expect(report.summary.budgetExceeded).toBe(true);
    expect(report.summary.binaryFiles).toBe(1);
    expect(report.findings.some((f) => f.ruleId === 'CS101' && f.severity === 'error')).toBe(true);

    const distWarnings = report.findings.filter((f) => f.ruleId === 'CS102' && f.file === 'dist/');
    expect(distWarnings).toHaveLength(1);
    expect(report.findings.some((f) => f.ruleId === 'CS102' && f.file === 'data/big.json')).toBe(
      true,
    );
    expect(report.topFiles[0]?.path).toBe('data/big.json');
    expect(report.topFiles[0]?.isNoise).toBe(true);
  });

  it('handles empty repositories cleanly with grade A', () => {
    const repo = createTempRepo();
    const report = scanRepository({ rootDir: repo });
    expect(report.summary.score).toBe(100);
    expect(report.summary.grade).toBe('A');
    expect(report.findings).toHaveLength(0);
  });

  it('caps grade at C whenever error findings exist', () => {
    const scored = calculateScore([
      {
        ruleId: 'CS101',
        category: 'bloat',
        severity: 'error',
        file: '.',
        message: 'Exceeded budget',
      },
    ]);
    expect(scored.score).toBeLessThanOrEqual(79);
    expect(scored.grade).toBe('C');
  });
});
