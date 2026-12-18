import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { build as tsupBuild } from 'tsup';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  JSON_RPC_ERROR_CODES,
  MCP_TOOLS,
  VERSION,
  createMcpRequestHandler,
  encodeMcpMessage,
  runFix,
  startMcpServer,
  type JsonRpcResponse,
  type McpCallToolResult,
} from '../src/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

const tempDirs: string[] = [];
let builtCliEntry = '';
let tempBuildDir: string | null = null;

function createTempRepo(prefix = 'ctxshield-mcp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string | Buffer): void {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function snapshotTree(root: string): string[] {
  const entries: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full, rel);
      } else {
        const stat = fs.statSync(full);
        entries.push(`F:${rel}:${stat.size}`);
      }
    }
  };
  walk(root, '');
  return entries.sort();
}

function latestMtimeMs(dir: string): number {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, latestMtimeMs(full));
    } else {
      latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  }
  return latest;
}

function parseContentLengthStream(raw: Buffer): { messages: unknown[]; trailing: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;

  while (offset < raw.length) {
    const headerEnd = raw.indexOf('\r\n\r\n', offset, 'latin1');
    if (headerEnd === -1) {
      break;
    }
    const header = raw.subarray(offset, headerEnd).toString('latin1');
    const match = /^Content-Length:\s*(\d+)$/im.exec(header.trim());
    if (!match || !match[1]) {
      throw new Error(`Invalid Content-Length header in stream: ${JSON.stringify(header)}`);
    }
    const len = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + len;
    if (bodyEnd > raw.length) {
      throw new Error(`Truncated Content-Length body: expected ${len} bytes`);
    }
    const body = raw.subarray(bodyStart, bodyEnd).toString('utf8');
    messages.push(JSON.parse(body));
    offset = bodyEnd;
  }

  return { messages, trailing: raw.subarray(offset) };
}

function formatContentLengthFrame(payload: unknown, extraHeaders = ''): Buffer {
  const body = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(body, 'utf8');
  return Buffer.from(`${extraHeaders}Content-Length: ${byteLength}\r\n\r\n${body}`, 'utf8');
}

function expectSuccess(resp: JsonRpcResponse | null): { id: unknown; result: unknown } {
  expect(resp).not.toBeNull();
  if (!resp || 'error' in resp) {
    throw new Error(`Expected JSON-RPC success response, got: ${JSON.stringify(resp)}`);
  }
  return { id: resp.id, result: resp.result };
}

function expectToolResult(resp: JsonRpcResponse | null): McpCallToolResult {
  const { result } = expectSuccess(resp);
  return result as McpCallToolResult;
}

beforeAll(async () => {
  const distCli = path.join(REPO_ROOT, 'dist', 'cli.js');
  const srcLatest = latestMtimeMs(path.join(REPO_ROOT, 'src'));

  if (fs.existsSync(distCli) && fs.statSync(distCli).mtimeMs >= srcLatest) {
    builtCliEntry = distCli;
    return;
  }

  tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxshield-mcp-cli-build-'));
  fs.writeFileSync(path.join(tempBuildDir, 'package.json'), '{"type":"module"}\n', 'utf8');
  await tsupBuild({
    entry: { cli: path.join(REPO_ROOT, 'src', 'cli.ts') },
    outDir: tempBuildDir,
    format: ['esm'],
    target: 'node20',
    platform: 'node',
    bundle: true,
    noExternal: ['ignore'],
    dts: false,
    sourcemap: false,
    splitting: false,
    clean: false,
    silent: true,
    config: false,
  });
  builtCliEntry = path.join(tempBuildDir, 'cli.js');
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  if (tempBuildDir) {
    fs.rmSync(tempBuildDir, { recursive: true, force: true });
    tempBuildDir = null;
  }
});

describe('MCP JSON-RPC 2.0 protocol & lifecycle', () => {
  it('handles initialize negotiation, notifications/initialized, ping, tools/list, resources/list, and prompts/list', async () => {
    const handler = createMcpRequestHandler();

    // 2025-03-26 negotiation
    const initLatest = expectSuccess(
      await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    );
    expect(initLatest.id).toBe(1);
    expect(initLatest.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'ctxshield', version: VERSION },
      capabilities: { tools: { listChanged: false } },
    });

    // 2024-11-05 backward compatibility
    const initOlder = expectSuccess(
      await handler({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      }),
    );
    expect((initOlder.result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05');

    // Unsupported/future version falls back to latest supported version
    const initFuture = expectSuccess(
      await handler({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { protocolVersion: '2099-01-01' },
      }),
    );
    expect((initFuture.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');

    // notifications/initialized must not produce a response
    const notifResp = await handler({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifResp).toBeNull();

    // ping
    const pingResp = expectSuccess(
      await handler({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' }),
    );
    expect(pingResp.id).toBe('ping-1');
    expect(pingResp.result).toEqual({});

    // tools/list
    const listResp = expectSuccess(
      await handler({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    );
    const { tools } = listResp.result as { tools: typeof MCP_TOOLS };
    expect(tools.map((t) => t.name)).toEqual([
      'scan_context',
      'check_context_rot',
      'plan_ignore_fix',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    // resources/list & prompts/list
    const resources = expectSuccess(
      await handler({ jsonrpc: '2.0', id: 5, method: 'resources/list' }),
    );
    expect(resources.result).toEqual({ resources: [] });

    const prompts = expectSuccess(
      await handler({ jsonrpc: '2.0', id: 6, method: 'prompts/list' }),
    );
    expect(prompts.result).toEqual({ prompts: [] });
  });

  it('returns proper JSON-RPC errors for unknown methods and invalid requests', async () => {
    const handler = createMcpRequestHandler();

    const unknownMethod = await handler({
      jsonrpc: '2.0',
      id: 10,
      method: 'does/not/exist',
    });
    expect(unknownMethod).toMatchObject({
      jsonrpc: '2.0',
      id: 10,
      error: { code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND },
    });

    const invalidReq = await handler({ jsonrpc: '1.0', id: 11, method: 'ping' });
    expect(invalidReq).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });

    const nonObject = await handler('not-an-object');
    expect(nonObject).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });
  });
});

describe('MCP read-only tools', () => {
  it('scan_context redacts dynamically built synthetic secrets in both JSON and Markdown modes', async () => {
    const repo = createTempRepo();

    // Build synthetic secrets dynamically so no credential literal appears in source.
    const fakeGithub = ['ghp', '_', 'K9mP2xL7qR4vT8wN1yB5cF0hJ3dG6sA9eZ2u'].join('');
    const fakeOpenAi = ['sk', '-proj-', 'A7bC9dE2fG4hI6jK8lM0nO2pQ4rS6tU8vW'].join('');
    const fakeDbPass = ['S3cur3', 'P@ss', '99xK'].join('');
    const fakeDbUrl = `postgres://prod_admin:${fakeDbPass}@db.prod.acme.internal:5432/app`;

    writeRepoFile(repo, '.env', 'LOCAL_ONLY=1\n');
    writeRepoFile(
      repo,
      'src/secrets.ts',
      [
        `export const gh = "${fakeGithub}";`,
        `export const openai = "${fakeOpenAi}";`,
        `export const db = "${fakeDbUrl}";`,
      ].join('\n'),
    );
    writeRepoFile(repo, 'dist/bundle.js', 'console.log("noise");\n'.repeat(250));

    const handler = createMcpRequestHandler();

    // JSON mode (default)
    const jsonToolResult = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'scan_context',
          arguments: { directory: repo, maxTokens: 100 },
        },
      }),
    );
    expect(jsonToolResult.isError).toBeUndefined();
    const jsonText = jsonToolResult.content[0]?.text ?? '';
    for (const secret of [fakeGithub, fakeOpenAi, fakeDbPass]) {
      expect(jsonText).not.toContain(secret);
    }

    const report = JSON.parse(jsonText) as {
      summary: { score: number; grade: string; budgetExceeded: boolean; errorCount: number };
      topFiles: Array<{ path: string }>;
      findings: Array<{ ruleId: string }>;
    };
    expect(report.summary.budgetExceeded).toBe(true);
    expect(report.summary.errorCount).toBeGreaterThanOrEqual(4);
    expect(report.topFiles.length).toBeGreaterThan(0);
    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    expect(ruleIds.has('CS001')).toBe(true);
    expect(ruleIds.has('CS003')).toBe(true);
    expect(ruleIds.has('CS101')).toBe(true);
    expect(ruleIds.has('CS102')).toBe(true);

    // Markdown mode
    const mdToolResult = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'scan_context',
          arguments: { directory: repo, format: 'markdown' },
        },
      }),
    );
    expect(mdToolResult.isError).toBeUndefined();
    const mdText = mdToolResult.content[0]?.text ?? '';
    expect(mdText).toContain('## ctxshield Report');
    expect(mdText).toContain('CS003');
    for (const secret of [fakeGithub, fakeOpenAi, fakeDbPass]) {
      expect(mdText).not.toContain(secret);
    }
  });

  it('check_context_rot focuses on AI instruction files and CS201-CS203 findings only', async () => {
    const repo = createTempRepo();
    writeRepoFile(
      repo,
      'package.json',
      JSON.stringify({ name: 'rot-demo', scripts: { build: 'echo ok' } }),
    );
    writeRepoFile(repo, 'src/real.ts', 'export const ok = true;\n');
    writeRepoFile(repo, '.env', 'SHOULD_NOT_APPEAR_IN_ROT=1\n');
    writeRepoFile(
      repo,
      'AGENTS.md',
      [
        '# Agents',
        '',
        '- Valid file: `src/real.ts`',
        '- Broken file: `src/missing-module.ts`',
        '- Missing script: `npm run nonexistent-check`',
        '',
        'padding '.repeat(2500),
      ].join('\n'),
    );

    const handler = createMcpRequestHandler();
    const toolResult = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'check_context_rot',
          arguments: { directory: repo },
        },
      }),
    );

    expect(toolResult.isError).toBeUndefined();
    const parsed = JSON.parse(toolResult.content[0]?.text ?? '{}') as {
      summary: {
        contextFileCount: number;
        brokenPaths: number;
        brokenScripts: number;
        bloatedFiles: number;
        findingCount: number;
      };
      contextFiles: Array<{ path: string; brokenPaths: number; brokenScripts: number; bloated: boolean }>;
      findings: Array<{ ruleId: string; category: string }>;
    };

    expect(parsed.summary.contextFileCount).toBe(1);
    expect(parsed.summary.brokenPaths).toBe(1);
    expect(parsed.summary.brokenScripts).toBe(1);
    expect(parsed.summary.bloatedFiles).toBe(1);
    expect(parsed.contextFiles[0]?.path).toBe('AGENTS.md');

    const ruleIds = new Set(parsed.findings.map((f) => f.ruleId));
    expect(ruleIds.has('CS201')).toBe(true);
    expect(ruleIds.has('CS202')).toBe(true);
    expect(ruleIds.has('CS203')).toBe(true);
    expect(parsed.findings.every((f) => f.category === 'context-rot')).toBe(true);
    expect(ruleIds.has('CS001')).toBe(false);
  });

  it('plan_ignore_fix is strictly dry-run and never modifies disk', async () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'dry-run-repo' }));
    writeRepoFile(repo, '.env', 'MODE=dev\n');
    writeRepoFile(repo, 'dist/app.js', 'console.log(1);\n'.repeat(200));

    const beforeSnapshot = snapshotTree(repo);
    const handler = createMcpRequestHandler();

    const toolResult = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'plan_ignore_fix',
          arguments: { directory: repo },
        },
      }),
    );

    expect(toolResult.isError).toBeUndefined();
    const plan = JSON.parse(toolResult.content[0]?.text ?? '{}') as {
      dryRun: boolean;
      written: boolean;
      detectedStacks: string[];
      detectedSensitiveFiles: string[];
      detectedNoisePaths: string[];
      targets: Array<{
        file: string;
        exists: boolean;
        hasManagedBlock: boolean;
        rulesToAdd: string[];
        changed: boolean;
      }>;
    };

    expect(plan.dryRun).toBe(true);
    expect(plan.written).toBe(false);
    expect(plan.detectedStacks).toContain('node');
    expect(plan.detectedSensitiveFiles).toContain('.env');
    expect(plan.targets.map((t) => t.file)).toEqual([
      '.claudeignore',
      '.cursorignore',
      '.antigravityignore',
    ]);
    for (const t of plan.targets) {
      expect(t.exists).toBe(false);
      expect(t.hasManagedBlock).toBe(false);
      expect(t.changed).toBe(true);
      expect(t.rulesToAdd).toContain('.env');
    }

    // Attempting to pass write: true must be rejected cleanly without writing disk
    const writeAttempt = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'plan_ignore_fix',
          arguments: { directory: repo, write: true },
        },
      }),
    );
    expect(writeAttempt.isError).toBe(true);
    expect(writeAttempt.content[0]?.text).toContain('read-only');

    // Disk must remain 100% untouched
    expect(snapshotTree(repo)).toEqual(beforeSnapshot);
    expect(fs.existsSync(path.join(repo, '.claudeignore'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.cursorignore'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.antigravityignore'))).toBe(false);
  });

  it('plan_ignore_fix distinguishes existing custom files, up-to-date managed blocks, and defaultDirectory omission', async () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'existing-ignore-repo' }));
    writeRepoFile(repo, '.claudeignore', '# custom rule\n.env\nmy-secret-dir/\n');

    // Create an up-to-date managed block for .cursorignore only
    runFix({ rootDir: repo, targets: ['.cursorignore'], write: true });
    const beforeClaudeContent = fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8');
    const beforeSnapshot = snapshotTree(repo);

    // Omit `arguments` on scan_context and omit `directory` on plan_ignore_fix using defaultDirectory
    const handler = createMcpRequestHandler({ defaultDirectory: repo });

    const scanOmittedArgs = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: { name: 'scan_context' },
      }),
    );
    expect(scanOmittedArgs.isError).toBeUndefined();

    const planResult = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'plan_ignore_fix',
          arguments: { targets: ['.claudeignore', '.cursorignore'] },
        },
      }),
    );
    expect(planResult.isError).toBeUndefined();

    const parsed = JSON.parse(planResult.content[0]?.text ?? '{}') as {
      written: boolean;
      targets: Array<{
        file: string;
        exists: boolean;
        hasManagedBlock: boolean;
        rulesToAdd: string[];
        changed: boolean;
      }>;
    };
    expect(parsed.written).toBe(false);

    const claudeTarget = parsed.targets.find((t) => t.file === '.claudeignore');
    const cursorTarget = parsed.targets.find((t) => t.file === '.cursorignore');
    expect(claudeTarget?.exists).toBe(true);
    expect(claudeTarget?.hasManagedBlock).toBe(false);
    expect(claudeTarget?.changed).toBe(true);
    expect(claudeTarget?.rulesToAdd).not.toContain('.env');

    expect(cursorTarget?.exists).toBe(true);
    expect(cursorTarget?.hasManagedBlock).toBe(true);
    expect(cursorTarget?.changed).toBe(false);
    expect(cursorTarget?.rulesToAdd).toEqual([]);

    expect(fs.readFileSync(path.join(repo, '.claudeignore'), 'utf8')).toBe(beforeClaudeContent);
    expect(snapshotTree(repo)).toEqual(beforeSnapshot);
  });

  it('returns isError: true for unknown tools, invalid arguments, path traversal, and missing directories', async () => {
    const repo = createTempRepo();
    const handler = createMcpRequestHandler();

    const cases: Array<{ name: string; arguments?: unknown; expectedText: string }> = [
      { name: 'delete_everything', arguments: {}, expectedText: 'Unknown tool' },
      { name: 'scan_context', arguments: { directory: repo, target: 'invalid-tool' }, expectedText: 'target' },
      { name: 'scan_context', arguments: { directory: repo, maxTokens: -10 }, expectedText: 'maxTokens' },
      { name: 'scan_context', arguments: { directory: repo, maxTokens: 12.5 }, expectedText: 'maxTokens' },
      { name: 'scan_context', arguments: { directory: repo, format: 'sarif' }, expectedText: 'format' },
      { name: 'scan_context', arguments: { directory: '   ' }, expectedText: 'directory' },
      { name: 'scan_context', arguments: 'not-an-object', expectedText: 'JSON object' },
      { name: 'scan_context', arguments: { directory: path.join(os.tmpdir(), 'definitely-missing-ctxshield-mcp-dir') }, expectedText: 'does not exist' },
      { name: 'check_context_rot', arguments: { directory: repo, extra: true }, expectedText: 'Invalid argument' },
      { name: 'plan_ignore_fix', arguments: { directory: repo, targets: [] }, expectedText: 'targets' },
      { name: 'plan_ignore_fix', arguments: { directory: repo, targets: ['../outside.ignore'] }, expectedText: 'outside repository root' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i]!;
      const toolResult = expectToolResult(
        await handler({
          jsonrpc: '2.0',
          id: 100 + i,
          method: 'tools/call',
          params: {
            name: testCase.name,
            arguments: testCase.arguments,
          },
        }),
      );
      expect(toolResult.isError).toBe(true);
      expect(toolResult.content[0]?.text).toContain(testCase.expectedText);
    }
  });
});

describe('MCP stdio transport framing (NDJSON & Content-Length)', () => {
  it('handles fragmented NDJSON chunks, coalesced messages, parse errors, and EOF flush', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

    const server = startMcpServer({ input, output });

    const req1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const badJson = '{broken-json';
    const req2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' });

    // Split first request across multiple chunks, coalesce with notification + bad line, leave final line without trailing newline
    input.write(req1.slice(0, 12));
    input.write(`${req1.slice(12)}\n${notif}\n${badJson}\n`);
    input.end(req2);

    await server.done;

    const lines = Buffer.concat(chunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(lines[1]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
    expect(lines[2]).toEqual({ jsonrpc: '2.0', id: 2, result: { resources: [] } });
  });

  it('handles fragmented Content-Length frames with multibyte UTF-8 paths and preserves Content-Length output', async () => {
    const repo = createTempRepo('ctxshield-中文目录-');
    writeRepoFile(repo, 'src/index.ts', 'export const zh = "你好";\n');

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

    const server = startMcpServer({ input, output });

    const frame1 = formatContentLengthFrame(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      },
      'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n',
    );
    const frame2 = formatContentLengthFrame({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    const frame3 = formatContentLengthFrame({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'scan_context', arguments: { directory: repo } },
    });

    const combined = Buffer.concat([frame1, frame2, frame3]);
    // Feed in small irregular slices to split headers, delimiters, and multibyte UTF-8 sequences
    for (let offset = 0; offset < combined.length; offset += 7) {
      input.write(combined.subarray(offset, offset + 7));
    }
    input.end();

    await server.done;

    const rawOut = Buffer.concat(chunks);
    const { messages, trailing } = parseContentLengthStream(rawOut);
    expect(trailing.length).toBe(0);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2024-11-05' },
    });

    const scanResult = (messages[1] as { result: McpCallToolResult }).result;
    expect(scanResult.isError).toBeUndefined();
    const report = JSON.parse(scanResult.content[0]?.text ?? '{}') as {
      summary: { grade: string; score: number };
    };
    expect(report.summary.grade).toBe('A');
    expect(report.summary.score).toBe(100);
  });

  it('runs encodeMcpMessage consistently for both framing modes', () => {
    const msg: JsonRpcResponse = { jsonrpc: '2.0', id: 1, result: { note: '中文' } };
    const ndjson = encodeMcpMessage(msg, 'ndjson');
    expect(ndjson.endsWith('\n')).toBe(true);
    expect(JSON.parse(ndjson)).toEqual(msg);

    const cl = encodeMcpMessage(msg, 'content-length');
    const parsed = parseContentLengthStream(Buffer.from(cl, 'utf8'));
    expect(parsed.trailing.length).toBe(0);
    expect(parsed.messages).toEqual([msg]);
  });

  it('handles JSON-RPC batches, empty batches, custom headers, conflicting Content-Length, and primitive JSON', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

    const server = startMcpServer({ input, output });

    // Batch with request + notification, empty batch, and primitive JSON
    input.write(
      `${JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ])}\n`,
    );
    input.write('[]\n');
    input.write('123\n');
    input.end();

    await server.done;

    const lines = Buffer.concat(chunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
    expect(lines[1]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });
    expect(lines[2]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
    });

    // Separate stream for custom leading header + conflicting Content-Length headers
    const clIn = new PassThrough();
    const clOut = new PassThrough();
    const clChunks: Buffer[] = [];
    clOut.on('data', (chunk: Buffer) => clChunks.push(Buffer.from(chunk)));

    const clServer = startMcpServer({ input: clIn, output: clOut });
    const validCustomHeader = formatContentLengthFrame(
      { jsonrpc: '2.0', id: 9, method: 'ping' },
      'X-Client: custom\r\n',
    );
    const conflictingHeader = Buffer.from(
      'Content-Length: 10\r\nContent-Length: 20\r\n\r\n',
      'utf8',
    );
    clIn.write(validCustomHeader);
    clIn.end(conflictingHeader);

    await clServer.done;

    const parsedCl = parseContentLengthStream(Buffer.concat(clChunks));
    expect(parsedCl.trailing.length).toBe(0);
    expect(parsedCl.messages).toHaveLength(2);
    expect(parsedCl.messages[0]).toEqual({ jsonrpc: '2.0', id: 9, result: {} });
    expect(parsedCl.messages[1]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
  });

  it('enforces JSON-RPC 2.0 compliance for id-less invalid objects, invalid params, and tools/call edge cases', async () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'src/index.ts', 'export const ok = 1;\n');
    const handler = createMcpRequestHandler({ defaultDirectory: repo });

    // Invalid objects without id MUST still return -32600 per JSON-RPC 2.0
    for (const invalidObj of [{}, { foo: 'bar' }, { jsonrpc: '2.0', method: 123 }]) {
      const resp = await handler(invalidObj);
      expect(resp).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
      });
    }

    // Primitive params must be rejected with -32602
    const badParams = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: 'not-structured',
    });
    expect(badParams).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      error: { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS },
    });

    // Missing or empty tools/call `name` returns protocol-level -32602
    for (const params of [null, {}, { name: '   ' }]) {
      const resp = await handler({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params,
      });
      expect(resp).toMatchObject({
        jsonrpc: '2.0',
        id: 2,
        error: { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS },
      });
    }

    // `arguments: null` is accepted gracefully as `{}` for real-world MCP clients
    const nullArgs = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'scan_context', arguments: null },
      }),
    );
    expect(nullArgs.isError).toBeUndefined();

    // Directory targets and file-as-directory return clear tool-level isError: true
    const dirTarget = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'plan_ignore_fix', arguments: { directory: repo, targets: ['.', 'src'] } },
      }),
    );
    expect(dirTarget.isError).toBe(true);
    expect(dirTarget.content[0]?.text).toContain('target is a directory');

    const fileAsDir = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'scan_context',
          arguments: { directory: path.join(repo, 'src', 'index.ts') },
        },
      }),
    );
    expect(fileAsDir.isError).toBe(true);
    expect(fileAsDir.content[0]?.text).toContain('not a directory');

    const unsafeMaxTokens = expectToolResult(
      await handler({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'scan_context',
          arguments: { directory: repo, maxTokens: Number.MAX_SAFE_INTEGER + 1 },
        },
      }),
    );
    expect(unsafeMaxTokens.isError).toBe(true);
    expect(unsafeMaxTokens.content[0]?.text).toContain('maxTokens');
  });

  it('recovers cleanly from colon-bearing NDJSON garbage, bare EOF primitives, BOM, conflicting Content-Length with body, and oversized frames', async () => {
    const runStream = async (chunks: Array<string | Buffer>): Promise<Buffer> => {
      const input = new PassThrough();
      const output = new PassThrough();
      const out: Buffer[] = [];
      output.on('data', (chunk: Buffer) => out.push(Buffer.from(chunk)));
      const server = startMcpServer({ input, output });
      for (const ch of chunks) {
        input.write(ch);
      }
      input.end();
      await server.done;
      return Buffer.concat(out);
    };

    // 1. `foo:bar\n` must NOT hijack NDJSON framing or swallow the next valid request
    const colonOut = (
      await runStream([
        'foo:bar\n',
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`,
      ])
    )
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(colonOut).toHaveLength(2);
    expect(colonOut[0]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
    expect(colonOut[1]).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    // 2. Bare `null` / `true` at EOF stay on NDJSON and return -32600 (not Content-Length -32700)
    for (const primitive of ['null', 'true']) {
      const raw = (await runStream([primitive])).toString('utf8');
      expect(raw.startsWith('Content-Length:')).toBe(false);
      expect(JSON.parse(raw)).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
      });
    }

    // 3. UTF-8 BOM + whitespace-only stream handling
    const bomOut = (
      await runStream([`\uFEFF${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' })}\n`])
    ).toString('utf8');
    expect(JSON.parse(bomOut)).toEqual({ jsonrpc: '2.0', id: 6, result: {} });
    const blankOut = await runStream(['\n\r\n   \t\n']);
    expect(blankOut.length).toBe(0);

    // 4. Batch with id-less invalid object preserves all responses
    const batchOut = JSON.parse(
      (
        await runStream([
          `${JSON.stringify([1, { foo: 'bar' }, { jsonrpc: '2.0', id: 7, method: 'ping' }])}\n`,
        ])
      ).toString('utf8'),
    ) as JsonRpcResponse[];
    expect(batchOut).toHaveLength(3);
    expect(batchOut[0]).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST } });
    expect(batchOut[1]).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST } });
    expect(batchOut[2]).toEqual({ jsonrpc: '2.0', id: 7, result: {} });

    // 5. Conflicting Content-Length WITH body resyncs cleanly to the next Content-Length frame
    const validAfterConflict = formatContentLengthFrame({
      jsonrpc: '2.0',
      id: 99,
      method: 'ping',
    });
    const conflictBuf = await runStream([
      Buffer.from('Content-Length: 10\r\nContent-Length: 20\r\n\r\n{"a":1234}', 'utf8'),
      validAfterConflict,
    ]);
    const parsedConflict = parseContentLengthStream(conflictBuf);
    expect(parsedConflict.trailing.length).toBe(0);
    expect(parsedConflict.messages).toHaveLength(2);
    expect(parsedConflict.messages[0]).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
    expect(parsedConflict.messages[1]).toEqual({ jsonrpc: '2.0', id: 99, result: {} });

    // 6. Oversized NDJSON (single-chunk with newline AND fragmented) + oversized Content-Length recovery
    const oversizedOneLine = `{"jsonrpc":"2.0","id":1,"method":"ping","x":"${'a'.repeat(16 * 1024 * 1024 + 64)}"}\n`;
    const over1 = JSON.parse((await runStream([oversizedOneLine])).toString('utf8')) as JsonRpcResponse;
    expect(over1).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });

    const overFragOut = (
      await runStream([
        `{"a":"${'b'.repeat(16 * 1024 * 1024 + 16)}`,
        `"}\n${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'ping' })}\n`,
      ])
    )
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(overFragOut).toHaveLength(2);
    expect(overFragOut[0]).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
    expect(overFragOut[1]).toEqual({ jsonrpc: '2.0', id: 13, result: {} });

    const oversizedClLen = 16 * 1024 * 1024 + 32;
    const clOverBuf = await runStream([
      Buffer.from(`Content-Length: ${oversizedClLen}\r\n\r\n`, 'utf8'),
      Buffer.alloc(oversizedClLen, 0x78),
      formatContentLengthFrame({ jsonrpc: '2.0', id: 14, method: 'ping' }),
    ]);
    const parsedClOver = parseContentLengthStream(clOverBuf);
    expect(parsedClOver.trailing.length).toBe(0);
    expect(parsedClOver.messages).toHaveLength(2);
    expect(parsedClOver.messages[0]).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.PARSE_ERROR },
    });
    expect(parsedClOver.messages[1]).toEqual({ jsonrpc: '2.0', id: 14, result: {} });
  });

  it('respects output backpressure before resolving done and pauses input on close()', async () => {
    const input = new PassThrough();
    const received: Buffer[] = [];
    const slowOutput = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _encoding, callback) {
        received.push(Buffer.from(chunk));
        setTimeout(callback, 10);
      },
    });

    const server = startMcpServer({ input, output: slowOutput });
    for (let i = 1; i <= 5; i += 1) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })}\n`);
    }
    input.end();

    await server.done;

    const lines = Buffer.concat(received)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(lines).toHaveLength(5);
    expect(lines.map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
    expect(input.isPaused()).toBe(true);

    // Explicit close() must also pause input immediately
    const openInput = new PassThrough();
    const openOutput = new PassThrough();
    const closeable = startMcpServer({ input: openInput, output: openOutput });
    expect(openInput.isPaused()).toBe(false);
    closeable.close();
    await closeable.done;
    expect(openInput.isPaused()).toBe(true);
  });
});

describe('Real CLI subprocess e2e (`ctxshield mcp`)', () => {
  function runMcpSubprocess(
    stdinPayload: Buffer,
  ): Promise<{ exitCode: number | null; stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [builtCliEntry, 'mcp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];

      child.stdout.on('data', (chunk: Buffer) => outChunks.push(Buffer.from(chunk)));
      child.stderr.on('data', (chunk: Buffer) => errChunks.push(Buffer.from(chunk)));
      child.on('error', reject);
      child.on('close', (exitCode) => {
        resolve({
          exitCode,
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });

      child.stdin.end(stdinPayload);
    });
  }

  it('handles NDJSON end-to-end over real stdio with zero stdout/stderr pollution', async () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'subproc-ndjson' }));
    writeRepoFile(repo, 'src/app.ts', 'export const ready = true;\n');
    writeRepoFile(repo, '.env', 'SECRET_FLAG=1\n');
    const beforeSnapshot = snapshotTree(repo);

    const payload = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'plan_ignore_fix', arguments: { directory: repo } },
      }),
      '',
    ].join('\n');

    const { exitCode, stdout, stderr } = await runMcpSubprocess(Buffer.from(payload, 'utf8'));

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');

    const rawLines = stdout.toString('utf8').split('\n').filter((line) => line.length > 0);
    expect(rawLines).toHaveLength(3);
    const responses = rawLines.map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', serverInfo: { name: 'ctxshield', version: VERSION } },
    });
    expect(responses[1]).toMatchObject({ jsonrpc: '2.0', id: 2 });

    const planResult = (responses[2] as { result: McpCallToolResult }).result;
    expect(planResult.isError).toBeUndefined();
    const planObj = JSON.parse(planResult.content[0]?.text ?? '{}') as { written: boolean };
    expect(planObj.written).toBe(false);
    expect(snapshotTree(repo)).toEqual(beforeSnapshot);
  });

  it('handles Content-Length framing end-to-end over real stdio with zero stray bytes', async () => {
    const repo = createTempRepo();
    writeRepoFile(
      repo,
      'package.json',
      JSON.stringify({ name: 'subproc-cl', scripts: { test: 'echo ok' } }),
    );
    writeRepoFile(repo, 'AGENTS.md', '# Guide\n\nCheck `src/gone.ts` and `npm run missing`.\n');

    const stdinPayload = Buffer.concat([
      formatContentLengthFrame({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
      formatContentLengthFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      formatContentLengthFrame({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      formatContentLengthFrame({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'check_context_rot', arguments: { directory: repo } },
      }),
    ]);

    const { exitCode, stdout, stderr } = await runMcpSubprocess(stdinPayload);

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');

    const { messages, trailing } = parseContentLengthStream(stdout);
    expect(trailing.length).toBe(0);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(messages[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    const rotResult = (messages[2] as { result: McpCallToolResult }).result;
    expect(rotResult.isError).toBeUndefined();
    const rotObj = JSON.parse(rotResult.content[0]?.text ?? '{}') as {
      summary: { brokenPaths: number; brokenScripts: number };
    };
    expect(rotObj.summary.brokenPaths).toBe(1);
    expect(rotObj.summary.brokenScripts).toBe(1);
  });

  it('exits cleanly without hanging when stdout breaks (EPIPE) while stdin remains open', async () => {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [builtCliEntry, 'mcp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('MCP subprocess hung after stdout EPIPE while stdin stayed open.'));
      }, 3000);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });

      child.stdout.destroy();
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    });

    expect(exitCode).toBe(0);
  });
});
