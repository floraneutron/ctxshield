import path from 'node:path';
import type { Finding, WalkedFile } from '../types.js';

export interface SensitiveFileClassification {
  isSensitive: boolean;
  reason?: string;
  ignoreSuggestion?: string;
}

export type SecretKind = 'token' | 'private-key' | 'connection-string' | 'npmrc';

interface SecretPatternRule {
  id: string;
  label: string;
  regex: RegExp;
  kind: SecretKind;
}

const SAFE_ENV_SUFFIXES = [
  '.example',
  '.sample',
  '.template',
  '.defaults',
  '.dist',
  '.schema',
];

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.db3',
  '.dump',
]);

const SENSITIVE_EXACT_NAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'service-account.json',
  'serviceaccountkey.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  '.netrc',
  '.pypirc',
  '.dockercfg',
  '.htpasswd',
  'kubeconfig',
  'terraform.tfvars',
  'terraform.tfstate',
  'terraform.tfstate.backup',
  'master.key',
  'credentials.yml.enc',
]);

const SQL_DUMP_NAME_HINT = /(?:dump|backup|export|prod|production|snapshot|users|secrets|private)/i;
const PLACEHOLDER_TOKENS = [
  'example',
  'placeholder',
  'your_',
  'your-',
  'dummy',
  'changeme',
  'replace_me',
  'replaceme',
  'insert_',
  'sample_',
  'fake_key',
  'test_key',
  'redacted',
  'xxxx',
  '00000000',
  '12345678',
  'abcdefgh',
];

const LOCAL_DB_PASSWORDS = new Set([
  'password',
  'passwd',
  'pass',
  'secret',
  'postgres',
  'mysql',
  'root',
  'admin',
  'changeme',
  'test',
  'dev',
  'local',
  '123456',
  '12345678',
  'example',
]);

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', 'example.com', 'db', 'postgres', 'mysql', 'redis', 'mongo']);

const SECRET_PATTERNS: readonly SecretPatternRule[] = [
  {
    id: 'private-key',
    label: 'Private key header',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    kind: 'private-key',
  },
  {
    id: 'anthropic-key',
    label: 'Anthropic API key',
    regex: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
    kind: 'token',
  },
  {
    id: 'openai-key',
    label: 'OpenAI API key',
    regex: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    kind: 'token',
  },
  {
    id: 'github-classic-pat',
    label: 'GitHub token',
    regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
    kind: 'token',
  },
  {
    id: 'github-fine-grained-pat',
    label: 'GitHub fine-grained token',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    kind: 'token',
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key ID',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    kind: 'token',
  },
  {
    id: 'google-api-key',
    label: 'Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    kind: 'token',
  },
  {
    id: 'stripe-live-key',
    label: 'Stripe live secret key',
    regex: /\bsk_live_[0-9A-Za-z]{24,}\b/g,
    kind: 'token',
  },
  {
    id: 'slack-token',
    label: 'Slack token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    kind: 'token',
  },
  {
    id: 'npm-token',
    label: 'npm access token',
    regex: /\bnpm_[A-Za-z0-9]{36}\b/g,
    kind: 'token',
  },
  {
    id: 'npmrc-auth-token',
    label: 'npmrc auth token',
    regex: /(?::|\b)_authToken=(?!\$\{)["']?[A-Za-z0-9._~+/=-]{12,}["']?/g,
    kind: 'npmrc',
  },
  {
    id: 'db-connection-string',
    label: 'Database connection string with credentials',
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/'"]+:[^@\s/'"]{6,}@[^\s/'"]+/g,
    kind: 'connection-string',
  },
];

function hasExampleMarker(nameLower: string): boolean {
  return (
    nameLower.includes('.example') ||
    nameLower.includes('.sample') ||
    nameLower.includes('.template')
  );
}

/**
 * Identifies high-risk sensitive files by name/extension while excluding safe templates.
 */
export function classifySensitiveFile(relPath: string, bytes = 0): SensitiveFileClassification {
  const baseName = path.posix.basename(relPath);
  const lower = baseName.toLowerCase();

  if (lower === '.env' || lower.startsWith('.env.')) {
    const isSafeTemplate = SAFE_ENV_SUFFIXES.some((suffix) => lower.endsWith(suffix));
    if (isSafeTemplate) {
      return { isSensitive: false };
    }
    return {
      isSensitive: true,
      reason: 'Environment file containing local secrets or runtime credentials',
      ignoreSuggestion: lower === '.env' ? '.env' : '.env.*',
    };
  }

  if (hasExampleMarker(lower) || lower.endsWith('.pub')) {
    return { isSensitive: false };
  }

  if (SENSITIVE_EXACT_NAMES.has(lower)) {
    return {
      isSensitive: true,
      reason: `Sensitive credential or private key file (${baseName})`,
      ignoreSuggestion: baseName,
    };
  }

  const ext = path.posix.extname(lower);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return {
      isSensitive: true,
      reason: `Private key, certificate, or local database file (${ext})`,
      ignoreSuggestion: `*${ext}`,
    };
  }

  if (ext === '.sql') {
    const normalized = relPath.toLowerCase();
    const isMigration = normalized.includes('migration') || lower === 'schema.sql' || lower === 'init.sql';
    if (!isMigration && (SQL_DUMP_NAME_HINT.test(lower) || bytes >= 100 * 1024)) {
      return {
        isSensitive: true,
        reason: 'SQL data dump or backup that may contain production or user records',
        ignoreSuggestion: relPath,
      };
    }
  }

  return { isSensitive: false };
}

/**
 * Masks any detected secret so plaintext credentials are never printed in any reporter.
 */
export function maskSecret(raw: string, kind: SecretKind = 'token'): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '****';
  }

  if (kind === 'private-key' || trimmed.startsWith('-----BEGIN')) {
    const header = trimmed.slice(0, Math.min(trimmed.length, 36));
    return `${header} [REDACTED]`;
  }

  if (kind === 'connection-string' || trimmed.includes('://')) {
    const schemeIdx = trimmed.indexOf('://');
    const atIdx = trimmed.indexOf('@', schemeIdx + 3);
    if (schemeIdx > 0 && atIdx > schemeIdx + 3) {
      const scheme = trimmed.slice(0, schemeIdx + 3);
      const hostPart = trimmed.slice(atIdx + 1).split(/[?#]/)[0] ?? '';
      return `${scheme}***:***@${hostPart}`;
    }
  }

  if (kind === 'npmrc' || trimmed.startsWith(':_authToken=') || trimmed.startsWith('_authToken=')) {
    const match = /^(:?_authToken=)(.*)$/.exec(trimmed);
    if (match) {
      const prefix = match[1] ?? ':_authToken=';
      const value = (match[2] ?? '').replace(/^["']|["']$/g, '');
      return `${prefix}${maskOpaqueToken(value)}`;
    }
    return maskOpaqueToken(trimmed.replace(/^["']|["']$/g, ''));
  }

  return maskOpaqueToken(trimmed);
}

function maskOpaqueToken(value: string): string {
  const len = value.length;
  if (len <= 8) {
    return '****';
  }
  if (len <= 16) {
    return `${value.slice(0, 3)}...****...${value.slice(-2)}`;
  }
  const prefixLen = Math.max(3, Math.min(6, Math.floor(len * 0.2)));
  const suffixLen = 3;
  return `${value.slice(0, prefixLen)}...****...${value.slice(-suffixLen)}`;
}

function isRepeatedCharacterPayload(raw: string): boolean {
  // Strip common prefixes before checking character diversity.
  const body = raw
    .replace(/^(?:sk-ant-(?:api\d{2}-)?|sk-(?:proj-|svcacct-|admin-)?|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|sk_live_|xox[baprs]-|npm_|:?_authToken=["']?)/, '')
    .replace(/[-_"']/g, '');
  if (body.length < 8) {
    return true;
  }
  const uniqueChars = new Set(body.toLowerCase()).size;
  return uniqueChars <= 2;
}

function isPlaceholderSecret(raw: string, kind: SecretPatternRule['kind']): boolean {
  if (kind === 'private-key') {
    return false;
  }

  const lower = raw.toLowerCase();

  if (kind === 'connection-string') {
    const match = /^[a-z0-9+]+:\/\/([^:@\s]+):([^@\s]+)@([^:/\s]+)/i.exec(raw);
    if (!match) {
      return true;
    }
    const password = (match[2] ?? '').toLowerCase();
    const host = (match[3] ?? '').toLowerCase();
    if (
      password.includes('<') ||
      password.includes('${') ||
      LOCAL_DB_PASSWORDS.has(password) ||
      LOCAL_DB_HOSTS.has(host)
    ) {
      return true;
    }
    return false;
  }

  for (const marker of PLACEHOLDER_TOKENS) {
    if (lower.includes(marker)) {
      return true;
    }
  }

  if (isRepeatedCharacterPayload(raw)) {
    return true;
  }

  return false;
}

function maskLinePreview(line: string): string {
  let masked = line;
  for (const rule of SECRET_PATTERNS) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    masked = masked.replace(regex, (match) => maskSecret(match, rule.kind));
  }
  const trimmed = masked.trim();
  if (trimmed.length <= 96) {
    return trimmed;
  }
  return `${trimmed.slice(0, 93)}...`;
}

export interface SecretScanResult {
  findings: Finding[];
  sensitiveFiles: string[];
}

/**
 * Scans walked files for exposed sensitive files and high-confidence secrets.
 */
export function scanSecrets(files: readonly WalkedFile[]): SecretScanResult {
  const findings: Finding[] = [];
  const sensitiveFiles: string[] = [];

  for (const file of files) {
    const classification = classifySensitiveFile(file.relPath, file.bytes);

    if (classification.isSensitive) {
      sensitiveFiles.push(file.relPath);

      if (!file.ignoredByAi && !file.ignoredByGit) {
        findings.push({
          ruleId: 'CS001',
          category: 'secrets',
          severity: 'error',
          file: file.relPath,
          message: `Sensitive file is exposed to both Git and AI agents: ${classification.reason}`,
          suggestion: `Add "${classification.ignoreSuggestion ?? file.relPath}" to .gitignore and run \`ctxshield fix --write\`.`,
        });
      } else if (!file.ignoredByAi && file.ignoredByGit) {
        findings.push({
          ruleId: 'CS002',
          category: 'secrets',
          severity: 'warn',
          file: file.relPath,
          message: `Sensitive file is in .gitignore but still visible to AI agents: ${classification.reason}`,
          suggestion: `Run \`ctxshield fix --write\` to exclude "${classification.ignoreSuggestion ?? file.relPath}" in AI ignore files.`,
        });
      }
    }

    // Content secret scanning only applies to AI-visible text files.
    if (file.ignoredByAi || file.ignoredByGit || file.isBinary || !file.text) {
      continue;
    }

    const lines = file.text.split(/\r?\n/);
    let fileSecretHits = 0;

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx] ?? '';
      if (line.length === 0 || line.length > 4096) {
        // Avoid catastrophic scans on huge minified single-line bundles, unless a private key header appears.
        if (!line.includes('PRIVATE KEY')) {
          continue;
        }
      }

      const matchedRanges: Array<{ start: number; end: number }> = [];

      for (const rule of SECRET_PATTERNS) {
        const regex = new RegExp(rule.regex.source, rule.regex.flags);
        let match: RegExpExecArray | null;

        while ((match = regex.exec(line)) !== null) {
          const rawMatch = match[0];
          const start = match.index;
          const end = start + rawMatch.length;

          // Avoid duplicate findings for overlapping patterns on the same substring.
          const overlaps = matchedRanges.some((r) => start < r.end && end > r.start);
          if (overlaps) {
            continue;
          }

          if (isPlaceholderSecret(rawMatch, rule.kind)) {
            continue;
          }

          matchedRanges.push({ start, end });
          fileSecretHits += 1;

          const maskedToken = maskSecret(rawMatch, rule.kind);
          const preview = maskLinePreview(line);

          findings.push({
            ruleId: 'CS003',
            category: 'secrets',
            severity: 'error',
            file: file.relPath,
            line: lineIdx + 1,
            column: start + 1,
            message: `Potential ${rule.label} detected (${maskedToken}).`,
            snippet: preview,
            suggestion:
              'Remove the credential from this file, rotate the exposed secret, and store secrets in ignored environment files or a secret manager.',
          });

          // Cap findings per file so a single leaked fixture does not flood the report.
          if (fileSecretHits >= 20) {
            break;
          }
        }

        if (fileSecretHits >= 20) {
          break;
        }
      }

      if (fileSecretHits >= 20) {
        break;
      }
    }
  }

  return { findings, sensitiveFiles };
}
