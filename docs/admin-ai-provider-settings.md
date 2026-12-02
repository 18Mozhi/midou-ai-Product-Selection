# 管理员 AI 服务配置

## 使用

超级管理员进入“Cookie 与登录”后选择“AI 服务配置”，或打开 `/platform-admin/credentials?section=ai`。
填写实际供应商名称、OpenAI 兼容 API 基础地址（包含供应商要求的 `/v1`，不包含 `/chat/completions`）、模型 ID、密钥及请求超时。
供应商名称只用于识别；不预置、猜测接口或模型。不支持非 OpenAI 兼容协议，不自动选择备用供应商。
确认该服务在中国境内处理业务数据且有权使用后，点击“保存并启用”。切换地址时必须重新输入新供应商密钥，或明确选择无需密钥；同地址留空保留原密钥。
密钥始终不回显，不存浏览器本地存储，不发送给普通用户。写入后密码框清空。

“检查已保存接口与模型列表”由用户显式触发一次 `GET /models`，不发送业务正文、不调用推理或启动模型。
接口可达、模型列出与推理成功是不同门槛；服务若不支持模型列表，检查失败不代表推理必然失败。
真实推理与业务恢复仍需单独核验，保存不会重放死信、解除来源熔断或启动采集。
保存失败、断网或版本冲突时先重新读取核对，不能自动重试写入或覆盖别人修改。

## 权限与持久化

GET/PUT `/api/v1/platform/ai-provider-settings` 和 POST `/api/v1/platform/ai-provider-settings/check` 均要求会话及 `platform:superadmin`；写入和检查要求同源。
`expectedVersion` 乐观锁和独占文件写锁防止覆盖。PUT 原子替换加密文件，成功回执来自重新解密读取。
平台审计先记录 `ai_provider.configuration_change_requested`（只含预期版本，无密钥）；加密配置保存实际管理员、时间、版本和对应审计 ID。请求审计不冒称配置已生效，实际版本以读取回执为准。
AES-256-GCM 复用现有 `CREDENTIALS_MASTER_KEY` 与 `CREDENTIALS_MASTER_KEY_VERSION`。文件版本也在密文中校验；密钥轮换需按现有受控流程处理该文件，不能直接更换主密钥后静默回退。
正式路径固定 `/www/wwwroot/ai选品/config/ai-provider-settings.json`，文件权限 0600、真实普通单链接文件。配置目录必须已经存在、由运行身份受限管理；不创建新生产根目录、不创建备份。
仅文件不存在时使用原环境 `AI_BASE_URL`、`AI_MODEL`、`AI_API_KEY`、`AI_TIMEOUT_MS`。文件损坏、权限错误、密钥错误均失败关闭，不能偷偷调用旧供应商。
本地可用 `AI_PROVIDER_SETTINGS_FILE` 指向已存在的私有测试目录；正式环境拒绝其他路径。不要提交配置文件或包含密钥的真实环境文件。

## 执行链

Node Worker 的情报关联、竞品标题、自动选品主品及货源分类、兼容 AI 分析，均在工作项开始时固定供应商/地址/模型/密钥/超时快照。
在途模型名称和审计指纹与实际请求保持一致，下一项读取新配置。模型连通性准入在版本变化时立即丢弃旧探测结果。
配置只改变 AI 传输，不改变 schema、引用检查、评分事实、租约、并发或重试次数。超时可设 1000–300000 毫秒，实际调用仍取配置与原任务租约安全上限的较小值。
管理员配置的传输逐次解析并固定已校验 IPv4 地址，保留 TLS 主机名；禁止重定向、URL 凭证、查询参数、回环/链路本地/元数据等地址，公网必须 HTTPS。HTTP 仅允许 RFC1918 私网服务；当前不支持 IPv6。
不自动管理 AI 服务或访问 AI 节点。本次仅本地开发，无生产发布；初次部署需要同版本 Node/前端发布及既有维护门禁，后续后台保存配置动态生效，无需重启 Node 或 Python。

## 本地验证

`npm run build:credentials && npm run build:api && npm run build:worker && npm run typecheck:web`

`node --test tests/unit/admin-ai-provider-settings.test.mjs`

浏览器测试 `tests/e2e/admin-ai-provider-settings.spec.ts` 使用本地夹具，不连接业务数据库或真实供应商；不得将其冒充正式推理验收。
