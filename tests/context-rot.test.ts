import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanRepository } from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-rot-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('agent context rot linter', () => {
  it('detects broken relative paths and broken package scripts while avoiding false positives', () => {
    const repo = createTempRepo();

    writeRepoFile(
      repo,
      'package.json',
      JSON.stringify(
        {
          name: 'fixture-app',
          scripts: {
            build: 'tsc',
            test: 'vitest run',
          },
        },
        null,
        2,
      ),
    );
    writeRepoFile(repo, '.gitignore', 'dist/\n');
    writeRepoFile(repo, 'src/api/real.ts', 'export const ok = true;\n');
    writeRepoFile(repo, 'docs/guide.md', '# Guide\n');

    writeRepoFile(
      repo,
      'AGENTS.md',
      [
        '# Project Rules',
        '',
        'Valid references:',
        '- Source entry: `src/api/real.ts` and directory `src/api/`',
        '- Link: [Guide](docs/guide.md#intro)',
        '- Ignored build output before build: `dist/cli.js`',
        '- External URL: [Docs](https://example.com/docs/missing.md)',
        '- Placeholders: `<dir>/file.ts`, `src/*.ts`, `path/to/demo.ts`, `@types/node`, `application/json`, `acme/repo`',
        '',
        'Broken references:',
        '- Missing backtick path: `src/api/ghost.ts`',
        '- Missing markdown link: [Old Spec](docs/removed-spec.md)',
        '',
        'Scripts:',
        '- Run `npm run build`, `npm test`, `pnpm install`, `yarn add vitest`',
        '- Stale inline script: `npm run lint-all`',
        '',
        '```bash',
        'pnpm test',
        'pnpm deploy-prod',
        'yarn obsolete-check',
        '```',
        '',
        '```ts',
        '// Code blocks must not trigger path false positives:',
        'const fake = "src/not/real/in-code-block.ts";',
        '```',
      ].join('\n'),
    );

    const report = scanRepository({ rootDir: repo });
    const rotFindings = report.findings.filter((f) => f.category === 'context-rot');

    const brokenPaths = rotFindings.filter((f) => f.ruleId === 'CS201');
    expect(brokenPaths).toHaveLength(2);
    expect(brokenPaths.map((f) => f.message).join('\n')).toContain('src/api/ghost.ts');
    expect(brokenPaths.map((f) => f.message).join('\n')).toContain('docs/removed-spec.md');

    const brokenScripts = rotFindings.filter((f) => f.ruleId === 'CS202');
    expect(brokenScripts).toHaveLength(3);
    const scriptMessages = brokenScripts.map((f) => f.message).join('\n');
    expect(scriptMessages).toContain('lint-all');
    expect(scriptMessages).toContain('deploy-prod');
    expect(scriptMessages).toContain('obsolete-check');

    expect(report.contextFiles).toHaveLength(1);
    expect(report.contextFiles[0]).toMatchObject({
      path: 'AGENTS.md',
      brokenPaths: 2,
      brokenScripts: 3,
      bloated: false,
    });
  });

  it('discovers CLAUDE.md, GEMINI.md, .cursorrules, and .github/copilot-instructions.md and flags bloated files', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'src/main.ts', 'export {};\n');
    writeRepoFile(repo, 'CLAUDE.md', '# Claude\n\nSee `src/main.ts`.\n');
    writeRepoFile(repo, 'GEMINI.md', '# Gemini\n\n' + 'Rule detail line for agent instructions.\n'.repeat(400));
    writeRepoFile(repo, '.cursorrules', 'Always inspect `src/main.ts` before refactoring.\n');
    writeRepoFile(
      repo,
      '.github/copilot-instructions.md',
      'Refer to `src/main.ts` and never edit `src/missing-file.ts`.\n',
    );

    const report = scanRepository({ rootDir: repo });
    const discoveredPaths = report.contextFiles.map((c) => c.path).sort();
    expect(discoveredPaths).toEqual([
      '.cursorrules',
      '.github/copilot-instructions.md',
      'CLAUDE.md',
      'GEMINI.md',
    ]);

    expect(report.findings.some((f) => f.ruleId === 'CS203' && f.file === 'GEMINI.md')).toBe(true);
    expect(
      report.findings.some(
        (f) => f.ruleId === 'CS201' && f.file === '.github/copilot-instructions.md',
      ),
    ).toBe(true);
  });
});
