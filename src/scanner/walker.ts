import fs from 'node:fs';
import path from 'node:path';
import type { WalkedFile } from '../types.js';
import type { IgnoreContext } from './ignore.js';

export interface WalkOptions {
  rootDir: string;
  ignoreContext: IgnoreContext;
  /** Maximum bytes read fully into memory for text files (default: 1 MiB). */
  maxFileScanBytes?: number;
}

export interface WalkResult {
  files: WalkedFile[];
  totalFilesWalked: number;
  ignoredFiles: number;
}

const DEFAULT_MAX_FILE_SCAN_BYTES = 1024 * 1024; // 1 MiB
const LARGE_FILE_SAMPLE_BYTES = 64 * 1024; // 64 KiB sample for oversized text files
const BINARY_PROBE_BYTES = 8192;

/**
 * Heavy dependency/cache directories that are pruned immediately when ignored by .gitignore,
 * preventing unnecessary traversal of tens of thousands of vendor files.
 */
const HEAVY_IGNORED_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  '.vs',
  'vendor',
  '.cache',
  '.turbo',
  '.dart_tool',
  'obj',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.avif',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.wav',
  '.ogg',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.pyc',
  '.pyo',
  '.class',
  '.jar',
  '.war',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.db3',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.lockb',
]);

function hasNullByte(buffer: Buffer, length: number): boolean {
  const limit = Math.min(length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

function readTextOrBinary(
  absPath: string,
  bytes: number,
  maxFileScanBytes: number,
): { isBinary: boolean; text?: string; truncated?: boolean } {
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return { isBinary: true };
  }

  if (bytes === 0) {
    return { isBinary: false, text: '', truncated: false };
  }

  const readLen = bytes > maxFileScanBytes ? LARGE_FILE_SAMPLE_BYTES : bytes;
  const truncated = bytes > maxFileScanBytes;

  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, 'r');
    const buffer = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buffer, 0, readLen, 0);
    if (hasNullByte(buffer, bytesRead)) {
      return { isBinary: true };
    }
    return {
      isBinary: false,
      text: buffer.toString('utf8', 0, bytesRead),
      truncated,
    };
  } catch {
    return { isBinary: true };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Walks a repository safely (no symlink traversal, skips `.git`, prunes ignored heavy dirs).
 */
export function walkRepository(options: WalkOptions): WalkResult {
  const rootDir = path.resolve(options.rootDir);
  const maxFileScanBytes = options.maxFileScanBytes ?? DEFAULT_MAX_FILE_SCAN_BYTES;
  const { ignoreContext } = options;

  const files: WalkedFile[] = [];
  let totalFilesWalked = 0;
  let ignoredFiles = 0;

  function visitDir(absDir: string, relDir: string, parentIgnoredByGit: boolean): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    // Load nested .gitignore before inspecting sibling entries in this directory.
    if (relDir !== '') {
      const nestedGitignore = entries.find((e) => e.isFile() && e.name === '.gitignore');
      if (nestedGitignore) {
        try {
          const content = fs.readFileSync(path.join(absDir, '.gitignore'), 'utf8');
          ignoreContext.registerNestedGitignore(relDir, content);
        } catch {
          // Ignore unreadable nested .gitignore
        }
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      // Never traverse .git metadata or symbolic links (loop / root-escape protection).
      if (entry.name === '.git' || entry.isSymbolicLink()) {
        continue;
      }

      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        const dirIgnoredByAi = ignoreContext.isIgnoredByAi(relPath, true);
        if (dirIgnoredByAi) {
          continue;
        }

        const dirIgnoredByGit = parentIgnoredByGit || ignoreContext.isIgnoredByGit(relPath, true);
        if (dirIgnoredByGit && HEAVY_IGNORED_DIRS.has(entry.name.toLowerCase())) {
          continue;
        }

        visitDir(absPath, relPath, dirIgnoredByGit);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      let bytes = 0;
      try {
        bytes = fs.lstatSync(absPath).size;
      } catch {
        continue;
      }

      totalFilesWalked += 1;

      const ignoredByAi = ignoreContext.isIgnoredByAi(relPath, false);
      const ignoredByGit = parentIgnoredByGit || ignoreContext.isIgnoredByGit(relPath, false);

      if (ignoredByAi) {
        ignoredFiles += 1;
        files.push({
          relPath,
          absPath,
          bytes,
          ignoredByGit,
          ignoredByAi: true,
          isBinary: true,
        });
        continue;
      }

      if (ignoredByGit) {
        ignoredFiles += 1;
        files.push({
          relPath,
          absPath,
          bytes,
          ignoredByGit: true,
          ignoredByAi: false,
          isBinary: true,
        });
        continue;
      }

      const content = readTextOrBinary(absPath, bytes, maxFileScanBytes);
      files.push({
        relPath,
        absPath,
        bytes,
        ignoredByGit: false,
        ignoredByAi: false,
        isBinary: content.isBinary,
        ...(content.text !== undefined ? { text: content.text } : {}),
        ...(content.truncated !== undefined ? { truncated: content.truncated } : {}),
      });
    }
  }

  visitDir(rootDir, '', false);

  return {
    files,
    totalFilesWalked,
    ignoredFiles,
  };
}
