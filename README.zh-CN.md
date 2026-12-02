<div align="center">

<img src="./assets/lms-icon.svg" alt="lms-cli" width="64" height="64" />

# lms-cli

**面向 Canvas、Blackboard 和 Moodle 的多学校命令行工具与默认只读 MCP 服务（支持按账号显式开启、带审计的上传与提交流程）。**

[![CI](https://github.com/zs-andy/lms-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/zs-andy/lms-cli/actions/workflows/ci.yml)
[![Security & CodeQL](https://github.com/zs-andy/lms-cli/actions/workflows/security.yml/badge.svg)](https://github.com/zs-andy/lms-cli/actions/workflows/security.yml)
[![Release](https://img.shields.io/github/v/release/zs-andy/lms-cli?color=2563EB)](https://github.com/zs-andy/lms-cli/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](package.json)

[English](README.md) | **简体中文** · [学校兼容性](docs/COMPATIBILITY.md) · [演进架构](docs/EVOLUTION.md) · [路线图](docs/ROADMAP.md) · [社区讨论](https://github.com/zs-andy/lms-cli/discussions)

</div>

---

面向 Canvas、Blackboard 和 Moodle 的多学校命令行工具，为终端和 Agent 提供统一的课程、通知、作业、成绩反馈与资料查询接口。

安装、学校搜索、配置和更新均在终端完成。只有学校登录或 MFA 需要交互时才打开授权窗口。支持独立使用 CLI，也可通过 MCP 接入 Codex、Claude Code 或其他 Agent 客户端。

## 快速开始

### 1. 安装

macOS / Linux：

```sh
curl -fsSL --proto '=https' https://raw.githubusercontent.com/zs-andy/lms-cli/main/install.sh | sh
```

Windows PowerShell：

```powershell
& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/zs-andy/lms-cli/main/install.ps1).Content))
```

安装器从 [GitHub Releases](https://github.com/zs-andy/lms-cli/releases) 获取匹配系统和 CPU 架构的稳定版 CLI，校验 SHA-256 后安装到用户目录，无需管理员权限。自包含安装包内置 Node.js 和授权运行时，无需预装 Node.js、npm 或 Git。每个正式版本还会基于 `SHA256SUMS.txt` 自动生成 **Homebrew / Scoop / Winget** 清单（见 [packaging/README.md](packaging/README.md)），并在通过包管理器安装时由 `lms update` 提示使用对应包管理器升级。执行远程脚本前，请审阅并确认来源。

在线安装需要 Release 中包含对应的 `lms-cli-<version>-<os>-<arch>.tar.gz` 和 `SHA256SUMS.txt`。目标平台的安装包尚未发布时，可采用[源码安装](docs/DEVELOPMENT.md#源码安装)。Linux 需要系统密钥服务；网页登录需要图形会话。

### 2. 任意学校 0→1 快速接入

```sh
lms setup
```

无论你的学校是否在预设列表中，都可以直接运行 `lms setup`：
- **输入学校名称/域名**搜索内置预设、本地目录或 Canvas 官方目录；
- **直接粘贴浏览器里的任意课程/主页链接**（如 `https://canvas.xxx.edu/courses/123`、`https://learn.xxx.edu/ultra/course`、`https://xxx.edu/moodle/my/`），自动识别平台类型、提取规范根地址/子路径并建议学校时区；
- 自动检测本机已安装的 **Claude Code / Cursor / Codex** 并提供一键接入选项（无 AI 客户端也可纯 CLI 使用）。

常用快捷方式：

```sh
lms setup --url "https://你的学校课程或主页网址"   # 一条命令自动识别并接入
lms detect "https://你的学校网址"                 # 仅探测平台类型与规范网址
lms setup --school "Hong Kong"                   # 搜索并添加学校
lms setup --client claude --client cursor        # 指定接入 Claude Code / Cursor
lms profiles attach --moodle https://school.edu/moodle  # 给已有学校追加第二个平台
lms profiles export-preset --alias "学校简称"     # 导出脱敏预设 JSON 分享给同学或提 PR
```

详见[学校搜索与多账号配置](docs/SCHOOLS.md)与[演进架构](docs/EVOLUTION.md)。

### 3. CLI 优先查询与第三方 Agent Harness 零插件接入

无需在各个 Agent Harness 安装专用插件，任何具备命令行或标准 MCP 能力的第三方工具（OpenCode、Cline、Roo Code、Windsurf、Goose、Aider、Claude Code、Codex、Cursor 等）都可以直接驱动 `lms`：

```sh
lms status                                        # 查看当前学校、登录与写权限状态
lms overview --days 7 --fresh                     # 跨平台课程、通知与日程综合概览
lms courses --compact                             # 跨平台自动汇总课程（单行压缩 JSON 省 Token）
lms announcements --compact                       # 跨平台汇总通知
lms batch --calls '[{"tool":"canvas_list_courses"}]' --compact  # 单进程并发执行 1-8 次只读查询
lms download <idOrUrl> --directory ./downloads    # 支持相对路径，绝不覆盖已有文件
lms capabilities --compact                        # 单条命令导出完整能力清单供第三方 Harness 自发现
lms guide --mode cli --out AGENTS.md              # 导出与注册表实时同步的通用 Agent 使用指引
```

隔离登录窗口支持自动识别系统语言，并可在窗口右上角一键实时切换 **EN / 中文** 双语界面。接入 Codex / Claude Code / Cursor 后也可直接用自然语言提问：

> 整理本周课程和作业安排，同时检查老师通知中的调课和截止时间变更，附上来源。

### 在 Claude Code 中使用

先完成上面的安装，并用 `lms setup --no-codex` 配置学校（`lms connect codex` 只用于 Codex）。然后在 Claude Code 中安装本仓库的插件：

```sh
claude plugin marketplace add zs-andy/lms-cli
claude plugin install lms-cli@lms-cli
```

插件只注册 `lms mcp` 服务和 `lms-query` 技能，不会安装 CLI，需要 `lms` 已在 PATH 中。安装后新开一个会话即可提问。不想使用插件时，也可以直接运行 `claude mcp add --scope user lms -- lms mcp`；两种方式不要同时启用。

只读的 `lms` 工具带有 MCP 只读标注，可按需在 Claude Code 的权限设置中放行；`lms_profile_add`、`lms_profile_use`、`lms_auth_login` 和 `lms_items_upsert` 会修改本地配置或打开登录窗口，建议保持逐次确认。Codex 插件位于 `plugins/lms-cli/`，Claude Code 插件位于 `plugins/lms-cli-claude/`，两者互相独立。

## 实验性登录选项

需要重新授权时，仍然打开各学校自己的登录页面及其 SSO 跳转，不会替换成统一的账号密码页。窗口顶部提供默认关闭的“记住密码”和“自动登录”：前者在下次填充账号密码后由你点击学校的登录按钮；后者同时启用记住密码，填充后等待 2 秒再自动提交。有效会话直接复用。

两项均为**实验性功能**，支持常见标准表单、分步账号／密码页面、精确匹配的 HTTPS 跨域提交地址，以及 PolyU 等使用的 Microsoft ADFS 脚本式按钮；不保证所有学校兼容。密码仅在成功验证学校身份后在本机加密保存。开启记住密码也会保留按学校/账号、平台隔离的本应用登录分区，以保留学校允许的受信设备状态。

取消勾选自动登录会停止后续自动操作；点击“取消”、按 Esc 或关闭窗口可结束本次登录及其 SSO 弹窗，不能撤回已发送的请求。可选 TOTP 密钥仅通过私密 stdin 导入；CAPTCHA、推送确认和设备合规检查仍由学校控制。详细用法及清理方式见[用户指南](docs/USER_GUIDE.md#实验性记住密码与自动登录)。

Blackboard 待办查询按最多 15 天的窗口请求真实待办接口并去重合并，解决 PolyU 单次范围超过上限时的报错。接口、权限或网络失败仍返回错误，不会用日历事件替代待办。

### 后台自动重新授权

已在授权窗口启用“记住密码”和“自动登录”后，可在定时任务或 MCP 服务环境中设置 `LMS_AUTH_BACKGROUND=1`：

```sh
LMS_AUTH_BACKGROUND=1 lms overview --days 7 --fresh
LMS_AUTH_BACKGROUND=1 lms auth login
```

此模式隐藏授权主窗口、学校 SSO 子窗口及 JavaScript 对话框，不抢焦点；macOS 也不显示 Dock 图标。每个平台最多尝试 45 秒，其中一个失败仍会尝试其余平台。没有已保存的自动登录授权时直接失败，不自动保存密码或改变授权选项。MFA、CAPTCHA、网络错误及不支持的表单不会自动弹出窗口；未完成的授权沿用 `cancelled` 状态，调用方应报告缺失来源，不能声称登录成功。手动修复时，在未设置该环境变量的终端运行 `lms auth login`。后台模式用于在图形桌面会话内隐藏窗口；无显示服务（或 Xvfb）及系统密钥服务的纯无头 Linux 仍不受支持。默认交互式登录流程不变。

## 更新

```sh
lms update --check      # 检查版本
lms update              # 检查并确认升级
lms update --rollback   # 确认后回退到上一版本
```

交互式 CLI 使用时会检查稳定版；MCP 会话首次读取配置时也会返回更新信息。更新需要用户确认，并保留学校配置、凭据和本地待办。自动升级适用于自包含安装；源码安装按[开发指南](docs/DEVELOPMENT.md)重新构建。使用 `LMS_UPDATE_CHECK=0` 可关闭自动检查。

## 一键安装提示词

将以下提示词交给具有终端操作能力的 Agent：

> 安装 https://github.com/zs-andy/lms-cli 的最新稳定版。检查系统、CPU 架构与现有安装，使用该仓库的匹配 Release 安装包并验证 SHA-256。运行 lms setup，在终端搜索我的学校，让我确认学校网址和时区，再完成配置和客户端接入。仅在学校登录或 MFA 必要时打开授权窗口，不索取或记录密码、验证码、Cookie。保留已有账号、凭据、待办和其他插件；替换同名插件前征得确认。最后检查连接和可用更新，报告结果。缺少安装包、权限或必要运行环境时，说明具体原因和处理方式。

## 功能与数据边界

- 查询课程、通知、作业、成绩反馈、文件和日历；根据通知识别安排变更并保留来源。
- 按学校/账号隔离凭据、查询缓存和本地待办；支持同时配置 Canvas 与 Blackboard。
- 按用户要求保存本地待办、保留时间变更历史，并导出 ICS 日历。
- 提供结构化 CLI 输出、只读 MCP 工具、学校搜索、连接诊断和更新管理。

学校平台访问仅限当前账号的权限，不提交作业、开始考试、发送消息或修改平台内容。登录有效性、API 权限与平台版本会影响可用功能；Blackboard 连接器依赖 Learn Ultra 内部接口。搜索结果是网址线索，实际连接状态以检查结果为准。

会话和本地待办加密保存在本机，密钥由系统凭据库管理。Agent 查询所需的内容会交给所选客户端处理；下载文件和导出的日历为普通文件。详见[隐私说明](docs/PRIVACY.zh-CN.md)与[安全说明](SECURITY.md)。

## 文档与社区

用户：

- [用户指南](docs/USER_GUIDE.md)：安装、授权、查询、Canvas / Blackboard 原始文件下载、更新与故障排查。
- [学校与账号](docs/SCHOOLS.md) & [学校兼容性矩阵](docs/COMPATIBILITY.md)：联网搜索、手动接入、多学校与社区实测。
- [安装选项](docs/CLI_INSTALL.md)：安装目录、离线安装及运行时布局。

开发者与社区：

- [社区讨论 (Discussions)](https://github.com/zs-andy/lms-cli/discussions) · [路线图](docs/ROADMAP.md) · [更新日志](CHANGELOG.md) · [行为准则](CODE_OF_CONDUCT.md)。
- [开发指南](docs/DEVELOPMENT.md)：源码构建、测试、MCP 与学校目录扩展。
- [架构说明](docs/ARCHITECTURE.md)与[平台接入指南](docs/ADDING_A_PLATFORM.md)。
- [贡献指南](docs/CONTRIBUTING.zh-CN.md)、[验收清单](docs/ACCEPTANCE.md)、[验证记录](docs/VALIDATION.md)和[发布流程](docs/RELEASING.md)。

## 开源与许可

本项目为独立社区项目，与学校、Instructure、Anthology 或 OpenAI 无隶属或官方合作关系。学校预设仅用于配置便利，不代表学校认可。

连接器复用 [canvas-student-mcp](https://github.com/xmike04/canvas-student-mcp) 与 [blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp)，并使用 Electron、Model Context Protocol SDK 等开源组件。版本、许可证和本地修改见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。项目代码与原创图标采用 [MIT License](LICENSE)；第三方名称与标识归各自权利人所有。
