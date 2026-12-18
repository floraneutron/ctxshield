import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  detectTechStacks,
  mergeManagedBlock,
  planFix,
  runFix,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-fixer-'));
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

describe('tech stack detection & managed block fixer', () => {
  it('detects multiple tech stacks from repository marker files', () => {
    const repo = createTempRepo();
    fs.writeFileSync(path.join(repo, 'package.json'), '{}');
    fs.writeFileSync(path.join(repo, 'pyproject.toml'), '[project]\nname = "demo"\n');
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n');

    const stacks = detectTechStacks(repo);
    expect(stacks).toContain('node');
    expect(stacks).toContain('python');
    expect(stacks).toContain('rust');
  });

  it('defaults to dry-run without touching disk, then writes idempotently with --write', () => {
    const repo = createTempRepo();
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo"}');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');

    // Dry-run preview must not write anything
    const dryPlan = planFix({ rootDir: repo });
    expect(dryPlan.written).toBe(false);
    expect(dryPlan.targets.length).toBe(3);
    expect(dryPlan.targets.every((t) => t.changed)).toBe(true);
    expect(fs.existsSync(path.join(repo, '.claudeignore'))).toBe(false);

    // First write creates managed blocks
    const firstWrite = runFix({ rootDir: repo, write: true });
    expect(firstWrite.written).toBe(true);
    expect(firstWrite.targets.every((t) => t.changed)).toBe(true);

    const claudeContent = fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8');
    expect(claudeContent).toContain(MANAGED_BLOCK_START);
    expect(claudeContent).toContain(MANAGED_BLOCK_END);
    expect(claudeContent).toContain('.env');
    expect(claudeContent).toContain('node_modules/');

    // Second write must be 100% idempotent
    const secondWrite = runFix({ rootDir: repo, write: true });
    expect(secondWrite.targets.every((t) => !t.changed)).toBe(true);
    expect(secondWrite.targets.every((t) => t.rulesToAdd.length === 0)).toBe(true);
    expect(fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8')).toBe(claudeContent);
  });

  it('preserves user custom rules above and below managed block and deduplicates rules', () => {
    const repo = createTempRepo();
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo"}');

    const userInitial = [
      '# My custom header comment',
      'my-custom-folder/',
      '.env',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, '.claudeignore'), userInitial, 'utf8');

    const first = runFix({ rootDir: repo, targets: ['.claudeignore'], write: true });
    expect(first.targets[0]?.changed).toBe(true);

    const afterFirst = fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8');
    expect(afterFirst).toContain('# My custom header comment\nmy-custom-folder/\n.env\n');
    // `.env` was already authored by user outside managed block so it should not be duplicated inside managed block.
    const managedSegment = afterFirst.slice(
      afterFirst.indexOf(MANAGED_BLOCK_START),
      afterFirst.indexOf(MANAGED_BLOCK_END),
    );
    expect(managedSegment.split('\n').map((l) => l.trim())).not.toContain('.env');

    // Append another custom rule BELOW the managed block and re-run fix.
    const withTrailingUserRule = `${afterFirst}\n# Footer custom rule\nnotes/private.md\n`;
    fs.writeFileSync(path.join(repo, '.claudeignore'), withTrailingUserRule, 'utf8');

    const second = runFix({ rootDir: repo, targets: ['.claudeignore'], write: true });
    expect(second.targets[0]?.changed).toBe(false);
    const afterSecond = fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8');
    expect(afterSecond).toContain('# Footer custom rule\nnotes/private.md\n');
    expect(afterSecond).toContain('# My custom header comment');
  });

  it('preserves CRLF line endings when updating existing Windows files', () => {
    const existing = '# custom\r\nfoo/\r\n';
    const merged = mergeManagedBlock(existing, ['.env', 'dist/']);
    expect(merged.nextContent).toContain('\r\n');
    expect(merged.nextContent.startsWith('# custom\r\nfoo/\r\n\r\n# >>> ctxshield managed\r\n')).toBe(
      true,
    );
  });

  it('keeps dynamic noise rules idempotent across repeated write runs', () => {
    const repo = createTempRepo();
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo"}');
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'data', 'huge.json'), JSON.stringify({ rows: 'x'.repeat(60_000) }));

    const first = runFix({ rootDir: repo, targets: ['.claudeignore'], write: true });
    expect(first.targets[0]?.changed).toBe(true);
    const afterFirst = fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8');
    expect(afterFirst).toContain('data/huge.json');

    const second = runFix({ rootDir: repo, targets: ['.claudeignore'], write: true });
    expect(second.targets[0]?.changed).toBe(false);
    expect(fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8')).toBe(afterFirst);
  });

  it('rejects target ignore paths that escape repository root', () => {
    const repo = createTempRepo();
    expect(() =>
      runFix({ rootDir: repo, targets: ['../escape.ignore'], write: false }),
    ).toThrow(/outside repository root/i);
  });
});
