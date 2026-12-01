# Roadmap / 开发路线图

本路线图透明展示 `lms-cli` 的演进重点与社区共建方向。完整技术架构设计见 [EVOLUTION.md](EVOLUTION.md)。欢迎在 [Discussions](https://github.com/zs-andy/lms-cli/discussions) 投票讨论，或认领带有 `good first issue` / `help wanted` 标签的 [Issues](https://github.com/zs-andy/lms-cli/issues)。

## Phase 1：多元架构底座、OAuth2 PKCE、多客户端与渐进写能力（已完成核心落地）

- **开源贡献者零硬编码底座**：
  - `PlatformDefinition` 统一声明 `authModes`（`cookie`/`token`/`oauth`）、`oauth`、`supportsSubpath`、`sessionCookiePattern`、`download`（CLI/MCP 参数映射）、`writeTools`、`writeActions`（`upload`/`submit`/`reply`）与 `discovery`（含 `searchOnline` 回调）；核心 CLI/MCP/学校搜索已消除平台分支硬编码。
  - 支持干净的 HTTPS 子路径部署（如 `https://school.edu/moodle`），修复自定义 `MoodleSession*` Cookie 前缀匹配。
  - 数据化学校目录 [src/data/schools.json](../src/data/schools.json) + 本地自定义目录（`$LMS_HOME/schools.json` / `LMS_SCHOOLS_FILE`），CI 自动校验 schema。
- **OAuth 2.0 PKCE 通用授权通道**：
  - 支持 RFC 7636 PKCE S256 + `127.0.0.1` 临时环回回调（`lms auth oauth`）与自动刷新，为 Google Classroom 与官方机构 OAuth 租户（含 Canvas Developer Key）铺平道路。
- **多 AI 客户端一键接入**：
  - `lms connect codex | claude [--desktop] | cursor | mcp` 与 `lms setup --client` 支持安全合并配置，不覆盖其他 MCP 服务。
- **默认只读 + 渐进可控写内核**：
  - Profile 级写策略（`readonly` 默认 → `draft` → `standard`），仅能通过本机 CLI `lms profiles writes` 显式开启。
  - 统一 `Backend.write`、`dry-run` 文件 SHA-256 预检、不可逆操作强制确认（`--confirm` / `confirm: true`）与脱敏本地审计回执（`$LMS_HOME/audit.jsonl`）。
  - **Canvas**：3 步文件上传（无凭据外泄至 S3/CDN）、作业提交（文件/文本/URL）与讨论回复。
  - **Moodle**：原文件安全下载、私有草稿区上传、作业草稿保存、正式提交与论坛回复。
  - **Blackboard**：放开已审核文本草稿与文本提交（测验/原始 HTTP 保持禁用），预留二进制附件上传接口契约 [upload-contract.ts](../src/platforms/blackboard/upload-contract.ts)。

## Phase 2：新教学平台适配器与社区实测生态（v0.6.x+）

- **Blackboard 原始附件上传**：基于真实 Learn Ultra HAR 抓包补齐 `bb_upload_attachment`。
- **新教学平台适配器（欢迎社区共建）**：基于 `src/platforms/_template/`、OAuth2 PKCE 通道与 [ADDING_A_PLATFORM.md](ADDING_A_PLATFORM.md) 接入：
  - **Brightspace (D2L)** / **Gradescope** / **Google Classroom** / **Sakai**
  - **国内高校常见平台**（视公开/合法接口、学校策略与社区实测贡献决定）
- **社区学校预设扩充**：持续收集各高校经核实的公开地址进入 `src/data/schools.json` 与 [COMPATIBILITY.md](COMPATIBILITY.md)。

## 坚守的长期边界 / Guardrails

无论功能如何演进，`lms-cli` 始终坚持：

1. **默认只读、显式开启写权限**：新账号默认 `readonly`；写权限只能由用户在本机 CLI 显式开启；不可逆提交与公开回复必须经过明确确认；测验/考试答题与原始任意 HTTP 请求保持禁用。
2. **绝不绕过学校安全策略**：尊重学校 SSO、MFA、CAPTCHA 与设备合规要求；不收集、不中转、不向模型提示或第三方存储暴露学校密码、Cookie 或 Token。
3. **诚实标注能力边界**：离线测试通过不等于真实校园兼容；局部读取失败、分页截断或未实测平台必须显式告知，绝不伪装成“没有待办”或“完全兼容”。
