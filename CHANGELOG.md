# Changelog

All notable changes to `lms-cli` are documented in this file.
Detailed Chinese release notes for published versions live under `docs/releases/`.

## [Unreleased]

## [1.0.1] - 2026-12-02

See [docs/releases/v1.0.1.md](docs/releases/v1.0.1.md).

### Fixed
- Persisted the sign-in GUI's `EN / 中文` language toggle across launches in `$LMS_HOME/ui-prefs.json` (respecting `LMS_LOCALE` override and OS locale auto-detection).
- Internationalized Codex plugin metadata (`plugins/lms-cli/.codex-plugin/plugin.json` and `plugins/lms-cli/skills/lms-query/agents/openai.yaml`) to English with full Canvas / Blackboard / Moodle coverage.
- Translated root `PRIVACY.md` and `CONTRIBUTING.md` to English while keeping synchronized Chinese editions under `docs/PRIVACY.zh-CN.md` and `docs/CONTRIBUTING.zh-CN.md`.
- Cleaned up stale `README.md` platform bullet and `0.4.7` manifest command examples.

## [1.0.0] - 2026-12-02

See [docs/releases/v1.0.0.md](docs/releases/v1.0.0.md).

### Added
- **Multi-platform extensibility & Moodle adapter**:
  - Added full Moodle LMS integration (Web Service token + authenticated AJAX cookie, clean HTTPS subpath deployments such as `/moodle`, custom `$CFG->sessioncookie` `MoodleSession*` prefix support, original file downloads, and opt-in draft/submit/reply).
  - Opened declarative `PlatformDefinition` contracts (`authModes`, OAuth 2.0 PKCE + silent single-flight refresh, optional `login` for pure-OAuth/token platforms, `supportsSubpath`, `download`, `writeTools`/`writeActions`, `discovery`, `detect`) with zero hardcoded platform routing in core modules.
  - Added data-driven school catalog (`src/data/schools.json` + local `$LMS_HOME/schools.json`) and zero-to-one onboarding (`lms detect`, `lms setup --url`, `lms profiles attach --url`, `lms profiles remove`, `lms profiles export-preset`, MCP `lms_school_detect` and `lms_profile_attach`) with single-lock atomic Vault migration.
- **Safe original file downloads across Canvas, Blackboard & Moodle**:
  - Unified `lms download` / `lms_download_file` across all three platforms with byte caps, HTML/PDF magic verification, CDN credential stripping, atomic no-replace publication, Canvas 403 module/page fallback, and Blackboard announcement & assignment-instruction file extraction.
- **Default-read-only, opt-in tiered audited writes**:
  - Added per-profile and per-platform write posture (`readonly` default / `draft` / `standard` via `lms profiles writes`), `--dry-run` SHA-256 preflight, mandatory `--confirm` / `confirm: true` for submissions and discussion replies, bounded atomic local audit log (`$LMS_HOME/audit.jsonl`), and 3-tier worker defense-in-depth across Canvas, Moodle, and Blackboard. Quizzes, exams, and raw HTTP remain permanently disabled.
- **CLI-first / harness-agnostic workflow & multi-client setup**:
  - Added `lms capabilities --compact`, `lms guide --mode cli|mcp|full`, `lms status`, single-process `lms batch`, cross-platform `lms query` + hidden shortcuts (`courses`, `announcements`, `assignments`, `grades`, `calendar`, `todo`, `files`), global `--compact`, `lms items upsert --json|--stdin` / `status` / `remove`, and multi-client `lms connect codex|claude|cursor|mcp` with auto-detection.
  - Modularized `src/cli.ts` into domain modules under `src/cli/`.
- **Bilingual sign-in GUI & opt-in background reauthorization**:
  - Added OS-locale auto-detected English / Simplified Chinese (`en` / `zh-Hans`) Electron sign-in GUI with live `EN / 中文` toggle (`src/auth/locales/`), while enforcing an English-only codebase.
  - Added opt-in background reauthorization (`LMS_AUTH_BACKGROUND=1`).
- **Packaging, CI & Community Automation**:
  - Added Homebrew, Scoop, and Winget package manifest generation (`scripts/generate-package-manifests.mjs`).
  - Added `scripts/check-repo.mjs` (version sync, plugin `SKILL.md` parity, school catalog schema, and Markdown link verification), `scripts/bump-version.mjs`, CodeQL security workflow, automated tag-to-draft release workflow, bilingual READMEs, and community templates.

### Fixed
- Blackboard reads files linked from course announcements and assignment instructions (including full school URLs) and reports incomplete directory/attachment listings explicitly.
- Long-lived MCP sessions silently refresh expiring OAuth tokens via single-flight deduplication and Vault generation rotation without opening an unintended cookie browser window.
- Cached compiled Ajv validators in `Backend` (`WeakMap`) and bounded `audit.jsonl` growth with atomic compaction.

### Security
- Resolved all CodeQL static-analysis findings (TOCTOU single-handle file I/O, parsed-URL redirect checks, Canvas step-2 upload SSRF guard, ReDoS-safe sanitization, inline script JSON escaping).
- Upgraded production dependencies (`@modelcontextprotocol/sdk@1.32.2`, `electron@45.5.0`, `zod@4.6.7`, `tar@8.0.5`, `commander@15.1.0`, `tough-cookie@6.1.0`, `unpdf@2.2.3`, `cross-spawn@7.1.2`) to resolve all `npm audit --omit=dev` advisories (0 vulnerabilities).

## [0.4.7] - 2026-10-04

See [docs/releases/v0.4.7.md](docs/releases/v0.4.7.md).

- Added HTTP `Range` resumable downloads with retries in `lms update`.
- Upgraded `install.sh` to stall-based curl limits (`-C -`, up to 5 attempts) instead of fixed 180s timeout.
- Updated `install.ps1` to resolve the latest stable tag via GitHub redirect headers before falling back to the REST API.

## [0.4.6] - 2026-10-04

See [docs/releases/v0.4.6.md](docs/releases/v0.4.6.md).

- Replaced fixed 180s update download timeout with 60s stall detection and 30-minute total budget.

## [0.4.5] - 2026-10-04

See [docs/releases/v0.4.5.md](docs/releases/v0.4.5.md).

- Added single retry for transient GitHub web lookup resets and quota-free latest-tag lookup in `install.sh`.

## [0.4.4] - 2026-10-03

See [docs/releases/v0.4.4.md](docs/releases/v0.4.4.md).

- Switched default update checks from anonymous GitHub REST API to quota-free GitHub release page redirects with REST fallback.

## [0.4.3] - 2026-10-03

See [docs/releases/v0.4.3.md](docs/releases/v0.4.3.md).

- Added Claude Code plugin and repository marketplace (`plugins/lms-cli-claude/` and `.claude-plugin/marketplace.json`).
- Retried MCP session update checks after transient failures.

## [0.4.2] - 2026-09-29

See [docs/releases/v0.4.2.md](docs/releases/v0.4.2.md).

- Split Blackboard to-do requests into bounded 15-day windows and merged deduplicated results.
- Added experimental opt-in remember-password, automatic login, and local TOTP fill in the isolated authorization window.

## [0.4.1] - 2026-09-21

- Added macOS Developer ID signing and Apple notarization pipeline for standalone CLI and authorization app artifacts.

## [0.4.0] - 2026-09-21

- Multi-school CLI setup (`lms setup`), public Canvas school directory discovery, self-contained standalone bundles, and verified atomic self-updater with rollback.

## [0.2.0] - 2026-09-20

- Initial public preview release (PolyU Canvas & Blackboard read-only CLI, MCP server, and Electron authorization helper).
