# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Security Design Principles

- `ctxshield` operates **100% locally** and makes **zero outbound network requests**.
- Detected secret matches are **always masked** before being returned in programmatic reports or rendered in `pretty`, `json`, `markdown`, or `sarif` outputs.
- Repository traversal skips `.git` and does not follow symbolic links to prevent directory-escape or loop issues.
- `ctxshield fix` defaults to dry-run mode and rejects target paths outside the repository root.

## Reporting a Vulnerability

If you discover a security vulnerability (such as secret plaintext leakage in a reporter, path traversal in `fix`, or a ReDoS regex issue), please **do not open a public issue** with exploit details.

Instead, report it privately via **GitHub Security Advisories** on the `yingkangning46-oss/ctxshield` repository (`Security -> Advisories -> Report a vulnerability`). Please include reproduction steps and the affected version. We aim to acknowledge reports within 72 hours.
