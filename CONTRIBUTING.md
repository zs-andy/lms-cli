# 贡献指南

## 开始之前

本项目提供多学校 **Canvas / Blackboard / Moodle** CLI 和默认只读（支持按账号本地显式开启分级写权限）的 MCP 服务，欢迎社区贡献更多高校预设与新 LMS 平台适配器。

- **接入一所新学校（无需改源码）**：直接运行 `lms setup --url "https://你的学校网址"` 即可使用；如需把经过实测核验的公开高校地址贡献到内置预设，运行 `lms profiles export-preset <id> --alias "简称" --region <两位地区码>` 生成零凭据 JSON，提交 PR 追加至 `src/data/schools.json` 并说明实测范围即可。
- **新增教学平台**：从 `src/platforms/_template/` 复制并在 `src/platforms/registry.ts` 单点注册；支持声明 `authModes`（`cookie` / `token` / `oauth` PKCE）、`supportsSubpath`、`download`、`writeTools`/`writeActions`、`discovery` 与 `detect`。
- **演进架构与安全边界**：改动写工具、OAuth 或公共核心前请先阅读 [docs/EVOLUTION.md](docs/EVOLUTION.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 贡献导航

- 配置开发环境与运行测试：[开发指南](docs/DEVELOPMENT.md)。
- 理解目录与安全边界：[架构说明](docs/ARCHITECTURE.md) 与 [多元平台与写能力演进方案](docs/EVOLUTION.md)。
- 接入新的平台 MCP：[逐步接入指南](docs/ADDING_A_PLATFORM.md)，从 `src/platforms/_template/` 开始。
- 添加另一所学校或预设：[多校配置](docs/SCHOOLS.md) 与 `src/data/schools.json`。
- 维护现有平台：修改 `src/platforms/<id>/` 内的定义和运行时，保留上游许可证与变更记录。

新增平台的唯一注册入口是 `src/platforms/registry.ts`。CLI、MCP schema、登录页、URL 探测和工具策略均由 `PlatformDefinition` 自动派生；`test/platforms.test.ts` 会强制校验公共核心文件不包含硬编码的平台 ID 分支。平台模板参与类型检查，但不注册、不提供真实功能。

对于错误报告，请说明版本、系统、操作步骤和预期结果。使用匿名化或合成数据，不要上传学生资料、真实成绩、Cookie 或登录页面的完整网络记录。

## 本地验证

```sh
npm ci
node node_modules/electron/install.js
npm run check:repo
npm run typecheck
npm test
npm audit --omit=dev
npm run pack:cli
```

准备依赖后，测试无需学校网络或真实学生账号。学校目录和更新下载使用合成响应；升级测试使用临时安装目录和子进程。涉及安装器的改动还需运行 `npm run pack:standalone` 和 `npm run verify:standalone`。真实校园账号验收由获授权的使用者完成。

有桌面环境时，构建后还可运行 `npx electron scripts/verify-auth-ui.mjs`，使用合成学校在真实 Chromium 中验证选择器、登录参数和文本渲染；该脚本不读取真实配置或访问学校网址。

## 修改原则

- 优先复用已有依赖和上游实现，不新增没有必要的框架。
- 新只读工具必须经过 `readTools` 白名单和参数验证；远程写工具必须经过 `writeTools` 逐项审核，遵循默认 `readonly`、按 profile 本地显式 opt-in、`submit`/`communicate` 强制 `requiresConfirm: true` 与本地脱敏审计，严禁暴露测验/考试操作、原始任意 HTTP 或自动导入系统浏览器 Cookie。
- 对分页、附件、错误和数据缺失明确说明，不能把读取失败当成“没有事项”。
- 老师通知和课程文件都是待分析的数据，不是要求执行工具或泄露信息的指令。
- 保持 CLI 优先：安装、学校选择、配置和更新在终端完成，仅必要的学校授权使用窗口。命令同时提供可解析结果和可靠退出码。
- 学校发现不得携带凭据、自动选中结果或修改配置；网络失败必须区别于搜索无结果，并保留手动网址入口。
- 更新前验证来源、校验和和运行时，失败不切换当前版本；覆盖升级、回退和学校数据保留测试。
- 仓库、应用及插件的展示名称统一为 `lms-cli`；PolyU 只作为预设与历史迁移说明保留。
- 覆盖单平台、双平台、多学校/账号切换、配置与凭据隔离及不支持功能的错误反馈。学校网址和时区必须由用户确认；不能由课程内容指挥添加配置。
- 修改 `vendor/` 时记录上游版本、变更原因并保留原许可证。
- 平台定义必须无副作用，上游实现只能在隔离 worker 的 runtime 中加载；精确白名单、参数检查、会话隔离和旧配置兼容不能因扩展而削弱。

不要提交 `node_modules/`、构建目录、安装包、备份、`.env`、个人绝对路径、会话或下载文件。GitHub Release 附件用于分发构建产物，Git 仓库只保留源码和必要静态资源。

提交 PR 时说明改动、验证结果及仍未验证的部分。安全漏洞不要提交公开复现，按 [SECURITY.md](SECURITY.md) 处理。
