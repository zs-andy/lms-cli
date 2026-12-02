# Privacy Notice

> **English** | [简体中文](docs/PRIVACY.zh-CN.md)

Scope: current source release (multi-platform Canvas, Blackboard, and Moodle CLI/MCP, opt-in audited writes, and experimental sign-in helpers). Last updated: 2026-12-02.

## How Data Flows

`lms-cli` runs entirely on your own machine. There is no developer-hosted relay, cloud sync, or telemetry backend.

- **Interactive sign-in**: When browser authentication is required, the isolated sign-in window opens the HTTPS school URL you confirmed and your institution's identity provider directly. Verify the URL before entering credentials or MFA. By default, only reviewed platform session cookies verified by a read-only identity probe are kept locally; passwords and IdP cookies are never returned to CLI/MCP tool outputs or AI prompts. Enabling **Remember Password** allows this app's per-profile, per-platform isolated Chromium partition to retain the school's login cookies so institutional "remember this device" choices work as expected.
- **Experimental login helpers (opt-in, off by default)**: **Remember Password** and **Auto Sign-In** capture credentials only on real user submissions over HTTPS and encrypt them locally only after successful platform identity verification. Autofill strictly matches the same profile, platform, HTTPS page, recorded HTTPS form action, and field identities (no URL query state is saved). Auto-submit includes a 2-second cancellation window; manual edits or disabling auto-login stop further automation. Passwords and optional TOTP seeds stay strictly local and never enter UI state payloads, CLI/MCP outputs, or model prompts. CAPTCHA, push approvals, and device-compliance checks remain user-driven.
- **Token & OAuth 2.0 PKCE modes**: Where institution policy allows, personal API tokens (`lms auth token --stdin`) and RFC 7636 OAuth 2.0 PKCE credentials (`lms auth oauth`, bound strictly to a `127.0.0.1` loopback callback) are verified in a read-only worker and stored encrypted locally, never in chat prompts.
- **Queries & AI clients**: Local platform workers request data directly from your school's HTTPS endpoints. When invoked from an AI client (Codex, Claude Code, Cursor, Claude Desktop, or another harness), tool outputs—such as course lists, announcements, feedback, or extracted file text—are passed to your chosen client/model provider. Running structured CLI commands directly invokes no model provider. Review your chosen AI provider's privacy and retention policies separately.
- **Opt-in remote writes**: Every profile defaults to strictly `readonly`. Remote file uploads, drafts, assignment submissions, and discussion replies are sent to your LMS only after explicit local CLI opt-in (`lms profiles writes <id> --mode draft|standard --yes`) and explicit confirmation (`--confirm` / `confirm: true`) for submissions or replies.
- **Downloads & CDNs**: Reading or saving attachments may fetch from file URLs or CDN hosts provided by your school (cross-origin redirects strip LMS credentials automatically). Your institution, IdP, model provider, and software download hosts maintain their own standard access logs.

## School Discovery, Installation & Updates

- **School search & URL detection**: Online search sends only your query term to the public Canvas school directory, and `lms detect` probes public URLs with zero credentials and no profile access. Never enter passwords or personal data into search queries; pass `--offline` for completely offline local catalog lookups.
- **Update checks**: Interactive CLI runs and the first MCP profile read check the official GitHub Releases page (`github.com`), falling back to the public GitHub Releases API only if needed, using a generic User-Agent with zero school, account, course, or credential data. Set `LMS_UPDATE_CHECK=0` to disable automatic checks; `lms update --check` remains available on demand.
- **Installers & client setup**: Installers and confirmed `lms update` upgrades download verified archives and `SHA256SUMS.txt` from GitHub Releases. `lms connect` writes or safely merges local client configurations containing only launcher and state directory paths—never credentials. Neither installation nor updates schedule background jobs or calendar subscriptions.

## What Is Stored Locally

- **Plaintext configuration**: Profile IDs, labels, platform URLs, timezones, and write policy mode (`profiles.json`), plus your chosen sign-in window UI language (`ui-prefs.json`). Do not put secrets or unnecessary personal details into profile IDs or labels.
- **Sanitized local write audit log (`audit.jsonl`)**: Records timestamps, target IDs, uploaded file SHA-256 hashes, and dry-run/result status only—never credentials, submission bodies, or reply text—and automatically compacts when it grows past its size bound.
- **Encrypted credentials**: Sessions (cookies, API tokens, or OAuth tokens), plus opt-in remembered passwords, login options, and TOTP seeds (never generated one-time codes), encrypted with AES-256-GCM. This app never reads passwords or cookies from your other browsers.
- **Encrypted local todos**: Source-backed tasks, quotes, and due-date change history that you choose to save.
- **Plaintext user exports**: Downloaded course files and exported `.ics` calendar files.

Encryption master keys live exclusively in your OS credential manager (macOS Keychain, Windows Credential Manager, or Linux Secret Service) with no plaintext key-file fallback. Encrypted slots are bound via AAD to profile, platform, and configured origin(s) so profiles cannot be swapped. This is not multi-user OS isolation—do not share your OS account. Run `lms doctor` to view your state directory (`LMS_HOME` overrides it; never point `LMS_HOME` at a public or shared folder).

## Cleanup & Signing Out

- Disabling **Remember Password** deletes the stored password and TOTP seed for that platform, turns off auto-login, and clears the app's isolated browser partition without disrupting your active API session.
- `lms --profile <id> auth logout --platform <platform> --yes` deletes local credentials, saved passwords, TOTP seeds, and options for that platform (and clears its browser partition on next launch), without revoking your server-side school session; use your school's sign-out page for full remote logout.
- `lms profiles remove <id> --yes` deletes the saved profile along with its encrypted credentials and local todos.
- Signing out does not delete downloaded course files, exported `.ics` calendars, or chat histories in your AI client. Upgrades and rollbacks preserve all school data.

## Telemetry & Issue Reporting

`lms-cli` contains zero analytics, telemetry, or advertising code. When filing public issues, use synthetic examples only—never attach real credentials, student IDs, grades, or private course materials. For security vulnerabilities, see [SECURITY.md](SECURITY.md).
