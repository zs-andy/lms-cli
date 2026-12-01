# lms-cli 多元平台演进与渐进写能力架构方案 / Evolution Architecture

本文档定义 `lms-cli` 从“单一只读工具”演进为“面向开源社区共建的多学校、多平台、可控读写学习平台客户端”的总体技术架构与分阶段路线。

## 一、核心演进目标

1. **多学校、多平台开源共建接口化**
   - 消除核心代码中的平台与学校硬编码，将认证模式、子路径策略、Cookie 匹配规则、下载能力、写工具分层、学校发现全部收敛到 [PlatformDefinition](../src/platforms/types.ts) 与数据化学校目录 [src/data/schools.json](../src/data/schools.json)。
   - 让外部高校同学和开源贡献者只需：
     - **新增一所学校**：向 `src/data/schools.json` 提交 10 行声明式 JSON（或本地放置 `$LMS_HOME/schools.json` 自定义目录），由 CI 自动校验 schema；
     - **新增一个 LMS 平台**：复制 [src/platforms/_template/](../src/platforms/_template/index.ts)，实现 `PlatformDefinition` + `PlatformRuntime`，在 [registry.ts](../src/platforms/registry.ts) 单点注册即可自动接入 CLI、MCP、登录页、Vault 与审计系统。
2. **默认只读、按 Profile 显式开启、分级放开上传与写能力**
   - 保持“默认 `readonly`”的零惊喜安全基线：未显式授权写权限的 profile 行为与旧版完全一致。
   - 通过本机 CLI 显式开启每账号/每平台的写权限等级（`readonly` → `draft` → `standard`），MCP 无法为自己提权，且课程正文/附件中的不可信文本不能触发未经用户确认的提交。
   - 测验/考试工具（如启动测验、保存/提交测验答案）与原始任意 HTTP 工具保持永久禁用。

## 二、总体分层架构

```text
CLI (lms write / upload / submit / reply / profiles writes / audit)
MCP (lms_call [RO] | lms_download_file [Local] | lms_write [Opt-in RW] | lms_audit_list)
                                │
                                ▼
                   policy.ts + backend.ts + audit.ts
   ┌────────────────────────────────────────────────────────────┐
   │ 1. 工具路由隔离: byTool (只读+本地下载) ⊥ byWriteTool (写)  │
   │ 2. Profile 写策略检查: readonly / draft / standard          │
   │ 3. JSON Schema 严格校验 + 本地文件 SHA-256 / 体积预检        │
   │ 4. Dry-run 预演 + requiresConfirm 显式确认拦截              │
   │ 5. 隔离 Worker 凭据与 writeMode 绑定（无缓存、无请求合并）   │
   │ 6. 本地审计回执日志 ($LMS_HOME/audit.jsonl, 0600, 脱敏)     │
   └────────────────────────────────────────────────────────────┘
                                │
                                ▼
             worker.ts (按 profile × platform × writeMode 隔离)
   ┌───────────────────┬─────────────────────┬──────────────────┐
   │ Canvas Runtime    │ Moodle Runtime      │ Blackboard RT    │
   │ CANVAS_ALLOW_     │ MOODLE_ALLOW_WRITES │ BLACKBOARD_MCP_  │
   │ WRITES + CSRF     │ + 写函数白名单      │ ALLOW_WRITES     │
   │ 3 步上传(无凭据外泄)│ 子路径 + 私有草稿区 │ 文本草稿/提交    │
   │ 作业提交/讨论回复 │ 文件下载/提交/回复  │ (附件契约预留)   │
   └───────────────────┴─────────────────────┴──────────────────┘
```

## 三、写权限模型与安全防线

| 模式 (`writes.mode`) | 允许的工具层级 (`WriteTier`) | 典型操作 | 老师是否可见 | 确认要求 |
| --- | --- | --- | --- | --- |
| `readonly`（默认） | 无 | 仅允许只读与本地文件下载 | — | 写请求直接返回 `WRITES_DISABLED` |
| `draft` | `draft` | Canvas 个人文件/作业附件暂存、Moodle 私有草稿区上传与保存草稿、Blackboard 文本草稿 | 否（私有/草稿） | 建议先 `--dry-run`，执行可逆 |
| `standard` | `draft` + `submit` + `communicate` | 以上全部 + Canvas/Moodle/Blackboard 正式提交、Canvas/Moodle 讨论回复 | **是（不可逆）** | **强制 `requiresConfirm: true`**（需 `--confirm` 或 `confirm: true`） |
| 永久禁用 | 不纳入 `writeTools` | 测验/考试开始与答题提交、原始任意 HTTP 请求、自动标记已读 | — | 注册表直接拒绝 `TOOL_NOT_ALLOWED` |

关键防线：
1. **权限提升隔离**：`lms_profile_add`（MCP）不接受 `writes` 字段，只能创建 `readonly` profile；开启/提升写权限只能通过本机 CLI `lms profiles writes <id> --mode <draft|standard> --yes` 完成。
2. **读/写通道硬隔离**：`lms_call`、`lms_batch`、`lms call`、`lms <platform> <resource>` 永远无法调用任何写工具，即便该 profile 已开启 `standard`。
3. **Worker 纵深防御**：Worker 启动键包含 `(profile, platform, url, writeMode, maxUploadBytes)`；每个平台 HTTP 客户端独立检查 `*_ALLOW_WRITES`，并在 `validate` 阶段强制锁定 `readonly`。
4. **防覆盖与凭据隔离**：Canvas / Blackboard 正式提交默认拒绝覆盖已有提交（需显式 `allow_resubmit: true`）；Canvas 3 步上传的第 2 步直传 S3/CDN 绝不携带 Cookie/Token/CSRF；Moodle Token 仅放 POST 表单正文，绝不入 URL 查询串。
5. **脱敏审计回执**：每次写操作（含 dry-run 与失败记录）均写入 `$LMS_HOME/audit.jsonl`（权限 `0600`），仅保存目标 ID、文件大小、SHA-256 与执行状态，不落盘凭据或提交正文。

## 四、分阶段实施路线

### Phase 1（当前分支已全量落地）
- **彻底去硬编码的平台契约**：`PlatformDefinition` 统一声明 `authModes`（`cookie` / `token` / `oauth`）、`oauth`、`supportsSubpath`、`sessionCookiePattern`、`download`（含 CLI/MCP 参数解析与字段定义）、`writeTools`、`writeActions`（`upload`/`submit`/`reply` 快捷入口映射）、`discovery`（含在线目录 `searchOnline` 回调）与 `detect`（URL 特征识别 + 无凭据公开探测）。`cli.ts`、`mcp.ts`、`schools.ts`、`backend.ts`、`detect.ts`、`setup.ts` 零平台名 `if/else` 分支，第 4 个平台只需在 `src/platforms/<id>/` 实现并在 `registry.ts` 单点注册即可全链路自动接入。
- **CLI 优先与第三方 Agent Harness 零插件自适配**：新增 [src/guide.ts](../src/guide.ts) 与全量 CLI 能力对等（`lms guide --mode cli|mcp|full`、`lms capabilities`、`lms status`、单进程并发 `lms batch`、跨平台聚合命令 `lms query` / `lms courses` / `lms announcements` / `lms assignments` / `lms grades` / `lms calendar` / `lms todo` / `lms files`、全局 `--compact` 单行 JSON、`lms items upsert --json|--stdin` 与 `status`/`remove`、以及可选 `--auto-login`）；非交互 `lms setup` 默认独立 CLI 不强绑任何 Harness 插件。
- **纯英文代码库与双语登录 GUI**：源码、脚本与测试代码实现零中文字符（由 `test/platforms.test.ts` 自动化守卫）；Electron 登录窗口通过 [src/auth/locales/en.json](../src/auth/locales/en.json) 与 [src/auth/locales/zh-Hans.json](../src/auth/locales/zh-Hans.json) 提供自动语言检测与窗口内一键 `EN / 中文` 实时切换。
- **任意高校 0→1 零门槛接入体验**：新增 [src/detect.ts](../src/detect.ts)（`lms detect <url>`、`lms setup --url <anyUrl>`、`lms profiles attach --url <anyUrl>` 以及 MCP `lms_school_detect` / `lms_profile_attach`），支持直接粘贴浏览器任意课程/仪表盘网址，自动匹配预设、识别平台、提取根地址或 Moodle 子路径、按学术域名后缀建议时区（严格防 SSRF 且不发送凭据）；`profiles attach` 自动两阶段迁移未变平台的加密会话与本地待办，替换 URL 时严禁跨源复制旧凭据。
- **子路径 URL 与 Moodle 会话修复**：支持 `https://school.edu/moodle` 等干净子路径部署；修复自定义 `MoodleSession*` 前缀在登录 Cookie 筛选中的精确匹配问题。
- **数据化学校预设库**：迁出硬编码 PolyU 至 [src/data/schools.json](../src/data/schools.json)，支持 `$LMS_HOME/schools.json` / `LMS_SCHOOLS_FILE` 本地扩展目录，并接入 `npm run check:repo` 校验。
- **OAuth 2.0 PKCE 通用授权通道**：新增 [src/auth/oauth.ts](../src/auth/oauth.ts)（RFC 7636 S256 PKCE + RFC 8252 `127.0.0.1` 临时环回回调 + 常量时间 `state` 校验 + 严格 HTTPS 换票/刷新 + Worker 身份验活后加密入 Vault）及 `lms auth oauth`；Canvas 已接入官方机构 OAuth2 PKCE 与自动刷新。
- **多 AI 客户端一键接入**：新增 [src/clients.ts](../src/clients.ts)，扩展 `lms connect` 支持 `codex`、`claude`（Claude Code + `--desktop` Claude Desktop）、`cursor` 与通用 `mcp`（`--out` 安全合并），`lms setup --client` 同步支持多客户端选择。
- **统一写内核 + 审计 + CLI/MCP**：实现 `setProfileWrites`、`Backend.write`、`audit.ts`、`lms write/upload/submit/reply/audit/profiles writes` 与 `lms_write` / `lms_audit_list`。
- **三平台首期能力**：
  - **Canvas**：3 步文件上传（`canvas_upload_file`）、作业提交（`canvas_submit_assignment`）、讨论回复（`canvas_reply_discussion`），兼容 Cookie (`X-CSRF-Token`)、Bearer Token 与 OAuth2 PKCE。
  - **Moodle**：子路径支持、同源安全下载（`moodle_download_file`）、私有草稿区上传（`moodle_upload_draft_file`）、草稿保存（`moodle_save_assignment_draft`）、正式提交（`moodle_submit_assignment`）、论坛回复（`moodle_reply_discussion`）。
  - **Blackboard**：放开已审核文本草稿（`bb_save_draft`）与文本提交（`bb_submit_assignment`），保持测验工具禁用，并预留 [upload-contract.ts](../src/platforms/blackboard/upload-contract.ts) 供社区补齐 HAR 验证后的二进制附件上传。

### Phase 2（下一阶段：开源社区新平台适配器与高校预设扩展）
- **社区新平台适配器**：基于已完成零硬编码升级的 `_template`、OAuth2 PKCE 通道与 [ADDING_A_PLATFORM.md](ADDING_A_PLATFORM.md) 推进 Brightspace (D2L)、Gradescope、Google Classroom、Sakai 以及社区实测的国内高校平台（如畅课 TronClass、学习通、雨课堂等，遵守各校安全与使用规范）。
- **Blackboard 二进制附件上传**：基于真实 Learn Ultra HAR 抓包实现 `BlackboardAttachmentUploadAdapter` 并注册 `bb_upload_attachment`。
- **真实高校验收与社区预设扩充**：将经实测核验的高校公开地址持续沉淀到 `src/data/schools.json` 与 [COMPATIBILITY.md](COMPATIBILITY.md)。

### Phase 3（长期治理与高安全确认体验）
- **带外可视化确认**：为高风险 MCP `submit` / `communicate` 操作提供可选本机确认弹窗或一次性本机确认口令（进一步降低 Agent 侧提示注入风险）。
- **社区学校目录治理**：通过自动化校验与实测状态分层持续扩充 `src/data/schools.json` 与 [COMPATIBILITY.md](COMPATIBILITY.md)。
