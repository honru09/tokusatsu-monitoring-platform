# MegaSeek (`deepseek-v4.1-flash`) 主 AI 迁移说明

## 1. 变更摘要

- **默认主模型切换**：`ai-config.ts` 新增 `megaseek` provider（模型 `deepseek-v4.1-flash`，成本档 `free`，纯文本模态）并设为默认主 provider；智谱 `zhipu`（`glm-5.3-flash`）保留为可切换回退与视觉能力提供方。
- **Provider 运行时配置**：`ai-provider-registry.ts` 新增 `megaseek` 规格：
  - 接口默认 `https://api.megaseek.dev/v1`，域名白名单锁定 `api.megaseek.dev`。
  - 请求头自动附带浏览器式 `User-Agent`，避免 Cloudflare 403 (error 1010)。
  - 请求体剥离 `response_format` 及智谱专属 `thinking` / `reasoning_effort`，依靠 prompt 约束 JSON + 现有 `cleanJson` 剥离代码围栏 + 服务端 schema 校验。
- **路由与视觉降级**：`ai-router.ts` 与 `ai-gateway.service.ts` 默认路由到 `megaseek`：
  - 带图 `product_identification`（`complex_analysis`）在无视觉 provider 时自动降级为纯文本路径（剥离 `imageUrls`），绝不向 MegaSeek 发送 `image_url`。
  - 必须看图的 `image_analysis` 在无视觉 provider 时返回软失败 `AI_VISION_DEFERRED`（`deferred: true`），crawler `processClassification` 捕获后直接延后返回而不崩溃。
- **额度策略（`megaseek.policy.ts`）**：
  - 替代智谱赠送包逻辑，按 UTC 0 点日界追踪每日 `100,000,000` token 上限，去掉到期停摆逻辑对 MegaSeek 的适用。
  - 输出预算 `maxTokens` 上限放宽至 `16,384` 并提高下限，防止 reasoning 挤占输出导致 `content` 为空（`finish_reason=length`）。
  - 每日额度使用达到 80% 时，后台低优先级任务自动软失败降级（`AI_BACKGROUND_QUOTA_DEGRADED`），实时与高优先级任务不受影响。
- **网关限流与重试（`ai-gateway.service.ts`）**：
  - 泛化原 `provider.id === "zhipu"` 硬编码分支。
  - 节流改为全网关双令牌桶：总限速 `9 req/min`、并发 `3`；后台任务最多占 `7 req/min`，为实时任务（`assistant_chat`、`product_identification`、交互翻译）预留 `2 req/min` 配额并在并发队列中优先调度。
  - MegaSeek 遇 HTTP `429` 退避 `60s` 重试 1 次；超时 / 5xx 重试 2 次后软失败。
- **全任务放开与数据分级（`product-ai.service.ts`）**：
  - 放开全部 `ProductAiOperation`（含 `procurement_filter`、`automatic_classification`、`price_judgement`、`product_identification`、`title_parsing`、`translation`、`image_analysis`）及扩展作用域（`seller_analysis`、`bundle_negotiation`），`AI_EXTENDED_SCOPES_ENABLED` 默认开启。
  - `user_private` / `sensitive_image` 数据默认禁止发送给第三方中转 MegaSeek（`MEGASEEK_PRIVATE_DATA_AUTHORIZED=false`），若配置了已授权的回退 provider（如智谱）则走回退，否则返回软失败 `AI_GATEWAY_DATA_POLICY_BLOCKED`（`deferred: true`）。
- **批量翻译提速与配置清理**：
  - 标题翻译批量默认从 `2` 提升到 `30`/批（上限 50），详情翻译批量默认从 `2` 提升到 `8`/批（上限 12）。
  - Worker 默认队列 RPM 调整为：`TITLE_TRANSLATION_RPM=3`、`DETAIL_TRANSLATION_RPM=2`、`IMAGE_CLASSIFICATION_RPM=2`（总和与网关 7/min 后台配额对齐）。
  - 更新 `.env.example` 与 `render.yaml`，清理 `render.yaml` 中已废弃的多 provider 遗留变量（`BAI_*` / `OVO_*` / `GEMINI_*` / `CLOUDFLARE_*` 等）。

---

## 2. 部署需填写的环境变量

在 API 服务（如 Render `tokusatsu-monitor-api` 或本地 `.env`）填写：

| 变量名 | 说明 | 推荐值 / 必填 |
| --- | --- | --- |
| `MEGASEEK_API_KEY` | MegaSeek API 密钥（`sync: false`，仅配置在 API 服务） | **必填**（生产控制台填写） |
| `MEGASEEK_API_URL` | MegaSeek OpenAI 兼容基地址 | `https://api.megaseek.dev/v1` |
| `MEGASEEK_API_TIER` | 成本档位 | `free` |
| `MEGASEEK_DAILY_TOKEN_LIMIT` | 每日 token 上限（UTC 0 点重置） | `100000000` |
| `MEGASEEK_PRIVATE_DATA_AUTHORIZED` | 是否允许发送 `user_private`/`sensitive_image` 数据 | `false`（默认关闭） |
| `AI_PROVIDER_ORDER` | Provider 优先级顺序 | `megaseek,zhipu` |
| `AI_EXTENDED_SCOPES_ENABLED` | 启用扩展作用域（卖家分析、合并议价等） | `true` |
| `ZHIPU_API_KEY` | 可选回退 / 视觉模型密钥 | 可选（不填则仅跑 MegaSeek 纯文本） |

Worker 服务（`tokusatsu-monitor-worker`）保持不持有上游 AI 密钥（`MEGASEEK_API_KEY=""`、`ZHIPU_API_KEY=""`），仅通过 `AI_INTERNAL_TOKEN` 调用 API 网关，并配置：
- `TITLE_TRANSLATION_BATCH_SIZE=30`
- `DETAIL_TRANSLATION_BATCH_SIZE=8`
- `TITLE_TRANSLATION_RPM=3`
- `DETAIL_TRANSLATION_RPM=2`
- `IMAGE_CLASSIFICATION_RPM=2`

---

## 3. 回退方法（切回智谱 `glm-5.3-flash`）

无需改代码，仅通过环境变量即可一键回退：

1. 在 API 服务设置：
   - `AI_PROVIDER_ORDER=zhipu`
   - 确认 `ZHIPU_API_KEY` 已配置且在资源包有效期内
   - 如需恢复智谱旧版严格范围限制，可额外设置 `AI_EXTENDED_SCOPES_ENABLED=false`
2. 如需降低回退后的翻译批次压力，在 Worker 服务将 `TITLE_TRANSLATION_BATCH_SIZE` 调回 `4`（或 `2`）、`DETAIL_TRANSLATION_BATCH_SIZE` 调回 `2`、`TITLE_TRANSLATION_RPM=2`、`DETAIL_TRANSLATION_RPM=1`。
3. 重启 API（及 Worker）服务即可生效；可通过 `GET /ai/resources` 确认当前生效的 provider 与额度状态。
