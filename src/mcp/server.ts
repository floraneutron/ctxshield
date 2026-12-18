import fs from 'node:fs';
import path from 'node:path';
import { assertDirectoryExists, planFix, scanRepository } from '../core.js';
import { DEFAULT_FIX_TARGETS } from '../fixer/ignore-fixer.js';
import { formatMarkdown } from '../reporters/markdown.js';
import { VERSION, type TargetTool } from '../types.js';

export const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

const LATEST_PROTOCOL_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];
const SUPPORTED_PROTOCOL_SET = new Set<string>(MCP_PROTOCOL_VERSIONS);
const VALID_TARGETS = new Set<TargetTool>(['all', 'claude', 'cursor', 'codex', 'antigravity']);
const VALID_SCAN_FORMATS = new Set(['json', 'markdown']);

const MAX_HEADER_BYTES = 16 * 1024; // 16 KiB
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB

const HEADER_LINE_REGEX = /^[A-Za-z][A-Za-z0-9-]*\s*:/;
const PARTIAL_HEADER_LINE_REGEX = /^[A-Za-z][A-Za-z0-9-]*\s*(?::.*)?$/;
const NEXT_CONTENT_LENGTH_REGEX = /content-length\s*:\s*\d+/i;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type McpFraming = 'ndjson' | 'content-length';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpToolAnnotations {
  readOnlyHint: true;
  destructiveHint: false;
  idempotentHint: true;
  openWorldHint: false;
}

export type McpToolName = 'scan_context' | 'check_context_rot' | 'plan_ignore_fix';

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    additionalProperties: false;
  };
  annotations: McpToolAnnotations;
}

export interface McpToolTextContent {
  type: 'text';
  text: string;
}

export interface McpCallToolResult {
  content: McpToolTextContent[];
  isError?: boolean;
}

export interface McpHandlerOptions {
  /** Base directory used when tool arguments omit `directory` (default: "."). */
  defaultDirectory?: string;
}

export type McpRequestHandler = (message: unknown) => Promise<JsonRpcResponse | null>;

export interface McpInputStream {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  off(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  off(event: 'end', listener: () => void): unknown;
  off(event: 'error', listener: (err: Error) => void): unknown;
  resume?: () => unknown;
  pause?: () => unknown;
}

export interface McpOutputStream {
  write(chunk: string, encoding: 'utf8'): boolean;
  on(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'drain' | 'error' | 'close', listener: () => void): unknown;
  off(event: 'drain' | 'error' | 'close', listener: () => void): unknown;
}

export interface McpServerOptions extends McpHandlerOptions {
  input?: McpInputStream;
  output?: McpOutputStream;
  defaultFraming?: McpFraming;
}

export interface McpServerHandle {
  close: () => void;
  done: Promise<void>;
}

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'scan_context',
    description:
      'Audit a repository for exposed sensitive files/secrets (always redacted), AI-visible token bloat, and agent instruction context rot. Strictly read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          minLength: 1,
          description: 'Repository root directory to scan (default: ".").',
        },
        target: {
          type: 'string',
          enum: ['all', 'claude', 'cursor', 'codex', 'antigravity'],
          description: 'AI ignore perspective to evaluate (default: "all").',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          description: 'Optional positive integer token budget; emits CS101 when exceeded.',
        },
        format: {
          type: 'string',
          enum: ['json', 'markdown'],
          description: 'Output format: structured "json" (default) or readable "markdown".',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'check_context_rot',
    description:
      'Audit AI instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules, .github/copilot-instructions.md) for broken relative paths (CS201), stale package scripts (CS202), and oversized instructions (CS203). Strictly read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          minLength: 1,
          description: 'Repository root directory to inspect (default: ".").',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'plan_ignore_fix',
    description:
      'Preview an idempotent AI ignore managed-block fix plan (strictly dry-run; never writes to disk). Detects tech stacks, sensitive files, noisy paths, and rules to add.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          minLength: 1,
          description: 'Repository root directory to inspect (default: ".").',
        },
        targets: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description:
            'Optional ignore files to preview (default: [".claudeignore", ".cursorignore", ".antigravityignore"]).',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function makeSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function makeErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function makeToolError(message: string): McpCallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function makeToolSuccess(text: string): McpCallToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function resolveToolDirectory(rawDirectory: unknown, defaultDirectory: string): string {
  if (rawDirectory === undefined) {
    return path.resolve(defaultDirectory);
  }
  if (
    typeof rawDirectory !== 'string' ||
    rawDirectory.trim().length === 0 ||
    rawDirectory.includes('\0')
  ) {
    throw new Error('Invalid argument "directory": expected a non-empty string.');
  }
  return path.resolve(defaultDirectory, rawDirectory);
}

function assertAllowedKeys(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  const unknown = Object.keys(args).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid argument(s) for "${toolName}": ${unknown.join(', ')}. Allowed arguments: ${[...allowed].join(', ')}.`,
    );
  }
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateReadOnlyFixTargets(rootDir: string, targets: readonly string[]): void {
  const resolvedRoot = assertDirectoryExists(rootDir);
  const realRoot = fs.realpathSync(resolvedRoot);

  for (const target of targets) {
    if (target.includes('\0')) {
      throw new Error(`Invalid target ignore file "${target}": path contains null bytes.`);
    }

    const filePath = path.resolve(resolvedRoot, target);
    const rel = path.relative(resolvedRoot, filePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid target ignore file outside repository root: ${target}`);
    }
    if (rel === '') {
      throw new Error(
        `Invalid target ignore file "${target}": target is a directory, expected a file path.`,
      );
    }

    if (fs.existsSync(filePath)) {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isDirectory()) {
        throw new Error(
          `Invalid target ignore file "${target}": target is a directory, expected a file path.`,
        );
      }
      if (lstat.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(filePath);
        } catch {
          throw new Error(
            `Invalid target ignore file "${target}": symbolic link cannot be resolved safely.`,
          );
        }
        if (!isPathInsideRoot(realRoot, realTarget)) {
          throw new Error(
            `Invalid target ignore file outside repository root (symlink): ${target}`,
          );
        }
        if (fs.statSync(realTarget).isDirectory()) {
          throw new Error(
            `Invalid target ignore file "${target}": target is a directory, expected a file path.`,
          );
        }
      }
      continue;
    }

    // Even if the target file does not exist yet, verify the nearest existing ancestor
    // does not escape outside the repository root through a symlink.
    let ancestor = path.dirname(filePath);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      const realAncestor = fs.realpathSync(ancestor);
      const ancestorRel = path.relative(realRoot, realAncestor);
      if (ancestorRel.startsWith('..') || path.isAbsolute(ancestorRel)) {
        throw new Error(
          `Invalid target ignore file outside repository root (symlink): ${target}`,
        );
      }
    }
  }
}

function executeScanContext(
  args: Record<string, unknown>,
  defaultDirectory: string,
): McpCallToolResult {
  assertAllowedKeys(
    args,
    new Set(['directory', 'target', 'maxTokens', 'format']),
    'scan_context',
  );

  const rootDir = resolveToolDirectory(args['directory'], defaultDirectory);

  let target: TargetTool = 'all';
  if (args['target'] !== undefined) {
    if (typeof args['target'] !== 'string' || !VALID_TARGETS.has(args['target'] as TargetTool)) {
      throw new Error(
        `Invalid argument "target": expected one of all, claude, cursor, codex, antigravity.`,
      );
    }
    target = args['target'] as TargetTool;
  }

  let maxTokens: number | undefined;
  if (args['maxTokens'] !== undefined) {
    const raw = args['maxTokens'];
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
      throw new Error('Invalid argument "maxTokens": expected a positive integer.');
    }
    maxTokens = raw;
  }

  let format: 'json' | 'markdown' = 'json';
  if (args['format'] !== undefined) {
    if (typeof args['format'] !== 'string' || !VALID_SCAN_FORMATS.has(args['format'])) {
      throw new Error('Invalid argument "format": expected "json" or "markdown".');
    }
    format = args['format'] as 'json' | 'markdown';
  }

  const report = scanRepository({
    rootDir,
    target,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  });

  if (format === 'markdown') {
    return makeToolSuccess(formatMarkdown(report));
  }

  return makeToolSuccess(JSON.stringify(report, null, 2));
}

function executeCheckContextRot(
  args: Record<string, unknown>,
  defaultDirectory: string,
): McpCallToolResult {
  assertAllowedKeys(args, new Set(['directory']), 'check_context_rot');

  const rootDir = resolveToolDirectory(args['directory'], defaultDirectory);
  const report = scanRepository({ rootDir });
  const rotFindings = report.findings.filter((finding) => finding.category === 'context-rot');

  let brokenPaths = 0;
  let brokenScripts = 0;
  let bloatedFiles = 0;
  let healthyFiles = 0;

  for (const cf of report.contextFiles) {
    brokenPaths += cf.brokenPaths;
    brokenScripts += cf.brokenScripts;
    if (cf.bloated) {
      bloatedFiles += 1;
    }
    if (cf.brokenPaths === 0 && cf.brokenScripts === 0 && !cf.bloated) {
      healthyFiles += 1;
    }
  }

  const payload = {
    tool: report.tool,
    rootDir: report.rootDir,
    timestamp: report.timestamp,
    summary: {
      contextFileCount: report.contextFiles.length,
      healthyFiles,
      filesWithIssues: report.contextFiles.length - healthyFiles,
      brokenPaths,
      brokenScripts,
      bloatedFiles,
      findingCount: rotFindings.length,
    },
    contextFiles: report.contextFiles,
    findings: rotFindings,
  };

  return makeToolSuccess(JSON.stringify(payload, null, 2));
}

function executePlanIgnoreFix(
  args: Record<string, unknown>,
  defaultDirectory: string,
): McpCallToolResult {
  if (hasOwn(args, 'write')) {
    throw new Error(
      'Tool "plan_ignore_fix" is strictly read-only and does not accept "write". Run `ctxshield fix --write` locally to modify files.',
    );
  }

  assertAllowedKeys(args, new Set(['directory', 'targets']), 'plan_ignore_fix');

  const rootDir = resolveToolDirectory(args['directory'], defaultDirectory);

  let targets: string[] | undefined;
  if (args['targets'] !== undefined) {
    const rawTargets = args['targets'];
    if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
      throw new Error('Invalid argument "targets": expected a non-empty array of file paths.');
    }
    const normalized: string[] = [];
    for (const item of rawTargets) {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new Error(
          'Invalid argument "targets": every entry must be a non-empty string path.',
        );
      }
      normalized.push(item.trim());
    }
    targets = normalized;
  }

  validateReadOnlyFixTargets(rootDir, targets ?? DEFAULT_FIX_TARGETS);

  // Strictly dry-run: planFix always forces write: false and never touches disk.
  const plan = planFix({
    rootDir,
    ...(targets !== undefined ? { targets } : {}),
  });

  const payload = {
    rootDir: plan.rootDir,
    dryRun: true,
    written: false,
    detectedStacks: plan.detectedStacks,
    detectedSensitiveFiles: plan.detectedSensitiveFiles,
    detectedNoisePaths: plan.detectedNoisePaths,
    targets: plan.targets.map((targetPlan) => ({
      file: targetPlan.file,
      exists: targetPlan.exists,
      hasManagedBlock: targetPlan.hasManagedBlock,
      rulesToAdd: targetPlan.rulesToAdd,
      managedRuleCount: targetPlan.managedRules.length,
      changed: targetPlan.changed,
    })),
    note: 'Dry-run preview only; no files were modified. Run `ctxshield fix --write` locally to apply.',
  };

  return makeToolSuccess(JSON.stringify(payload, null, 2));
}

function handleToolsCall(
  toolName: string,
  rawArguments: unknown,
  defaultDirectory: string,
): McpCallToolResult {
  if (rawArguments !== undefined && rawArguments !== null && !isPlainRecord(rawArguments)) {
    return makeToolError(
      `Invalid arguments for tool "${toolName}": expected a JSON object when provided.`,
    );
  }

  const args: Record<string, unknown> = isPlainRecord(rawArguments) ? rawArguments : {};

  try {
    switch (toolName) {
      case 'scan_context':
        return executeScanContext(args, defaultDirectory);
      case 'check_context_rot':
        return executeCheckContextRot(args, defaultDirectory);
      case 'plan_ignore_fix':
        return executePlanIgnoreFix(args, defaultDirectory);
      default:
        return makeToolError(
          `Unknown tool "${toolName}". Available tools: ${MCP_TOOLS.map((t) => t.name).join(', ')}.`,
        );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeToolError(message);
  }
}

function negotiateProtocolVersion(params: unknown): McpProtocolVersion {
  if (isPlainRecord(params) && typeof params['protocolVersion'] === 'string') {
    const requested = params['protocolVersion'];
    if (SUPPORTED_PROTOCOL_SET.has(requested)) {
      return requested as McpProtocolVersion;
    }
  }
  return LATEST_PROTOCOL_VERSION;
}

/**
 * Creates a stateless, strictly read-only MCP JSON-RPC 2.0 request handler.
 */
export function createMcpRequestHandler(options: McpHandlerOptions = {}): McpRequestHandler {
  const defaultDirectory = options.defaultDirectory ?? '.';

  return async (message: unknown): Promise<JsonRpcResponse | null> => {
    if (!isPlainRecord(message)) {
      return makeErrorResponse(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Request: expected a JSON-RPC 2.0 object.',
      );
    }

    const hasId = hasOwn(message, 'id') && message['id'] !== undefined;
    const rawId = hasId ? message['id'] : undefined;

    if (hasId && !isValidJsonRpcId(rawId)) {
      return makeErrorResponse(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Request: "id" must be a string, finite number, or null.',
      );
    }

    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;

    if (
      message['jsonrpc'] !== '2.0' ||
      typeof message['method'] !== 'string' ||
      message['method'].length === 0
    ) {
      return makeErrorResponse(
        id,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid Request: expected "jsonrpc": "2.0" and a non-empty string "method".',
      );
    }

    const method = message['method'];
    const params = message['params'];

    // Notifications must not receive a JSON-RPC response when `id` is omitted.
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return hasId ? makeSuccessResponse(id, {}) : null;
    }

    if (!hasId) {
      // Unknown or method-level notification without id: acknowledge silently per JSON-RPC 2.0.
      return null;
    }

    if (
      hasOwn(message, 'params') &&
      params !== undefined &&
      params !== null &&
      typeof params !== 'object'
    ) {
      return makeErrorResponse(
        id,
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'Invalid params: expected an object or array when provided.',
      );
    }

    try {
      switch (method) {
        case 'initialize': {
          const protocolVersion = negotiateProtocolVersion(params);
          return makeSuccessResponse(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'ctxshield',
              version: VERSION,
            },
            instructions:
              'Strictly read-only ctxshield auditing server. Use scan_context, check_context_rot, or plan_ignore_fix to inspect repositories without modifying disk.',
          });
        }
        case 'ping':
          return makeSuccessResponse(id, {});
        case 'tools/list':
          return makeSuccessResponse(id, { tools: MCP_TOOLS });
        case 'tools/call': {
          if (
            !isPlainRecord(params) ||
            typeof params['name'] !== 'string' ||
            params['name'].trim().length === 0
          ) {
            return makeErrorResponse(
              id,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'Invalid tools/call params: expected an object with non-empty string "name".',
            );
          }
          return makeSuccessResponse(
            id,
            handleToolsCall(params['name'], params['arguments'], defaultDirectory),
          );
        }
        case 'resources/list':
          return makeSuccessResponse(id, { resources: [] });
        case 'prompts/list':
          return makeSuccessResponse(id, { prompts: [] });
        default:
          return makeErrorResponse(
            id,
            JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
            `Method not found: ${method}`,
          );
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      return makeErrorResponse(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, errorMessage);
    }
  };
}

/**
 * Serializes a JSON-RPC response (or batch) using either NDJSON or Content-Length framing.
 */
export function encodeMcpMessage(
  payload: JsonRpcResponse | readonly JsonRpcResponse[],
  framing: McpFraming,
): string {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const byteLength = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

interface ParsedFrame {
  raw: string;
  framing: McpFraming;
  parseError?: string;
}

interface ParserState {
  buffer: Buffer;
  lastFraming: McpFraming;
  discardUntilNewline: boolean;
  discardBytes: number;
}

function findHeaderDelimiter(buffer: Buffer): { index: number; length: number } | null {
  const crlfIdx = buffer.indexOf('\r\n\r\n', 0, 'latin1');
  const lfIdx = buffer.indexOf('\n\n', 0, 'latin1');

  if (crlfIdx === -1 && lfIdx === -1) {
    return null;
  }
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  return { index: lfIdx, length: 2 };
}

function trimLeadingWhitespaceAndBom(buffer: Buffer): Buffer {
  let offset = 0;
  while (offset < buffer.length) {
    const byte = buffer[offset];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      offset += 1;
      continue;
    }
    // Strip UTF-8 BOM (0xEF 0xBB 0xBF) if present before a frame
    if (
      byte === 0xef &&
      offset + 2 < buffer.length &&
      buffer[offset + 1] === 0xbb &&
      buffer[offset + 2] === 0xbf
    ) {
      offset += 3;
      continue;
    }
    break;
  }
  return offset > 0 ? buffer.subarray(offset) : buffer;
}

function parseContentLengthHeader(headerText: string): number | null {
  const lines = headerText.split(/\r?\n/);
  let found: number | null = null;
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      return null;
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    if (key === 'content-length') {
      const rawVal = line.slice(colonIdx + 1).trim();
      if (!/^\d+$/.test(rawVal)) {
        return null;
      }
      const parsed = Number(rawVal);
      if (!Number.isSafeInteger(parsed)) {
        return null;
      }
      if (found !== null && found !== parsed) {
        return null;
      }
      found = parsed;
    }
  }
  return found;
}

type HeaderClassification =
  | { kind: 'header'; delimiter: { index: number; length: number } }
  | { kind: 'wait' }
  | { kind: 'oversized-header' }
  | { kind: 'incomplete-header' }
  | { kind: 'not-header' };

function classifyHeaderCandidate(buffer: Buffer, isEof: boolean): HeaderClassification {
  const delimiter = findHeaderDelimiter(buffer);
  if (delimiter) {
    if (delimiter.index > MAX_HEADER_BYTES) {
      const preview = buffer.subarray(0, Math.min(buffer.length, 128)).toString('latin1');
      const firstLineEnd = preview.search(/\r?\n/);
      const firstLine = firstLineEnd >= 0 ? preview.slice(0, firstLineEnd) : preview;
      if (HEADER_LINE_REGEX.test(firstLine)) {
        return { kind: 'oversized-header' };
      }
      return { kind: 'not-header' };
    }

    const headerText = buffer.subarray(0, delimiter.index).toString('latin1');
    const lines = headerText.split(/\r?\n/);
    if (lines.length > 0 && lines.every((line) => HEADER_LINE_REGEX.test(line))) {
      return { kind: 'header', delimiter };
    }
    return { kind: 'not-header' };
  }

  // No header delimiter yet: inspect lines received so far without reading past MAX_HEADER_BYTES + 1.
  const scanLimit = Math.min(buffer.length, MAX_HEADER_BYTES + 1);
  const preview = buffer.subarray(0, scanLimit).toString('latin1');
  const newlineIdx = preview.indexOf('\n');

  if (newlineIdx === -1) {
    // Single incomplete line without '\n'
    if (isEof) {
      // Bare EOF tokens like `null` or `true` are NDJSON/malformed lines, not Content-Length headers.
      return { kind: 'not-header' };
    }
    const cleanLine = preview.replace(/\r$/, '');
    if (cleanLine.length === 0 || !PARTIAL_HEADER_LINE_REGEX.test(cleanLine)) {
      return { kind: 'not-header' };
    }
    if (buffer.length > MAX_HEADER_BYTES) {
      return { kind: 'oversized-header' };
    }
    return { kind: 'wait' };
  }

  // Multiple lines (or at least one complete line) without blank-line delimiter yet.
  const rawLines = preview.split('\n');
  const completeLines = rawLines.slice(0, -1).map((line) => line.replace(/\r$/, ''));
  const trailingPartial = (rawLines[rawLines.length - 1] ?? '').replace(/\r$/, '');

  if (completeLines.some((line) => !HEADER_LINE_REGEX.test(line))) {
    return { kind: 'not-header' };
  }
  if (trailingPartial.length > 0 && !PARTIAL_HEADER_LINE_REGEX.test(trailingPartial)) {
    // e.g. `foo:bar\n{"jsonrpc":"2.0",...}` — not a Content-Length header block.
    return { kind: 'not-header' };
  }

  if (buffer.length > MAX_HEADER_BYTES) {
    return { kind: 'oversized-header' };
  }

  if (isEof) {
    const hasContentLengthLine = completeLines.some((line) =>
      /^content-length\s*:/i.test(line),
    );
    return hasContentLengthLine ? { kind: 'incomplete-header' } : { kind: 'not-header' };
  }

  return { kind: 'wait' };
}

function resyncAfterInvalidContentLength(buffer: Buffer): Buffer {
  if (buffer.length === 0) {
    return buffer;
  }
  const preview = buffer.toString('latin1');
  const match = NEXT_CONTENT_LENGTH_REGEX.exec(preview);
  if (match && match.index >= 0) {
    return buffer.subarray(match.index);
  }
  // Body length is unknown after an invalid/conflicting header; discard remaining ambiguous bytes
  // unless they already start with a valid header prefix.
  const clean = trimLeadingWhitespaceAndBom(buffer);
  const firstLineEnd = clean.indexOf(0x0a);
  const firstLine = (firstLineEnd >= 0 ? clean.subarray(0, firstLineEnd) : clean)
    .toString('latin1')
    .replace(/\r$/, '');
  if (HEADER_LINE_REGEX.test(firstLine)) {
    return clean;
  }
  return Buffer.alloc(0);
}

function extractNextFrame(state: ParserState, isEof: boolean): ParsedFrame | null {
  while (true) {
    if (state.discardBytes > 0) {
      if (state.buffer.length >= state.discardBytes) {
        state.buffer = state.buffer.subarray(state.discardBytes);
        state.discardBytes = 0;
      } else {
        state.discardBytes -= state.buffer.length;
        state.buffer = Buffer.alloc(0);
        if (isEof) {
          state.discardBytes = 0;
        }
        return null;
      }
    }

    if (state.discardUntilNewline) {
      const nl = state.buffer.indexOf(0x0a);
      if (nl === -1) {
        state.buffer = Buffer.alloc(0);
        if (isEof) {
          state.discardUntilNewline = false;
        }
        return null;
      }
      state.buffer = state.buffer.subarray(nl + 1);
      state.discardUntilNewline = false;
    }

    state.buffer = trimLeadingWhitespaceAndBom(state.buffer);
    if (state.buffer.length === 0) {
      return null;
    }

    const firstByte = state.buffer[0];

    // Fast path: NDJSON object or array frame
    if (firstByte === 0x7b /* '{' */ || firstByte === 0x5b /* '[' */) {
      const newlineIdx = state.buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        if (state.buffer.length > MAX_MESSAGE_BYTES) {
          state.buffer = Buffer.alloc(0);
          state.lastFraming = 'ndjson';
          if (!isEof) {
            state.discardUntilNewline = true;
          }
          return {
            raw: '',
            framing: 'ndjson',
            parseError: 'Message exceeds maximum allowed size.',
          };
        }
        if (!isEof) {
          return null;
        }
        const raw = state.buffer.toString('utf8').replace(/\r$/, '');
        state.buffer = Buffer.alloc(0);
        state.lastFraming = 'ndjson';
        return { raw, framing: 'ndjson' };
      }

      if (newlineIdx > MAX_MESSAGE_BYTES) {
        state.buffer = state.buffer.subarray(newlineIdx + 1);
        state.lastFraming = 'ndjson';
        return {
          raw: '',
          framing: 'ndjson',
          parseError: 'Message exceeds maximum allowed size.',
        };
      }

      const lineBuf = state.buffer.subarray(0, newlineIdx);
      state.buffer = state.buffer.subarray(newlineIdx + 1);
      state.lastFraming = 'ndjson';
      return {
        raw: lineBuf.toString('utf8').replace(/\r$/, ''),
        framing: 'ndjson',
      };
    }

    // Content-Length framed message detection
    const headerCheck = classifyHeaderCandidate(state.buffer, isEof);
    if (headerCheck.kind === 'wait') {
      return null;
    }

    if (headerCheck.kind === 'oversized-header' || headerCheck.kind === 'incomplete-header') {
      state.buffer = Buffer.alloc(0);
      state.lastFraming = 'content-length';
      return {
        raw: '',
        framing: 'content-length',
        parseError: 'Incomplete or oversized Content-Length header.',
      };
    }

    if (headerCheck.kind === 'header') {
      const { delimiter } = headerCheck;
      const headerText = state.buffer.subarray(0, delimiter.index).toString('latin1');
      const contentLength = parseContentLengthHeader(headerText);
      const bodyStart = delimiter.index + delimiter.length;

      if (contentLength === null) {
        state.buffer = resyncAfterInvalidContentLength(state.buffer.subarray(bodyStart));
        state.lastFraming = 'content-length';
        return {
          raw: '',
          framing: 'content-length',
          parseError: 'Missing or invalid Content-Length header.',
        };
      }

      if (contentLength > MAX_MESSAGE_BYTES) {
        const remainingAfterHeader = state.buffer.subarray(bodyStart);
        if (remainingAfterHeader.length >= contentLength) {
          state.buffer = remainingAfterHeader.subarray(contentLength);
        } else {
          state.discardBytes = isEof ? 0 : contentLength - remainingAfterHeader.length;
          state.buffer = Buffer.alloc(0);
        }
        state.lastFraming = 'content-length';
        return {
          raw: '',
          framing: 'content-length',
          parseError: `Content-Length ${contentLength} exceeds maximum allowed size.`,
        };
      }

      if (state.buffer.length < bodyStart + contentLength) {
        if (isEof) {
          state.buffer = Buffer.alloc(0);
          state.lastFraming = 'content-length';
          return {
            raw: '',
            framing: 'content-length',
            parseError: 'Unexpected EOF before full Content-Length body arrived.',
          };
        }
        return null;
      }

      const bodyBuf = state.buffer.subarray(bodyStart, bodyStart + contentLength);
      state.buffer = state.buffer.subarray(bodyStart + contentLength);
      state.lastFraming = 'content-length';
      return {
        raw: bodyBuf.toString('utf8'),
        framing: 'content-length',
      };
    }

    // Fallback for malformed or primitive non-object line input: consume one line.
    const newlineIdx = state.buffer.indexOf(0x0a);
    if (newlineIdx === -1 && !isEof) {
      if (state.buffer.length > MAX_HEADER_BYTES) {
        state.buffer = Buffer.alloc(0);
        state.discardUntilNewline = true;
        return {
          raw: '',
          framing: state.lastFraming,
          parseError: 'Malformed input stream.',
        };
      }
      return null;
    }

    const endIdx = newlineIdx === -1 ? state.buffer.length : newlineIdx;
    const raw = state.buffer.subarray(0, endIdx).toString('utf8').replace(/\r$/, '');
    state.buffer = newlineIdx === -1 ? Buffer.alloc(0) : state.buffer.subarray(newlineIdx + 1);
    return {
      raw,
      framing: state.lastFraming,
    };
  }
}

/**
 * Starts the strictly read-only ctxshield MCP JSON-RPC 2.0 stdio server.
 * Supports both NDJSON and Content-Length framing and never writes non-protocol logs to stdout.
 */
export function startMcpServer(options: McpServerOptions = {}): McpServerHandle {
  const input: McpInputStream = options.input ?? process.stdin;
  const output: McpOutputStream = options.output ?? process.stdout;
  const handler = createMcpRequestHandler(
    options.defaultDirectory !== undefined
      ? { defaultDirectory: options.defaultDirectory }
      : {},
  );

  const parserState: ParserState = {
    buffer: Buffer.alloc(0),
    lastFraming: options.defaultFraming ?? 'ndjson',
    discardUntilNewline: false,
    discardBytes: 0,
  };

  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  let resolveDone: (() => void) | undefined;
  let abortActiveWrite: (() => void) | undefined;

  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const writeFrame = (text: string): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        abortActiveWrite = undefined;
        output.off('drain', settle);
        output.off('error', settle);
        output.off('close', settle);
        resolve();
      };

      try {
        const ok = output.write(text, 'utf8');
        if (ok || closed) {
          settle();
          return;
        }
        abortActiveWrite = settle;
        output.once('drain', settle);
        output.once('error', settle);
        output.once('close', settle);
      } catch {
        settle();
      }
    });
  };

  const processFrame = async (frame: ParsedFrame): Promise<void> => {
    if (closed) {
      return;
    }

    if (frame.parseError !== undefined) {
      const errResp = makeErrorResponse(
        null,
        JSON_RPC_ERROR_CODES.PARSE_ERROR,
        `Parse error: ${frame.parseError}`,
      );
      await writeFrame(encodeMcpMessage(errResp, frame.framing));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const errResp = makeErrorResponse(
        null,
        JSON_RPC_ERROR_CODES.PARSE_ERROR,
        `Parse error: ${detail}`,
      );
      await writeFrame(encodeMcpMessage(errResp, frame.framing));
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        const errResp = makeErrorResponse(
          null,
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          'Invalid Request: empty JSON-RPC batch.',
        );
        await writeFrame(encodeMcpMessage(errResp, frame.framing));
        return;
      }

      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (closed) {
          return;
        }
        const resp = await handler(item);
        if (resp !== null) {
          responses.push(resp);
        }
      }

      if (responses.length > 0) {
        await writeFrame(encodeMcpMessage(responses, frame.framing));
      }
      return;
    }

    const response = await handler(parsed);
    if (response !== null) {
      await writeFrame(encodeMcpMessage(response, frame.framing));
    }
  };

  const drainBuffer = (isEof: boolean): void => {
    let frame: ParsedFrame | null;
    while ((frame = extractNextFrame(parserState, isEof)) !== null) {
      const captured = frame;
      queue = queue.then(() => processFrame(captured)).catch(() => {
        // Guard promise chain against unexpected transport errors
      });
    }
  };

  const onData = (chunk: Uint8Array | string): void => {
    if (closed) {
      return;
    }
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    parserState.buffer =
      parserState.buffer.length === 0 ? buf : Buffer.concat([parserState.buffer, buf]);
    drainBuffer(false);
  };

  const cleanupListeners = (): void => {
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('error', onInputError);
    output.off('error', onOutputError);
  };

  const finish = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    cleanupListeners();
    abortActiveWrite?.();
    if (typeof input.pause === 'function') {
      input.pause();
    }
    resolveDone?.();
  };

  const onEnd = (): void => {
    drainBuffer(true);
    void queue.finally(() => {
      finish();
    });
  };

  const onInputError = (): void => {
    finish();
  };

  const onOutputError = (): void => {
    finish();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onInputError);
  output.on('error', onOutputError);

  if (typeof input.resume === 'function') {
    input.resume();
  }

  return {
    close: finish,
    done,
  };
}
