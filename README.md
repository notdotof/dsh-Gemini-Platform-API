# dsh-Gemini-Platform-API

[![GitHub repo](https://img.shields.io/badge/GitHub-notdotof%2Fdsh--Gemini--Platform--API-181717?logo=github)](https://github.com/notdotof/dsh-Gemini-Platform-API)

> 用 ADC 或 API key 一键把 Gemini Platform API 接入 DeepSeek Harness：支持官方多区域端点路由与自动故障转移（`global` / `us` / `eu`），提供模型选择器与生成/目录/认证工具。

**English:** Connect Google Cloud's Gemini Platform API (formerly Vertex AI) to DeepSeek Harness — pick Gemini chat models in the model selector, call models via tools, and fail over automatically across official multi-regions (`global` / `us` / `eu`) on 429/500/503/network resets. Authenticate with ADC (recommended for production) or an optional API key for testing.

DeepSeek Harness (DSH) **0.3.0-rc.2+** · v0.4.0 · MIT · 零 npm 依赖 · ADC（推荐）或可选 API key

## 功能

| 能力 | 说明 |
| --- | --- |
| 模型选择器 `Gemini Platform (GCP)` | 通过 DSH 内置 `google-vertex` 协议展示 pi-ai 内置目录的 14 个 Gemini 聊天模型，支持多区域自动轮转 |
| `gemini_generate` | 单轮文本生成，可调用任意已发现的聊天模型 ID；返回实际命中的 `location`（express key 除外） |
| `gemini_models` | 实时查询 Gemini Platform 模型目录：`scope`、`search`、`limit` |
| `gemini_auth` | `status` / `login` / `refresh`：查看认证与当前活跃 `location` / `autoFailover`、建立 ADC、刷新检测 |
| 自动检测与凭据维护 | 自动检测项目与位置，将 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / `GOOGLE_APPLICATION_CREDENTIALS` 合并写入 `llm-pi-ai/google-vertex`（保留已有 env 与 `key`） |

## API 范围与多区域自动故障转移

所有模型请求只发往 **GCP Gemini Platform API**（曾用名 Vertex AI / Agent Platform），不使用 Gemini Developer API / AI Studio，也不经过第三方 proxy；插件为纯 Node / DSH bundle，无需 Python。

**官方端点主机映射**（ADC 与 standard API key；express API key 始终走无项目端点 `https://aiplatform.googleapis.com`）：

| 位置 | 官方 API 主机 |
| --- | --- |
| `global`（默认） | `https://aiplatform.googleapis.com` |
| `us` | `https://aiplatform.us.rep.googleapis.com` |
| `eu` | `https://aiplatform.eu.rep.googleapis.com` |
| 单区域（如 `us-central1`、`europe-west2`、`asia-southeast1`） | `https://{location}-aiplatform.googleapis.com` |

**重试与多区域故障转移**（默认 `autoFailover: true`，模型选择器 `mode: always` 无限循环重试，`gemini_generate` 最多重试 10 次）：

- **触发条件**：遇到 HTTP `408`、`429`、`5xx` 或瞬时连接重置（如 `ECONNRESET` / `fetch failed`）时触发；不重试 `400` / `401` / `403` / `404` / 本地取消。根据官方 [Standard PayGo](https://docs.cloud.google.com/gemini/platform/models/consumption-options/paygo/standard.md.txt) 文档，PayGo 下的 `429 RESOURCE_EXHAUSTED` 是共享资源池瞬时争用而非固定配额耗尽，需要指数退避重试；同时 `global` 拥堵时 `us`/`eu` 往往有余量。
- **`gemini_generate`**：默认开启 `autoFailover: true`，遇到瞬时错误时跨 `global` → `us` → `eu` 循环退避重试最多 10 次（共 11 次尝试，1s 起步、10s 上限指数退避；`gemini-4-argon` 额外附带 `europe-west2`、`asia-southeast1` 候选）；主区域 429 后若备选区域返回 404，会跳过该 404 区域并保留原始 429 错误。如需数据驻留，显式配置 `location` 或设 `autoFailover: false` 即可固定单区原地重试。express API key 无位置概念，仅原地重试不切换区域。
- **模型选择器 `Gemini Platform (GCP)`**：默认（未固定区域时）挂载 `llm/stream` 监听器，在流首包前遇到 `RATE_LIMIT` / `TRANSPORT` / `SERVER` / `QUOTA`（408/429/5xx/`ECONNRESET`）时，自动轮转 ADC 凭据记录 `llm-pi-ai/google-vertex` 中的 `GOOGLE_CLOUD_LOCATION`（`global` → `us` → `eu`；`gemini-4-argon` 含 `europe-west2`、`asia-southeast1` 循环候选），配合 `retryPolicy`（`mode: always`，无限重试直到成功或用户取消；1s 起步、10s 上限）切到下一区域。轮转使用 compare-and-set：只有记录仍等于本次失败尝试所用的 location 时才推进，因此多个并发请求同时失败不会跳过候选区。显式固定 `location` 或设 `autoFailover: false` 时不挂载监听器、零额外开销；永不修改 `key` 字段。
- **关于无限重试（`mode: always`）**：模型选择器默认使用 `mode: always`（不限制重试次数、单次退避封顶 10s），无论 `RATE_LIMIT`、`QUOTA`、`TRANSPORT` 还是 `SERVER` 都会持续轮转重试直至成功或手动取消；若想限制次数（例如最多 10 次），可在 profile 的 provider 行改回 `mode: normal` + `maxRetries: 10`（同时显式加上 `retryableCodes`）。`gemini_generate` 单次工具调用仍最多重试 10 次（避免工具调用超时卡死）。
- **Global-only 预览模型保护**：`*-preview`、`*customtools*`、`*robotics*`（如 `gemini-3.1-pro-preview`、`gemini-3-flash-preview`）仅在 `global` 可用、在 `us`/`eu` 会返回 404，因此始终固定在 `global`；调用前若凭据记录曾被轮转到其他区域，会自动恢复 `GOOGLE_CLOUD_LOCATION: global`。
- **关于 Gemini 4 容量的坦诚说明**：多区域故障转移可缓解单一资源池拥堵（例如 `global` 429 而 `us`/`eu` 有余量）并自动恢复瞬时 `ECONNRESET`；但当所有共享池同时返回 `429 RESOURCE_EXHAUSTED` 时，上游容量仍会限制 Gemini 4，日常稳定使用请优先选 `gemini-3.8-flash` 或购买 Provisioned Throughput（PT）。

官方文档：[Gemini Platform 概览](https://docs.cloud.google.com/gemini/platform?hl=zh-cn) · [端点与位置规范](https://docs.cloud.google.com/gemini/platform/resources/locations.md.txt)

## 认证：ADC 或 API key

官方建议：**测试用 API key，生产用 ADC**。若组织策略不允许 API key，请用 ADC：`authMode: auto` 无 key 时自动回退到 ADC（也可设 `authMode: adc`）。

- **创建与设置**：`@gmail.com` 可在 [Express mode](https://console.cloud.google.com/expressmode) 获取 express key；已有结算账号可创建 standard key。设置环境变量或 DSH 凭据 `GOOGLE_API_KEY`（工具按 `apiKeyEnv` > `GOOGLE_API_KEY` > `GOOGLE_CLOUD_API_KEY` > `GEMINI_API_KEY` 依次检查，优先读 DSH 凭据再读环境并 trim；非法头字符跳过）。**不要把 key 写进插件配置、`llm-pi-ai/google-vertex` 或仓库**。
- **临时设置**：bash/zsh 用 `export GOOGLE_API_KEY="<YOUR_API_KEY>"`；PowerShell 用 `$env:GOOGLE_API_KEY = "<YOUR_API_KEY>"`。

| 配置 | 取值 | 说明 |
| --- | --- | --- |
| `authMode` | `auto`（默认）/ `adc` / `apiKey` | `auto` 有 key 用 key，否则 ADC；`adc` 强制 ADC；`apiKey` 缺 key 报 `AUTH_MISSING` |
| `apiKeyMode` | `auto`（默认）/ `express` / `standard` | `auto` 仅在配置或 DSH 凭据/环境显式给了 project（`project` / `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`）时走 standard，否则 express；ADC/gcloud project 不参与此选择 |
| `apiKeyEnv` | 可选 | 优先读取的自定义环境变量 / DSH 凭据名（合法标识符） |

- **请求形态**：Express key 走无项目端点 `https://aiplatform.googleapis.com/v1/publishers/google/models/{MODEL}:generateContent` + `x-goog-api-key`；Standard key 走按位置映射的 `{HOST}/v1/projects/{PROJECT}/locations/{LOCATION}/publishers/google/models/{MODEL}:generateContent` + `x-goog-api-key` + `x-goog-user-project`。
- **模型选择器与状态**：DSH 原生 `google-vertex` 路由读取 `GOOGLE_CLOUD_API_KEY` 或 DSH 凭据 `key`（express 风格），生产仍推荐 ADC。`gemini_auth` 的 `status` 返回脱敏的 `apiKey`（`present`/`source`/`mode`）、`authMode`、`effectiveAuth`、`location`（`gemini_generate`/`gemini_models` 下次会用的位置）、`selectorLocation`（模型选择器 provider 记录当前保存的位置，可能因自动故障转移不同）与 `autoFailover`；`refresh` 重检并维护 ADC 记录；`login` 仅做 ADC 登录。错误与状态均对 key 脱敏。

官方文档：[API keys](https://docs.cloud.google.com/gemini/platform/models/start/api-keys.md.txt) · [Express mode](https://docs.cloud.google.com/gemini/platform/models/start/express-mode.md.txt) · [ADC](https://docs.cloud.google.com/gemini/platform/models/start/gcp-auth.md.txt) · 官方 Python 客户端：[google-genai](https://pypi.org/project/google-genai/)

## 安装与首次使用

1. 克隆仓库：`git clone https://github.com/notdotof/dsh-Gemini-Platform-API.git`。
2. 在 DSH Plugin Manager 选择 Add plugin 指向克隆目录，启用并重新加载 DSH（等效 agent 调用：`plugin_manager install_bundle`，`target` 填克隆目录绝对路径）。
3. **API key（测试）**：设置 `GOOGLE_API_KEY` 后重载，`gemini_generate` / `gemini_models` 即可使用（模型选择器需 ADC 或 `GOOGLE_CLOUD_API_KEY` / DSH 凭据 `key`）；可用 `node scripts/setup.mjs --smoke` 冒烟验证（无 key 命令行参数）。
4. **ADC（生产推荐）**：已有 gcloud ADC 或 `GOOGLE_APPLICATION_CREDENTIALS` 时自动检测项目与 `global` 并写入 `llm-pi-ai/google-vertex`；未登录时调用 `gemini_auth` `action: login`（需本机 `gcloud`），或在仓库运行 `node scripts/setup.mjs`（`--login` / `--smoke` / `--project <ID>`；在 DSH 外运行不写凭据记录，完成后请在 DSH 重载或执行 `gemini_auth` `refresh`）。

## 使用

在模型选择器中选 `Gemini Platform (GCP)` 对话，或让 agent 调用工具（统一返回 JSON：成功含 `ok: true`，失败含 `ok: false` 与 `error`）：

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `gemini_generate` | 单轮文本生成（成功含 `location` 字段） | `prompt`（必填），`model`、`system`、`temperature`、`maxOutputTokens`（可选） |
| `gemini_models` | 实时查询模型目录 | `scope`：`chat`（默认）/ `gemini` / `all`；`search`；`limit`（默认 100，最大 300） |
| `gemini_auth` | 检查 / 登录 / 刷新 | `action`：`status`（默认）/ `login` / `refresh` |

## 模型

- **模型选择器（14 个内置模型）**：展示 DSH 内置 pi-ai `google-vertex` 目录的 14 个聊天模型：`gemini-3-flash-preview`、`gemini-3.1-flash-lite`、`gemini-3.1-pro-preview`、`gemini-3.1-pro-preview-customtools`、`gemini-3.5-flash`、`gemini-3.5-flash-lite`、`gemini-3.6-flash`、`gemini-3.7-flash`、`gemini-3.8-flash`、`gemini-4-argon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-neon`、`gemini-robotics-er-2-preview`。
- **已验证稳定模型**：`gemini-3.8-flash`（默认）、`gemini-3.7-flash`、`gemini-3.5-flash`、`gemini-3.5-flash-lite`、`gemini-3.1-pro-preview`、`gemini-3.1-flash-lite`。
- **404 提醒**：内置 14 个模型中的 `gemini-3.6-flash` 在部分项目上可能返回 `404 NOT_FOUND`；`gemini-2.5-*` 与 `gemini-3-pro-preview` 在部分项目探测中也返回 404，因此未加入选择器。
- **范围与发现**：选择器仅包含 chat / `generateContent` 文本模型（不含 image/audio/embedding/live/transcribe）；其他目录聊天 ID 可先用 `gemini_models` 查询再用 `gemini_generate` 调用（不带 `models/` 前缀）。express key 目录支持可能有限。

## 配置

`cordis.patch.yml` 默认无需填写 `project` 或 `location`。以下仅展示 `gemini-platform` 插件行片段（provider 行略，请勿整段覆盖）：

```yaml
id: gemini-platform
name: dsh-gemini-platform-api
config:
  # authMode: auto                    # auto | adc | apiKey（默认 auto）
  # apiKeyMode: auto                  # auto | express | standard（默认 auto）
  # apiKeyEnv: GOOGLE_API_KEY         # 可选：优先读取的环境变量 / DSH 凭据名
  # project: my-gcp-project           # 可选，默认自动检测
  # location: global                  # 可选，默认 global（显式固定时关闭选择器自动轮转）
  # adcPath: /path/to/adc.json        # 可选，默认自动发现
  # autoFailover: true                # 默认 true（跨 global -> us -> eu 循环重试）；设为 false 固定单区原地重试
  # fallbackLocations: [global, us, eu] # 可选：自定义故障转移候选区域列表
  defaultModel: gemini-3.8-flash
  timeoutMs: 120000
  defaultMaxOutputTokens: 8192
```

- `project` 检测顺序：插件配置 > 凭据/环境 `GOOGLE_CLOUD_PROJECT`、`GCLOUD_PROJECT` > ADC `quota_project_id` / `project_id` > `gcloud config get project`。
- `adcPath` 检测顺序：插件配置 > 凭据/环境 `GOOGLE_APPLICATION_CREDENTIALS` > 平台默认 ADC 路径；支持 `authorized_user` 与 `service_account`。
- 凭据记录 `llm-pi-ai/google-vertex` 自动维护：只写入或更新 `GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION`、`GOOGLE_APPLICATION_CREDENTIALS`，合并保留已有 env 与 `key`；插件不写入 API key。`gemini-platform-provider` 不覆盖 `models` 且不设 route 级 `baseURL`。
- `retryPolicy`：`mode: always`、`initialDelayMs: 1000`、`jitterRatio: 0.2`、`maxDelayMs: 10000`（无限重试 + 1s 起步、10s 上限指数退避，应对 PayGo 共享池 429/ECONNRESET；点击停止或取消即可中止）。

## 故障排查

| HTTP / 错误 | 原因与处理 |
| --- | --- |
| `400 INVALID_ARGUMENT / FAILED_PRECONDITION` | 请求校验失败、超 token/输入限制或受 allowlist / 组织策略限制；读 API message 调整参数或更换模型。 |
| `401 UNAUTHENTICATED` | OAuth token 或 API key 缺失/无效/过期；用 `gemini_auth`（`status`/`login`/`refresh`）或 `gcloud auth print-access-token` 排查，或检查 `GOOGLE_API_KEY`。 |
| `403 PERMISSION_DENIED` | 确认 `aiplatform.googleapis.com` 已启用、具备 `roles/aiplatform.user` 等 IAM 及 P4SA 权限，检查计费、配额项目（`x-goog-user-project`）与 API key restrictions。 |
| `404 NOT_FOUND` | 模型、项目、位置或 URL 不存在；按官方映射检查位置主机（`global` → `aiplatform.googleapis.com`，`us`/`eu` → `aiplatform.{us\|eu}.rep.googleapis.com`，单区域 → `{location}-aiplatform.googleapis.com`），preview/customtools/robotics 模型仅在 `global` 可用；`gemini-3.6-flash` 在部分项目也可能 404，优先用 `gemini-3.8-flash`。 |
| `429 RESOURCE_EXHAUSTED` | Standard PayGo 下多为共享池瞬时争用（也可能是配额超限或 `logprobs` 达每日上限）。默认开启 `autoFailover: true` 在 `global` → `us` → `eu` 间循环指数退避重试最多 10 次（1s 起步、10s 上限）；若设 `autoFailover: false` 或固定 `location` 则原地重试；若所有共享池同时 429，请改用 `gemini-3.8-flash`、检查配额或考虑 Provisioned Throughput（PT）。 |
| `499 CANCELLED` / `500` / `503` | `499` 为客户端取消（本地取消报 `ABORTED`）；`500`/`503` 默认触发退避与多区域故障转移，持续存在联系支持。 |
| `504 DEADLINE_EXCEEDED` | 超出 deadline；调大 `timeoutMs`（工具超时保留 60 秒余量）或缩短 prompt 后重试。 |
| `AUTH_MISSING` / `CONFIG_ERROR` | `apiKey` 模式缺 key 设 `GOOGLE_API_KEY` 或改 `authMode: adc`；standard 模式缺 project 设 `project`/`GOOGLE_CLOUD_PROJECT` 或改 `apiKeyMode: express`。 |

官方文档：[API 错误与处理](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/api-errors) · [重试策略](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/retry-strategy) · [配额与限制](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/quotas) · [429 与 Provisioned Throughput](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deploy/error-code-429)

## 安全与隐私

- ADC 文件保存在本机；插件不持久化 API key、token 或私钥，也不把 key 写入 `llm-pi-ai/google-vertex`（仅维护 project / location / ADC 路径三个 env 键，保留已有 `key`）。
- token 缓存按 ADC 文件内容指纹区分；同一路径重新登录换了 ADC 后会自动取新 token，API 返回 401 时会清空缓存以便下次重取。`inspectAdc` 与 token 读取都按同一顺序跳过无效候选、取第一个有效 ADC。
- API key 仅从 DSH 凭据 / 环境变量读取；状态、错误与日志均自动脱敏。请按官方建议收紧 API key restrictions，勿提交到仓库。
- 提示词与系统指令会发送至 Google Cloud 处理。

## 限制

- `gemini_generate` 为单轮文本调用；多轮对话请用模型选择器。
- 模型选择器仅含 pi-ai 内置 14 个聊天模型（其中 `gemini-3.6-flash` 在部分项目可能 404）；express key 支持的模型与目录可能受限。
- API key 路径按官方文档实现，构建时未用真实 key 实测。
- 多区域故障转移能缓解单池 429 与瞬时 `ECONNRESET`，但无法突破所有共享池同时限流时的 Gemini 4 上游容量上限。

## 开发

```bash
node --test test/*.test.mjs   # 离线单测（无需网络、ADC 或 API key）
node scripts/smoke.mjs         # 真实 API 冒烟测试（遵循 authMode；API key 从环境读取）
node scripts/setup.mjs --help  # 初始化脚本用法
```

## English

A DSH plugin (`v0.4.0`, requires DSH `0.3.0-rc.2+`, zero npm dependencies) that exposes DSH's built-in pi-ai `google-vertex` 14-model chat catalog as the **Gemini Platform (GCP)** model selector group plus `gemini_generate`, `gemini_models`, and `gemini_auth`. All model requests go exclusively to the GCP Gemini Platform API (formerly Vertex AI) using official location host routing (`global` → `aiplatform.googleapis.com`, `us`/`eu` → `aiplatform.{us|eu}.rep.googleapis.com`, single-region → `{location}-aiplatform.googleapis.com`; express API keys stay projectless on `aiplatform.googleapis.com`). By default (`autoFailover: true`), transient errors (HTTP 408/429/5xx or `ECONNRESET`) rotate across `global` → `us` → `eu` (plus `europe-west2` / `asia-southeast1` for `gemini-4-argon`) in a cycle with 1s-base, 10s-cap exponential backoff — the model selector uses `mode: always` (unbounded retries until success or cancellation), while `gemini_generate` caps retries at 10 — matching Standard PayGo guidance where 429 is transient shared-pool contention and `us`/`eu` often have spare capacity when `global` is congested — while keeping global-only preview/customtools/robotics models on `global`. Set an explicit `location` or `autoFailover: false` to pin a single region for data residency. Multi-region failover helps when one pool is congested, though Gemini 4 remains subject to upstream capacity if all shared pools return 429 (prefer `gemini-3.8-flash` or Provisioned Throughput; note `gemini-3.6-flash` may 404 on some projects). Supports ADC (recommended) or optional `GOOGLE_API_KEY` (`authMode`, `apiKeyMode`, `apiKeyEnv`); keys are never persisted and always redacted.

## License

[MIT](LICENSE) © 2026 dsh-Gemini-Platform-API contributors
