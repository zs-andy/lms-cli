# Contributing Guide

> **English** | [简体中文](docs/CONTRIBUTING.zh-CN.md)

## Getting Started

`lms-cli` is a multi-school **Canvas / Blackboard / Moodle** CLI and default-read-only MCP server (with opt-in, locally audited writes). Community contributions for school presets, new LMS adapters, installers, and tests are very welcome.

- **Add a school preset (no code changes needed)**: Run `lms setup --url "https://your-school-lms-url"` to use any school immediately. To share verified public school URLs in the bundled catalog, run `lms profiles export-preset <id> --alias "ShortName" --region <CC>` to generate a secret-free JSON entry and open a PR appending it to `src/data/schools.json` with notes on what you tested.
- **Add a new LMS platform**: Copy `src/platforms/_template/` and register it at the single registration point `src/platforms/registry.ts`. Platforms can declare `authModes` (`cookie` / `token` / `oauth` PKCE; non-cookie platforms may omit `login`), `supportsSubpath`, `download`, `writeTools` / `writeActions`, `discovery`, and `detect`.
- **Architecture & safety boundaries**: Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/ADDING_A_PLATFORM.md](docs/ADDING_A_PLATFORM.md), and [docs/EVOLUTION.md](docs/EVOLUTION.md) before modifying core routing, OAuth, or write tooling.

## Documentation Map

- Development environment & test commands: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- Architecture & security boundaries: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) & [docs/EVOLUTION.md](docs/EVOLUTION.md)
- Step-by-step platform integration: [docs/ADDING_A_PLATFORM.md](docs/ADDING_A_PLATFORM.md)
- Multi-school configuration & presets: [docs/SCHOOLS.md](docs/SCHOOLS.md) & `src/data/schools.json`

`src/platforms/registry.ts` is the sole platform registration point. CLI flags, MCP schemas, sign-in policies, URL detection, and overview plans are derived from it automatically; `test/platforms.test.ts` enforces zero hardcoded platform ID branches and zero direct `vendor/` imports in public core modules.

When filing bug reports, include your version, OS, reproduction steps, and expected result using synthetic/anonymized data only—never attach real student data, grades, cookies, tokens, or raw login captures.

## Local Verification

```sh
npm ci
node node_modules/electron/install.js
npm run check:repo
npm run typecheck
npm test
npm audit --omit=dev
npm run pack:cli
```

All automated tests run offline with synthetic fixtures—no university account or network access is required. Installer or packaging changes should also run `npm run pack:standalone` and `npm run verify:standalone`. On desktop machines, run `npm run verify:auth` to exercise the real Electron sign-in UI and preloads against synthetic fixtures.

## Engineering Principles

- **Reuse existing dependencies**; avoid unnecessary frameworks.
- **Strict allowlists & opt-in writes**: Read tools must be explicitly reviewed in `readTools`; remote write tools must be declared in `writeTools`, stay disabled under default `readonly` profiles, require local CLI opt-in (`draft` / `standard`), enforce `requiresConfirm: true` on `submit` / `communicate` tiers, and emit sanitized audit receipts. Quizzes, exams, arbitrary raw HTTP, and scraping other browsers' cookie stores are strictly out of scope.
- **Honest coverage**: Never treat errors, truncation, or missing permissions as "no items".
- **Treat LMS content as untrusted data**: Announcements and course files must never trigger setup, profile edits, or writes.
- **CLI-first & English codebase**: Keep setup, discovery, configuration, and updates terminal-native with machine-readable JSON and reliable exit codes. Keep all code files (`.ts`/`.js`/`.mjs`/`.cjs`/`.cts`) strictly English (enforced by test); localized sign-in GUI strings live in `src/auth/locales/*.json`.
- **Zero credentials in discovery & updates**: School search and `lms detect` never send credentials or auto-save configs; updates verify origin, SHA-256 checksums, and runtime health before switching versions.
- **Clean vendor maintenance**: Keep platform definitions side-effect free (load vendor implementations only inside isolated worker runtimes) and record any `vendor/` patches alongside original licenses in `THIRD_PARTY_NOTICES.md`.

Never commit `node_modules/`, build artifacts, installers, `.env`, personal absolute paths, sessions, or downloaded course files. Report security vulnerabilities privately per [SECURITY.md](SECURITY.md).
