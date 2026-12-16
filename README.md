# dsh-Gemini-Platform-API

[![GitHub repo](https://img.shields.io/badge/GitHub-notdotof%2Fdsh--Gemini--Platform--API-181717?logo=github)](https://github.com/notdotof/dsh-Gemini-Platform-API)

> 用 ADC 或 API key 一键把 Gemini Platform API 接入 DeepSeek Harness：模型选择器可选 Gemini 聊天模型，工具可发现并调用 Google Cloud 上的 Gemini 模型。

**English:** Connect Google Cloud's Gemini Platform API (formerly Vertex AI) to DeepSeek Harness — pick Gemini chat models in the model selector, and let tools discover and call Gemini models. Authenticate with ADC (recommended for production) or an optional API key for testing.

DeepSeek Harness (DSH) **0.3.0-rc.2+** · MIT · 零 npm 依赖 · ADC（推荐）或可选 API key

## 功能

| 能力 | 说明 |
| --- | --- |
| 模型选择器 `Gemini Platform (GCP)` | 通过 DSH 内置 Google Vertex AI 协议，显示 `cordis.patch.yml` provider 行显式列出的 18 个 Gemini Platform 聊天模型 |
| `gemini_generate` | 单轮文本生成，可使用任意已发现的聊天模型 ID |
| `gemini_models` | 实时查询 Gemini Platform 模型目录：`scope`、`search`、`limit` |
| `gemini_auth` | `status` / `login` / `refresh`：查看认证状态、建立 ADC、刷新检测 |
| 自动检测 | ADC 路径自动检测项目与位置，并把 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / `GOOGLE_APPLICATION_CREDENTIALS` 三个 env 键合并写入 DSH 凭据记录 `llm-pi-ai/google-vertex`（保留已有 env 与 `key`） |

## API 范围

所有模型请求只发往 **GCP Gemini Platform API**（`aiplatform.googleapis.com`，曾用名 Vertex AI / Agent Platform）：模型选择器走 DSH 原生 `google-vertex` provider，`gemini_generate` / `gemini_models` 直接调用该 REST API；API key 只走 GCP express / standard 端点。不使用 Gemini Developer API / AI Studio，也不经过第三方 proxy。插件是 Node / DSH bundle，无需 Python。

## 认证：ADC 或 API key

官方建议：**测试用 API key，生产用 ADC**。若组织策略不允许使用 API key，请用 ADC：插件自动检测 ADC，`authMode: auto` 在未检测到 key 时回退到 ADC（也可显式设 `authMode: adc`）；下方 API key 部分仅适用于允许 key 的组织。

- **创建 key**：在 Google Cloud 控制台创建：`@gmail.com` 账号可用 [Express mode](https://console.cloud.google.com/expressmode) 获取 express key；已有结算账号的 Google Cloud 用户创建 standard key。详见 [API keys 文档](https://docs.cloud.google.com/gemini/platform/models/start/api-keys.md.txt)。
- **设置凭据**：设置环境变量或 DSH 凭据 `GOOGLE_API_KEY`；工具同时接受 `GOOGLE_CLOUD_API_KEY`、`GEMINI_API_KEY`，也可用配置 `apiKeyEnv` 指定其他名称（只填引用名，不填 key）。**不要把 key 写进插件配置、`llm-pi-ai/google-vertex` 记录或仓库**。
- **读取方式**：每个名称先查 DSH 凭据、再查环境变量并 trim；不能放入 HTTP 头的非法值会被跳过。
- **临时设置**：bash / zsh 用 `export GOOGLE_API_KEY="<YOUR_API_KEY>"`；PowerShell 用 `$env:GOOGLE_API_KEY = "<YOUR_API_KEY>"`（仅当前会话）。

| 配置 | 取值 | 说明 |
| --- | --- | --- |
| `authMode` | `auto`（默认）/ `adc` / `apiKey` | `auto`：检测到 key 用 key，否则用 ADC；`adc` 强制 ADC（生产推荐）；`apiKey` 要求有 key，缺失时报 `AUTH_MISSING` |
| `apiKeyMode` | `auto`（默认）/ `express` / `standard` | `auto`：配置或 DSH 凭据 / 环境显式给了 project（`project` / `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`）走 standard，否则 express；ADC / gcloud 检测到的 project 不参与此选择 |
| `apiKeyEnv` | 可选 | 优先读取的自定义环境变量 / DSH 凭据名（须为合法标识符） |

- **API key 检测顺序**：`apiKeyEnv`（如设置）> `GOOGLE_API_KEY` > `GOOGLE_CLOUD_API_KEY` > `GEMINI_API_KEY`。
- **Express key**：projectless 端点 `https://aiplatform.googleapis.com/v1/publishers/google/models/{MODEL}:generateContent`，请求头 `x-goog-api-key`；无需 project 即可调用工具。
- **Standard key**：`https://aiplatform.googleapis.com/v1/projects/{PROJECT}/locations/{LOCATION}/publishers/google/models/{MODEL}:generateContent`，请求头 `x-goog-api-key` 与 `x-goog-user-project`；需要显式 project，location 取配置 / `GOOGLE_CLOUD_LOCATION`，默认 `global`。
- **模型选择器**：DSH 原生 `google-vertex` 路由读取 `GOOGLE_CLOUD_API_KEY` 或 DSH 凭据记录里的 key（express 风格、projectless），生产仍推荐 ADC。`gemini_generate` / `gemini_models` 两种 key 都支持；express key 的模型目录支持可能有限，完整目录用 ADC 或带显式 project 的 standard key。
- **状态与脱敏**：`gemini_auth` 的 `status` 返回脱敏的 `apiKey` 信息（`present` / `source` / `mode`）、`authMode` 与 `effectiveAuth`；`refresh` 重新检测 ADC、project 与 API key 并维护 ADC 凭据记录；`login` 只做 ADC 登录。错误、网络响应与状态均不输出 key 值。

官方文档：[API keys](https://docs.cloud.google.com/gemini/platform/models/start/api-keys.md.txt) · [Express mode](https://docs.cloud.google.com/gemini/platform/models/start/express-mode.md.txt) · [ADC](https://docs.cloud.google.com/gemini/platform/models/start/gcp-auth.md.txt) · 官方 Python 客户端参考：[google-genai](https://pypi.org/project/google-genai/)

## 安装

1. 将仓库克隆到本机：`git clone https://github.com/notdotof/dsh-Gemini-Platform-API.git`。
2. 在 DSH 的 Plugin Manager 中选择 Add plugin，指向克隆后的目录。
3. 启用插件并重新加载 DSH。

等效 agent 调用：`plugin_manager install_bundle`，`target` 填克隆后的本地目录绝对路径（先克隆再安装）。

## 首次使用

**API key（测试）**：设置 `GOOGLE_API_KEY`（或其他受支持名称）后重新加载插件，`gemini_generate` 与 `gemini_models` 即可使用；只走 API key 时无需 ADC、gcloud 或 project（standard 模式需要显式 project）。模型选择器仍需 ADC，或 provider 可读的 key：环境变量 `GOOGLE_CLOUD_API_KEY` 或 DSH 凭据记录中的 key。可用 `node scripts/setup.mjs --smoke` 在当前环境验证一次真实调用（脚本没有 API key 命令行参数）。

**ADC（生产推荐）**：已有 gcloud ADC（或 `GOOGLE_APPLICATION_CREDENTIALS` 指向的 ADC JSON）时直接可用：插件自动识别项目与位置（默认 `global`），并把 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / `GOOGLE_APPLICATION_CREDENTIALS` 合并写入 DSH 凭据记录 `llm-pi-ai/google-vertex`。重新加载后，模型选择器与工具即可使用。

尚未登录时，任选一种：

1. 在 DSH 中让 agent 调用 `gemini_auth`，`action: login`（打开浏览器完成 Google 账号授权，需本机已安装 `gcloud`）。
2. 在仓库目录运行 `node scripts/setup.mjs`（`--help` 查看参数；`--login` 强制重新登录，`--smoke` 附带一次真实调用）。脚本运行在 DSH 之外、没有 DSH 凭据服务，不会写入 `llm-pi-ai/google-vertex`；成功后请在 DSH 中重新加载插件，或调用 `gemini_auth` 的 `refresh` 动作补写凭据记录。

自动检测不到项目时：运行 `node scripts/setup.mjs --project <PROJECT_ID>`，或执行 `gcloud config set project <PROJECT_ID>`；也可在插件配置中显式填写 `project`。

## 使用

**模型选择器**：在模型选择器中选择 `Gemini Platform (GCP)` 分组，再选模型对话。

**工具**：直接让 agent 调用。

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `gemini_generate` | 单轮文本生成 | `prompt`（必填），`model`、`system`、`temperature`、`maxOutputTokens`（均可选） |
| `gemini_models` | 实时查询模型目录 | `scope`：`chat`（默认）/ `gemini` / `all`；`search`；`limit`（默认 100，最大 300） |
| `gemini_auth` | 检查 / 登录 / 刷新 | `action`：`status`（默认）/ `login` / `refresh` |

常见流程：让 agent 先用 `gemini_models` 列出模型，再用 `gemini_generate` 调用。`gemini_generate` 接受任何目录返回的模型 ID（不带 `models/` 前缀）。工具统一返回 JSON：成功含 `ok: true`，失败含 `ok: false` 与 `error`（`code` / `message` / 可选 `hint`）。

## 模型

- **模型选择器**：显示 provider 行显式列出的 18 个聊天模型：`gemini-3.8-flash`、`gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.5-flash`、`gemini-3.5-flash-lite`、`gemini-3.1-pro-preview`、`gemini-3.1-flash-lite`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-2.5-flash`、`gemini-2.5-flash-lite`、`gemini-3-pro-preview`、`gemini-4-argon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-neon`、`gemini-3.1-pro-preview-customtools`、`gemini-robotics-er-2-preview`。其中 14 个继承 pi-ai `google-vertex` 目录字段，`gemini-2.5-*` 与 `gemini-3-pro-preview` 使用 provider 行默认参数（context 1,000,000 / maxTokens 65,536 / input text,image）。
- **只支持会话模型**：DSH 聊天模型选择器仅支持 chat / `generateContent` 文本模型；image、audio、embedding、live、transcribe 等模型不是会话模型，不会出现在选择器；其他目录聊天模型用 `gemini_models` 查询，再用 `gemini_generate` 调用。
- **可用性提醒**：GCP 目录列出的 publisher 模型不一定对每个项目/区域可用——`gemini-2.5-*` 与 `gemini-3-pro-preview` 在部分项目的 `global` / `us-central1` 直接探测中返回 `404 NOT_FOUND`；显示在选择器中不代表当前项目可调用，以实际请求为准，优先使用默认的 `gemini-3.8-flash`。
- **`gemini_models`**：实时目录，数量随 Google 上下架变化；express key 的目录支持可能有限，ADC 或带显式 project 的 standard key 可获取完整目录。
- **`gemini_generate`**：可调用 `gemini_models` 返回的任意聊天模型（不带 `models/` 前缀）；选择器之外的更多模型走 `gemini_models` + `gemini_generate`。

## 配置

`cordis.patch.yml` 默认无需填写 `project` 或 `location`。以下只是其中 `gemini-platform` 插件行的片段（provider 行略），不是完整 patch 文件，请勿整段直接粘贴覆盖：

```yaml
id: gemini-platform
name: dsh-gemini-platform-api
config:
  # authMode: auto             # auto | adc | apiKey（默认 auto：有 key 用 key，否则 ADC）
  # apiKeyMode: auto           # auto | express | standard（auto：有显式 project 用 standard，否则 express）
  # apiKeyEnv: GOOGLE_API_KEY  # 可选：优先读取的环境变量 / DSH 凭据名
  # project: my-gcp-project    # 可选，默认自动检测
  # location: global           # 可选，默认 global
  # adcPath: /path/to/adc.json # 可选，默认自动发现
  defaultModel: gemini-3.8-flash
  timeoutMs: 120000
  defaultMaxOutputTokens: 8192
```

- `project` 检测顺序：插件配置 > 凭据/环境变量 `GOOGLE_CLOUD_PROJECT`、`GCLOUD_PROJECT` > ADC `quota_project_id` / `project_id` > `gcloud config get project`。
- `adcPath` 检测顺序：插件配置 > 凭据/环境变量 `GOOGLE_APPLICATION_CREDENTIALS` > 平台默认 ADC 路径；支持 `authorized_user` 与 `service_account`。
- 凭据记录 `llm-pi-ai/google-vertex` 自动维护：只写入或更新 `GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION`、`GOOGLE_APPLICATION_CREDENTIALS` 三个 env 键，合并保留已有 env 键与已有 `key` 字段；插件本身不写入 API key。提供方使用 DSH 内置 `google-vertex` 协议。
- `gemini-platform-provider` 行显式列出上述 18 个模型，并设置默认参数 `defaultContextWindow: 1000000`、`defaultMaxTokens: 65536`、`defaultInput: [text, image]`；pi-ai 目录中已有的模型继承目录字段，目录未描述的新模型使用这些默认值。
- `retryPolicy`：`maxRetries: 2`、`initialDelayMs: 1250`、`jitterRatio: 0.2`、`maxDelayMs: 10000`。遵循官方重试建议：最多重试 2 次、初始延迟 ≥1 秒的指数退避。

## 故障排查

| HTTP / 错误 | 原因与处理 |
| --- | --- |
| `400 INVALID_ARGUMENT / FAILED_PRECONDITION` | 请求未通过 API 校验、超出模型输入/token 限制、模型需要 allowlist 或被组织策略禁止；阅读 API message，修正模型 ID、token 与 `temperature` / `maxOutputTokens` 等参数或更换模型。 |
| `401 UNAUTHENTICATED` | OAuth token 或 API key 缺失、无效或过期：检查 ADC / `GOOGLE_APPLICATION_CREDENTIALS` 或 API key（`GOOGLE_API_KEY` 等）；用 `gemini_auth` 的 `status` / `login` / `refresh` 重新认证，gcloud 用户可运行 `gcloud auth print-access-token` 验证令牌。 |
| `403 PERMISSION_DENIED` | 权限或配置不足：确认所需 API 已启用、账号具备 IAM 权限（如 `roles/aiplatform.user`）、服务账号与 P4SA 可访问引用的资源；检查计费、配额项目（`x-goog-user-project`）及 API key restrictions。 |
| `404 NOT_FOUND` | 模型、项目、位置或 URL 资源不存在；用 `gemini_models` 查模型 ID，检查 `project` / `location`（生成请求始终使用 `aiplatform.googleapis.com` 主机），express key 目录支持可能有限。 |
| `429 RESOURCE_EXHAUSTED` | 可能是 API 配额超限、共享服务器容量不足，或 `logprobs` 达每日上限。检查配额；等待数秒后重试（最多 2 次、初始延迟 ≥1 秒的指数退避，见 `retryPolicy`）；持续数小时联系 Google Cloud 支持；需保障容量可考虑 Provisioned Throughput（PT）。Gemini 4 系列尤常因共享容量返回 429，优先用 `gemini-3.8-flash`。 |
| `499 CANCELLED` | 客户端在 API 返回前取消了请求；本地工具取消返回 `ABORTED`，否则检查调用方 deadline 与取消设置后重试。 |
| `500 UNKNOWN / INTERNAL` | 服务内部过载或依赖故障；等待数秒后按指数退避重试，持续存在联系支持。 |
| `503 UNAVAILABLE` | 服务临时不可用；等待数秒后按指数退避重试，持续存在联系支持。 |
| `504 DEADLINE_EXCEEDED` | 请求未在 deadline 内完成；调大插件 `timeoutMs`（工具超时会保留 60 秒余量）或移除过短的客户端 deadline，再缩短 prompt 或改用可靠模型重试。 |
| `AUTH_MISSING` | `authMode` 为 `apiKey`（或 `auto` 且无 ADC）时未找到 key；设置 `GOOGLE_API_KEY` 或改用 `authMode: adc`。 |
| `CONFIG_ERROR`（standard key） | standard 模式需要显式 project：设置 `project` 或 `GOOGLE_CLOUD_PROJECT`，或改用 `apiKeyMode: express`。 |
| 缺少凭据 / 未登录 | 调用 `gemini_auth` 的 `login`，或运行 `node scripts/setup.mjs` 完成浏览器授权；API key 模式则设置 `GOOGLE_API_KEY`。 |

官方文档：[API 错误与处理](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/api-errors) · [重试策略](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/retry-strategy) · [配额与限制](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/quotas) · [429 与 Provisioned Throughput](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deploy/error-code-429)

## 安全与隐私

- ADC 文件保存在本机，由 gcloud 或你指定的 JSON 管理；插件不持久化 API key、token 或私钥，也不会把 key 写入 `llm-pi-ai/google-vertex`。
- API key 仅从 DSH 凭据 / 环境变量读取；状态、错误与日志中的 key 会被脱敏。
- 提示词与系统指令会发送到 Google Cloud 处理；插件对 DSH 凭据记录只写入或更新上述三个 env 键（project / location / ADC 路径），不写入 key。
- 按官方建议收紧 API key 限制，不要把 key 提交到源码管理。

## 限制

- `gemini_generate` 为单轮文本调用；多轮对话请走模型选择器。
- 模型选择器只展示 provider 行列出的 18 个聊天模型；express key 仅支持官方文档列出的部分模型，模型目录支持也可能有限。
- API key 路径按官方文档实现，构建时未用真实 key 实测。
- Gemini 4 系列的 429 常来自共享容量；优先使用 `gemini-3.8-flash`。

## 开发

```bash
node scripts/smoke.mjs         # 真实 API 冒烟测试（遵循 authMode；API key 从环境读取）
node scripts/setup.mjs --help  # 初始化脚本用法
```

## English

A DSH plugin that exposes an 18-model Gemini Platform chat catalog as the **Gemini Platform (GCP)** model selector group (the explicit provider list in `cordis.patch.yml`; the chat selector supports chat/generateContent text models only, and some listed models may return 404 when unavailable to the project/region), plus three tools: `gemini_generate` (single-turn text), `gemini_models` (live model catalog), and `gemini_auth` (status/login/refresh). Authenticate with Application Default Credentials (recommended for production) or an optional Google Cloud API key for testing — set `GOOGLE_API_KEY` (also `GOOGLE_CLOUD_API_KEY` / `GEMINI_API_KEY`, or a custom `apiKeyEnv` in config). Config: `authMode: auto|adc|apiKey` (default `auto`: key if present, else ADC), `apiKeyMode: auto|express|standard` (default `auto`: standard only with an explicit project, else express). Express keys call the projectless endpoint; standard keys require project + location (default `global`); both send `x-goog-api-key`. API keys are read from DSH credentials or the environment and never persisted by the plugin; status and errors redact them. The model selector uses DSH's native `google-vertex` route, which reads `GOOGLE_CLOUD_API_KEY` or a DSH credential key (express-style); tools support both key modes. All model requests go only to the GCP Gemini Platform API at `aiplatform.googleapis.com` (formerly Vertex AI / Agent Platform), including the GCP express/standard API key endpoints; it uses neither the Gemini Developer API / AI Studio nor any third-party proxy. Requires DSH 0.3.0-rc.2+; zero npm dependencies.

## License

[MIT](LICENSE) © 2026 dsh-Gemini-Platform-API contributors
