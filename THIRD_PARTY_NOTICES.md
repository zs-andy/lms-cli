# Reused open-source components

This application is not affiliated with Instructure, Anthology, OpenAI or any institution, including PolyU.

## Names and brand assets

The neutral lms-cli book/terminal icon (`assets/lms-icon.svg` and its rendered PNG copies) is an original project asset under the MIT license. Version 0.3.0 no longer distributes the PolyU emblem as its app/plugin icon. School names, including the optional PolyU preset, and the Canvas, Blackboard and Codex names remain the property of their respective rights holders. Their mention does not imply sponsorship, approval or permission to reuse third-party marks. Historical releases retain their original notices.

## Vendored LMS connectors (MIT)

- [xmike04/canvas-student-mcp](https://github.com/xmike04/canvas-student-mcp), v1.3.3, commit `d35bb973c82604f6f16414709b926b892a42558f`. Original license: `vendor/canvas/LICENSE`.
- [felipedias-ie/blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp), v0.6.0, commit `73fb032e14d3fecce396a5a0bf59404ca62dbe29`. Original license: `vendor/blackboard/LICENSE`.
- First-party minimal read-only Moodle MCP connector (`vendor/moodle/`, MIT). License: `vendor/moodle/LICENSE`.

Sources are pinned in `vendor/`, compiled with the application, and not fetched from a moving branch at runtime. These are community connectors, not institution-certified integrations or a claim of universal maturity. Canvas uses its REST endpoints. Blackboard uses Learn Ultra's internal endpoints, which may change without notice. Moodle uses strictly allowlisted read-only Moodle Web Service REST endpoints (token mode) or authenticated Moodle AJAX services (cookie session mode).

Local patches inherited from the earlier deployment: HTTPS / URL-credential rejection, Canvas same-origin pagination and credential isolation on download redirects, HTTP timeouts, bounded Blackboard redirects, explicit read-only environment override, configurable Canvas Keychain service.

Additional patches in this distribution: longer Canvas announcement bodies with update timestamps/source links; preservation of Canvas login User-Agent; chunked Canvas calendar contexts (no silent ten-course cutoff); Blackboard announcement IDs/course source links, bounded-coverage notices, and Zod v4 schema compatibility (`z.record` key type); explicit ISO/UTC timestamps. Both Canvas and Blackboard include safe local original-file downloads (`canvas_download_file` and `bb_download_file`) with streaming validation, off-origin redirect credential isolation, and atomic no-replace publication; Canvas also adds explicit authentication for same-origin downloads and bounded module/page file discovery when the Files listing is forbidden. All other endpoint mappings, pagination helpers, parsers and LMS tools are reused. The adapter redirects credential loading/persistence to our cross-platform vault and uses a reviewed read-only tool allowlist. Upstream browser-import/login and raw/write tools are never exposed by the LMS CLI.

The Blackboard connector also discovers files embedded in assignment instructions. It resolves same-origin file links for the content, read and download tools and checks cached file contents before reuse.

Blackboard announcement listings expose same-origin attachment references for the text reader. The course file listing reports partial directory and attachment queries.

Both vendored connectors additionally use descriptor-based/atomic local file reads and writes, linear non-regex HTML/XML stripping for plain-text extraction, and safe Markdown table pipe escaping.

## Other dependencies

The official Model Context Protocol TypeScript SDK supplies client/server transports and schemas. Electron and electron-builder supply the authorization app and installers. `@napi-rs/keyring` / keyring-rs supply system credential storage. Commander supplies CLI parsing, Ajv schema validation, Zod data validation, proper-lockfile local write coordination, tough-cookie cookie jars, unpdf document extraction, and ical-generator standards-based calendar serialization.

Exact versions and transitive packages are recorded in `package-lock.json`. Their respective licenses are included by their packages. Electron binaries include Chromium and its notices. Preserve these files when redistributing installers or npm packages.
