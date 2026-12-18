# Contributing to ctxshield

Thank you for helping make AI coding repositories cleaner and safer!

## Development Setup

Requirements: **Node.js >= 20** and **npm**.

```bash
git clone https://github.com/yingkangning46-oss/ctxshield.git
cd ctxshield
npm install
npm run typecheck
npm test
npm run build
npm run scan:self
```

## Ways to Contribute

- **New secret or sensitive-file rules**: Add patterns in `src/scanner/secrets.ts` along with placeholder-exclusion checks and unit tests in `tests/scanner.test.ts`.
- **New tech-stack ignore presets**: Update `detectTechStacks` and `STACK_RULES` in `src/fixer/ignore-fixer.ts` with tests in `tests/fixer.test.ts`.
- **Context-rot accuracy improvements**: Refine path/script extraction in `src/scanner/context-rot.ts` with regression cases in `tests/context-rot.test.ts`.
- **False-positive / edge-case bug reports**: Open an issue with a minimal reproduction fixture.

## Pull Request Guidelines

1. Keep changes focused and maintain strict TypeScript (`npm run typecheck`).
2. Keep runtime dependencies minimal (`ignore` only unless discussed in an issue first).
3. Never commit real credentials or realistic raw secret literals in tests; build synthetic test tokens dynamically at runtime.
4. Ensure `npm run typecheck`, `npm test`, `npm run build`, and `npm run scan:self` all pass.
