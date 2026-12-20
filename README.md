# OpenCode Free Bridge（`dsh-opencode-free-bridge`）

在 DeepSeek Harness（DSH）里使用本机 OpenCode 桌面客户端的**免登录免费模型**：

- **流式输出**：通过本机 OpenCode 的 `/api/event` SSE 实时返回思考与正文；
- **识图**：把 DSH 会话里的图片附件作为 `data:` URL 传给支持图片的免费模型；
- **工具调用**：把 DSH 工具定义注入提示，模型按 JSON 协议发起调用，由 DSH 执行后把结果带回。

> 本插件不是 OpenCode 官方产品，与 OpenCode / DeepSeek 均无隶属关系。它只连接你本机正在运行的 OpenCode 桌面客户端（`127.0.0.1`），免费模型的可用性、额度和限流完全由 OpenCode 客户端及其上游决定。

## 环境要求

- DSH（DeepSeek Harness）：已在 **0.2.2-rc.5**（DSH Desktop 2.0.24-next，Windows 11 x64）上验证；`engines.dsh` 允许 `>=0.2.2-rc.5 <0.3.0` 以及 `0.3.x`。
- Node.js `^22.19.0` 或 `>=24.0.0`（DSH 自带运行时即可）。
- **本机安装并运行 OpenCode 桌面版**，且至少打开过一次会话——服务地址与密码写在 `~/.local/state/opencode/service.json`（Windows：`C:\Users\<你>\.local\state\opencode\service.json`）。
- OpenCode 的免费模型额度可用（额度耗尽时 OpenCode 会返回 429；本插件会以 `RATE_LIMIT` 报错并附带恢复等待时间）。

## 安装

**通过 DSH 插件市场**（收录后）：打开 DSH 的插件市场，搜索 `OpenCode 免费通道桥接` 或 `dsh-opencode-free-bridge` 安装。

**通过 npm / CLI**：

```sh
dsh plugin --profile web add dsh-opencode-free-bridge
# 刚发布 24 小时内 pnpm 可能解析到旧版或不装，请写明版本号：
dsh plugin --profile web add dsh-opencode-free-bridge@0.1.1
```

**DSH 桌面端**：请在桌面端的插件管理界面里安装（桌面 profile 由应用管理，不要用命令行直接改 desktop profile）。

安装后重启 DSH，在模型选择器里选 **OpenCode 免费通道**（路由 id：`opencode-free`）。

## 工作原理

```
DSH 会话
  │  LlmAdapter（路由 opencode-free）
  ▼
读取 ~/.local/state/opencode/service.json（仅本机回环地址）
  │
  ├─ GET  /api/model                    列出 providerID=opencode 的免费模型与能力
  ├─ POST /api/session                  创建临时会话（按工具名拒绝 OpenCode 内置工具）
  ├─ GET  /api/event                    SSE：reasoning / text / step / execution 事件
  ├─ POST /api/session/{id}/prompt      发送拼好的文本 + 图片 data URL 附件
  ├─ POST /api/experimental/session/{id}/wait  SSE 不可用时等待会话结束
  ├─ GET  /api/session/{id}             轮询会话状态（wait 也不可用时）
  ├─ POST /api/session/{id}/interrupt   请求被取消时尽力中断生成
  └─ GET  /api/session/{id}/message     读取最终消息、usage 与错误
  └─ DELETE /api/session/{id}           用完即删
```

- 不直接访问 OpenCode 上游网关：匿名身份、请求头与免费额度都由 OpenCode 官方客户端负责。
- 每个 DSH 请求对应一个临时 OpenCode 会话，结束后删除；不向磁盘写临时会话。

## 能力说明

### 流式输出

订阅 `/api/event`，按 `sessionID` 过滤事件：`session.reasoning.delta` → DSH `reasoning-delta`，`session.text.delta` → DSH `text-delta`，`session.step.ended` / `session.execution.*` → usage 与 finish。若 SSE 不可用或中途断开，自动退回 `POST /api/experimental/session/{id}/wait` + 轮询 `GET /api/session/{id}` + 读取最终消息。

### 识图

从 DSH 的 `options.messages` 中提取未被 offload 的 `image` 块，通过宿主 `attachments` 服务读取字节，转成 `data:image/...;base64,...` 随 prompt 的 `files` 字段发送。只有 OpenCode `/api/model` 声明 `capabilities.input` 含 `image` 的模型才向 DSH 上报 `image` 能力；纯文本模型收到图片时只在文本里留下“未发送”占位。

限制：单次最多 6 张（`maxImages`），单张最大 20 MiB（`maxImageBytes`），格式限 png/jpeg/webp/gif；宿主没有 `attachments` 服务时返回 `UNSUPPORTED_CONTENT`。PDF、音频、视频、普通文件不传给模型，只以文本占位出现。

### 工具调用（提示协议模拟）

启用条件：`config.tools !== false` 且 DSH 请求提供了工具定义。插件把工具名、描述和参数 schema 以「DSH 工具调用协议」追加到提示中，要求模型需要工具时只输出：

```json
{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}
```

插件解析模型文本（兼容代码围栏、单个 `{name, arguments}`、字符串形式的 `arguments`），校验工具名后在 DSH 侧发出 `tool-call` 流并以 `finish { kind: 'tool-calls' }` 结束本轮；DSH 执行工具后，下一轮把 assistant 的 tool-call 与 role=tool 的结果带回，插件渲染为 `[工具结果]` 继续发给模型。

这是**基于提示协议的模拟**，不是 OpenCode 原生 function calling；模型不遵守协议时会退回普通文本。为阻止模型使用 OpenCode 自带工具，创建临时会话时默认**按工具名逐项拒绝**常见内置工具（`bash`、`edit`、`write`、`read`、`task` 等）。**不要改回 `action: '*'` 的全拒绝规则**：实测（2026-12-20，OpenCode 2.5.1）全拒绝会让 OpenCode 返回 429 `FreeUsageLimitError`，即使免费额度可用。可设置 `disableOpenCodeTools: false` 关闭拒绝列表。

## 配置

默认配置开箱即用。需要覆盖时，编辑 profile 的 `cordis.patch.yml`：

```yaml
- id: opencode-free-bridge
  name: 'dsh-opencode-free-bridge'
  config:
    streaming: true
    tools: true
    images: true
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `directory` | 用户主目录 | OpenCode 临时会话的工作目录 |
| `requestTimeoutMs` | `300000` | 单次请求等待 OpenCode 回复的超时 |
| `maxTranscriptChars` | `60000` | 拼给 OpenCode 的文本上限（超长保留头尾） |
| `streaming` | `true` | 启用 SSE 流式；`false` 时走 wait + 轮询 |
| `tools` | `true` | 启用 DSH 工具调用提示协议 |
| `images` | `true` | 启用图片输入 |
| `maxImages` | `6` | 单次请求最多发送的图片数（取最近 N 张） |
| `maxImageBytes` | `20971520` | 单张图片最大字节数（20 MiB） |
| `maxToolSchemaChars` | `24000` | 工具定义注入提示的最大字符数 |
| `disableOpenCodeTools` | `true` | 按工具名拒绝 OpenCode 常用内置工具权限 |
| `serviceFile` | 空（用默认路径或环境变量） | 自定义 `service.json` 路径；也可设 `OPENCODE_BRIDGE_SERVICE_FILE` |

## 限制与注意事项

- **必须运行 OpenCode 桌面版**；它退出后模型仍可能出现在列表里，但调用会报错（插件会提示读取 `service.json` 失败）。
- 免费模型列表、额度、限流、地区可用性由 OpenCode 控制。OpenCode 返回 429 时，插件以 `RATE_LIMIT` 结束并把 `retryAfterMs` 换成年分钟提示；额度规则没有官方公开文档，以 OpenCode 返回的错误为准。
- OpenCode 本地 HTTP API 是 OpenCode 客户端的内部接口；OpenCode 升级后若接口或事件格式变化，插件可能需要适配。
- 工具调用依赖模型遵守 JSON 协议；不同免费模型的遵从性可能不同。
- 仅 Windows x64 上实测通过（OpenCode 2.5.1 + DSH 0.2.2-rc.5）；其他平台需要自行验证 `service.json` 路径与接口。
- 本插件不提供 OpenCode 账号登录或付费订阅；它只使用本机 OpenCode 客户端当前已可用的模型（包括其免登录免费层）。

## 隐私与数据流向

- 从 `~/.local/state/opencode/service.json` 读取本地服务的 `url` 与 `password`（Basic 认证），只用于访问 `127.0.0.1` / `localhost`；插件拒绝非回环地址。
- 图片与文本只发送给本机 OpenCode 服务；之后由 OpenCode 客户端按它自己的方式发送给上游模型。
- 插件不收集遥测、不写额外日志文件、不保存提示内容。

## 开发与验证

```sh
node --check index.js
```

本地联调（link 安装）时，`cordis.patch.yml` 中的插件名需要与 profile 中该 link 依赖的包名一致；发布版使用包名 `dsh-opencode-free-bridge`。联调可先 `npm pack` 后用 tarball 安装到测试 profile：

```sh
npm pack
dsh plugin --profile test add ./dsh-opencode-free-bridge-0.1.1.tgz
dsh --profile test --dump-config
dsh --profile test
```

## 社区收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
