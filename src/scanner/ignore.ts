import fs from 'node:fs';
import path from 'node:path';
import ignoreLib from 'ignore';
import type { IgnoreCoverage, TargetTool } from '../types.js';

type IgnoreMatcher = {
  add(patterns: string | readonly string[]): unknown;
  ignores(pathname: string): boolean;
};

// Handle CJS/ESM interop cleanly across NodeNext, Vitest, and bundled output.
function createIgnoreMatcher(): IgnoreMatcher {
  const fn = (
    typeof ignoreLib === 'function'
      ? ignoreLib
      : (ignoreLib as unknown as { default: () => IgnoreMatcher }).default
  ) as () => IgnoreMatcher;
  return fn();
}

export const ALL_AI_IGNORE_FILES = [
  '.claudeignore',
  '.cursorignore',
  '.codexignore',
  '.antigravityignore',
  '.aiignore',
] as const;

export function getTargetIgnoreFiles(target: TargetTool): readonly string[] {
  switch (target) {
    case 'claude':
      return ['.claudeignore', '.aiignore'];
    case 'cursor':
      return ['.cursorignore', '.aiignore'];
    case 'codex':
      return ['.codexignore', '.aiignore'];
    case 'antigravity':
      return ['.antigravityignore', '.aiignore'];
    case 'all':
      return ALL_AI_IGNORE_FILES;
  }
}

function normalizePosixPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function testMatcher(matcher: IgnoreMatcher, relPath: string, isDir: boolean): boolean {
  const clean = normalizePosixPath(relPath).replace(/\/+$/, '');
  if (!clean || clean === '.' || clean === '..') {
    return false;
  }
  if (isDir) {
    return matcher.ignores(`${clean}/`) || matcher.ignores(clean);
  }
  return matcher.ignores(clean);
}

interface ScopedGitMatcher {
  /** Empty string for repository root, otherwise POSIX directory path without trailing slash. */
  baseDir: string;
  matcher: IgnoreMatcher;
}

export interface IgnoreContext {
  readonly coverage: IgnoreCoverage;
  readonly hasActiveAiIgnore: boolean;
  registerNestedGitignore(dirRelPath: string, content: string): void;
  isIgnoredByGit(relPath: string, isDir?: boolean): boolean;
  isIgnoredByAi(relPath: string, isDir?: boolean): boolean;
}

/**
 * Loads `.gitignore` and AI-specific ignore files for the requested tool perspective.
 */
export function loadIgnoreContext(rootDir: string, target: TargetTool = 'all'): IgnoreContext {
  const resolvedRoot = path.resolve(rootDir);
  const gitMatchers: ScopedGitMatcher[] = [];

  const rootGitignorePath = path.join(resolvedRoot, '.gitignore');
  let gitignorePresent = false;
  if (fs.existsSync(rootGitignorePath)) {
    gitignorePresent = true;
    const content = fs.readFileSync(rootGitignorePath, 'utf8');
    const matcher = createIgnoreMatcher();
    matcher.add(content);
    gitMatchers.push({ baseDir: '', matcher });
  }

  const aiIgnoreFilesFound: string[] = [];
  for (const name of ALL_AI_IGNORE_FILES) {
    if (fs.existsSync(path.join(resolvedRoot, name))) {
      aiIgnoreFilesFound.push(name);
    }
  }

  const candidateAiFiles = getTargetIgnoreFiles(target);
  const activeAiFiles: string[] = [];
  const aiMatcher = createIgnoreMatcher();

  for (const name of candidateAiFiles) {
    const fullPath = path.join(resolvedRoot, name);
    if (fs.existsSync(fullPath)) {
      activeAiFiles.push(name);
      const content = fs.readFileSync(fullPath, 'utf8');
      aiMatcher.add(content);
    }
  }

  const activeIgnoreFiles: string[] = [];
  if (gitignorePresent) {
    activeIgnoreFiles.push('.gitignore');
  }
  activeIgnoreFiles.push(...activeAiFiles);

  const coverage: IgnoreCoverage = {
    gitignorePresent,
    aiIgnoreFilesFound,
    activeIgnoreFiles,
    target,
  };

  return {
    coverage,
    hasActiveAiIgnore: activeAiFiles.length > 0,
    registerNestedGitignore(dirRelPath: string, content: string): void {
      const baseDir = normalizePosixPath(dirRelPath).replace(/\/+$/, '');
      const matcher = createIgnoreMatcher();
      matcher.add(content);
      gitMatchers.push({ baseDir, matcher });
    },
    isIgnoredByGit(relPath: string, isDir = false): boolean {
      const clean = normalizePosixPath(relPath).replace(/\/+$/, '');
      if (!clean || clean === '.' || clean === '..') {
        return false;
      }
      for (const scoped of gitMatchers) {
        if (scoped.baseDir === '') {
          if (testMatcher(scoped.matcher, clean, isDir)) {
            return true;
          }
        } else if (clean.startsWith(`${scoped.baseDir}/`)) {
          const subPath = clean.slice(scoped.baseDir.length + 1);
          if (testMatcher(scoped.matcher, subPath, isDir)) {
            return true;
          }
        }
      }
      return false;
    },
    isIgnoredByAi(relPath: string, isDir = false): boolean {
      if (activeAiFiles.length === 0) {
        return false;
      }
      return testMatcher(aiMatcher, relPath, isDir);
    },
  };
}
