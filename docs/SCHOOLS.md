# 学校搜索与账号配置

`lms-cli` 按平台适配，一个 profile 对应一个学校/账号，包含名称、独立 ID、学校时区和至少一个平台的 HTTPS 根地址。学校可同时使用 Canvas 与 Blackboard，无需为每所学校安装一套程序。

## 搜索学校或直接粘贴任意网址

```sh
lms setup
lms setup --url "https://你的学校主页或课程链接"
lms detect "https://你的学校主页或课程链接"
lms setup --school "Hong Kong"
```

在终端中你可以**输入学校名称/域名搜索**，也可以**直接粘贴浏览器里的任意 LMS 课程/仪表盘网址**（如 `https://canvas.uni.edu/courses/123`、`https://learn.uni.edu/ultra/course`、`https://uni.edu/moodle/my/`）：`lms-cli` 会自动识别平台、提取规范根网址或子路径、结合学校域名后缀建议 IANA 时区，并在保存前请你确认。配置完成后，可用 `lms profiles attach` 为同一所学校追加第二个平台，或用 `lms profiles export-preset` 导出不含任何凭据的预设 JSON 分享给同校同学或提交 PR。

在搜索列表中输入编号选择，`r` 更换关键词，`m` 改为手动输入，`q` 取消。配置保存前还需确认学校网址和时区。

只查看搜索结果，不修改配置或登录：

```sh
lms schools search "Hong Kong"
lms schools search "canvas.cityu.edu.hk" --platform canvas
lms schools search "理大" --offline
```

- Canvas 在线结果来自[官方学校目录](https://developerdocs.instructure.com/services/canvas/resources/account_domain_lookups)，支持名称与域名匹配；覆盖范围和结果数量由目录决定。
- 内置学校预设统一维护在数据化目录 [src/data/schools.json](../src/data/schools.json) 中，可离线搜索名称、多语言别名与地区；此外支持在 `$LMS_HOME/schools.json`（或环境变量 `LMS_SCHOOLS_FILE`）放置同结构本地学校目录，方便高校社团或团队分发本校配置。
- Blackboard 与 Moodle 当前未接入公开在线目录。Blackboard 可搜索预设或直接输入 HTTPS 根地址；Moodle 支持 HTTPS 根地址与干净的部署子路径（如 `https://school.edu/moodle`）。
- 同一域名的多个登录入口合并为一个站点，具体身份服务由学校登录页面选择。

在线搜索只向 Canvas 发送搜索词，不发送账号或凭据。`--offline` 跳过在线目录；网络故障会显示来源不可用，可重试或手动接入。中文与简称能否匹配取决于目录内容，可尝试英文全称或平台域名。目录匹配不检查个人权限，也不会自动打开结果中的网址。

Agent 可以通过 `lms_school_search` 使用相同能力；选择学校、保存 profile 与授权是独立步骤，网址和时区需要用户确认。

## 手动接入

```sh
lms setup --manual
```

在交互式 `--manual` 模式下可直接粘贴主页或课程链接，程序会自动提取干净的 HTTPS 根网址（Moodle 同时自动保留 `/moodle` 等部署子路径）；非交互传参时请直接使用干净的 HTTPS 根地址或受支持的部署子路径，不要含 `/login`、查询参数或凭据。

已明确地址和时区时，可使用非交互配置：

```sh
lms setup --label "My University" --timezone Europe/London \
  --canvas https://canvas.example.edu --yes --no-login --no-codex
```

只填写需要的平台；双平台可同时提供 `--canvas` 与 `--blackboard`。`--yes` 确认明确给出的参数，不自动选择搜索结果，也不跳过学校 MFA。之后运行 `lms setup` 继续授权。

PolyU 也可以直接使用预设：

```sh
lms setup --preset polyu --yes
```

## 多学校与多账号

```sh
lms setup --school "Another University"
lms profiles list
lms profiles use <id>
lms --profile <id> canvas courses
```

添加账号保留原来的默认账号。`profiles use` 持久切换默认；`--profile` 仅指定本次操作。`lms setup` 没有新增学校参数时复用当前默认配置。

同校另一个账号需要不同 ID：

```sh
lms setup --school "My University" --id second-account
```

账号凭据、缓存、本地待办和下载目录按 profile 区分，不复制旧账号凭据到新地址。学校时区用于处理通知时间与日历；应选择学校所在地的 IANA 时区，而非自动采用电脑所在地。

地址填错或需要增删平台时，可通过 `lms profiles attach [id] --url <网址>` 追加新平台（覆盖已有平台需显式加 `--replace`），或通过 `lms profiles remove <id> --yes` 删除旧配置及本机加密凭据；程序不会静默覆盖或删除已有账号。

## 授权与兼容范围

```sh
lms --profile <id> auth login
lms --profile <id> check
```

授权在学校页面完成；`check` 读取身份和课程列表，不打开窗口，也不输出个人资料正文。通知、成绩、文件等能力应分别验证。

Canvas 使用 REST 连接器和经过验证的学校会话；学校允许时，也可通过 `lms auth token --stdin` 私下导入个人令牌。Blackboard 使用 Learn Ultra 内部接口，其他版本和定制部署可能需要适配。Moodle 支持隔离窗口登录会话（`MoodleSession`）以及学校允许的 Web Service 令牌（`lms auth token --platform moodle --stdin`）。能登录网页不代表所有 API 均可访问。

学校禁止内嵌登录或要求设备合规时，应遵守学校策略。会话到期后重新授权。当前实现支持 Canvas、Blackboard 与 Moodle；其他平台可通过[平台扩展接口](ADDING_A_PLATFORM.md)接入。
