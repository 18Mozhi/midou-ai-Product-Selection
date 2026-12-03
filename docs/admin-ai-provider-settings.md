# 管理员 AI 服务配置

## 使用

超级管理员从平台后台侧边栏“治理与安全 → AI 服务配置”进入 `/platform-admin/ai-settings`。页面保留后台侧栏、主题、面包屑和移动导航；不需要聊天链接，也不跳到静态独立页。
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

## AI 离线时的独立上线（先设置入口，后完整发布）

经用户明确批准，只通过 `python -B scripts/deploy-account-baota.py --ai-settings-independent` 执行，不允许与迁移、清理、其他 Worker 模块参数合用。
发布器要求干净且与真实远端 main 相同的源码；复用已发布底座 `1b622274a6871d9d1ac3986223359b539a82aa76`，仅替换固定的 17 个 AI 相关编译文件。
状态机只替换 `productionModelAdmission` 模型连通性函数及两条必需导入，原 SQL、租约和其他字节不变；不替换调度器、队列注册表、数据库包、来源模块、Python、环境配置或全局版本号。Worker 入口只启用既有且字节已核实的维护暂停函数，并接入 AI 配置快照，不调并发。
整包发布的严格 `available` 门禁完全保留。独立入口仅在 API、Worker、MySQL/Redis 正常且新鲜调度快照无背压、卡住、快照失败或队列熔断时，允许唯一已观察的 `trend_projection/intelligence_model_unavailable` 降级；其他异常仍拒绝。
沿用原四次连续全零领取暂停与最终复查，只通过宝塔重启 ai选品 Node；Python 身份不变。新模块写入后若结果未知，保留本次暂停并拒绝盲目重试。
最初的悬浮入口和独立页只作过渡，已被后台原生路由取代；不得继续把散列 HTML 地址当作功能入口。普通账号不显示菜单，直接访问也不挂载表单，API 仍单独鉴权。
独立页使用内容散列静态地址，不新增 SPA 路由、Nginx 配置、依赖或服务。完整新版上线后由原生“AI 服务配置”标签替代，不将第一步当作六项改造全部验收。
已有页面的入口资源逐字节随包核对，其他业务模块完整清单前后比对，不创建部署备份或永久 staging。临时上传及写入文件完成后删除。
独立发布回执位于正式端 `runtime/verification/admin-ai-release-<source-sha>.json`，记录真实模块 SHA、Node/Python 身份、停写样本与仍真实的 available/degraded；不存密钥、Cookie 或业务正文。
管理员随后自行配置有权使用且在中国境内处理数据的可用 AI；保存和模型列表检查不能代替真实推理验收。AI 恢复后再推进完整版本、兼容迁移与任务清理的原有门禁。

本地定向验证：`python -B -m unittest discover -s tests/unit -p test_admin_ai_independent_release.py`；`node --test tests/unit/admin-ai-independent-ui.test.mjs tests/unit/admin-ai-provider-settings.test.mjs`。
传输额外覆盖 Node20 all-address DNS 回调；域名只解析 IPv4 A 记录并固定已校验地址，双栈域名无需放行 IPv6。

宝塔面板运行器实测为 Python 3.7.9（不是采集项目的 Python 3.12）；独立发布器须兼容该版本。模块加载也纳入上传文件清理的 finally 边界，只有散列仍匹配的本次上传才可删除。

### 已安装 Node、前端未写入时的精确续行

维护暂停会令到期队列产生真实背压，因此 Node 安装并核对后先恢复本次 owner、验证 Worker 自然运行，再执行不豁免背压的前端健康门禁。不得把维护背压伪装成健康。
如果 Node 已成功安装、前端尚未写入，使用 `python -B scripts/deploy-account-baota.py --ai-settings-independent --ai-settings-resume-receipt RECEIPT.json`。回执必须包含原 source SHA、17 模块原/现 SHA、全量 backend_before、原前端及 release.env SHA、Node/Python 身份、原维护 owner 与连续全零样本。续行逐项精确核对，重新全零复查后只恢复原 owner，最多等待 60 秒真实背压消退；任何真实健康异常仍阻止前端发布，不重复写入后端或重启 Node，不迁移或清理任务。恢复后的自然任务运行不是人工重放死信。

## 后台原生导航修复与纯前端发布

`python -B scripts/deploy-account-baota.py --ai-settings-navigation-only` 只发布管理员 AI 原生页面，不重启 Node/Python，不改变数据库、Cookie、1688、并发或自动采集状态。
发布前先在内存重现正式前端源码 `97078d9a42fe3ad019d02c1c48f94cfb0528b32e` 的 Windows CRLF 构建输入，严格核对原入口 `index-IZmQSTm9.js`、`index-Cj7_me88.css` 及全部原构建资源与正式文件字节一致，再仅加入原生路由目录、组件注册、AI 页框架和表单去重标题及旧入口重定向五处表面。其他未验收的采集/Cookie UI 仍使用旧版源码，不随本次打包。
权限仍是 `platform:superadmin`。正常后台菜单、同域稳定路由、面包屑、当前项高亮、刷新和浏览器历史必须通过；390px 移动菜单与普通管理员拒绝也纳入真实 Vue 构建回放。本地夹具保存不冒充真实供应商推理验收。
新 index 不再挂载悬浮 Vue 入口；已打开旧页引用的历史散列资源不强删，避免破坏仍在使用的页面。API、运行版本与 Python 身份、全部后端文件和 release.env 散列前后保持一致；AI 离线仍按此前批准的严格 AI-only 健康条件如实降级。

旧 `/platform-admin/credentials?section=ai` 兼容跳转到原生设置路由，不再进入混杂的 Cookie 页面；浏览器历史使用替换，不产生重定向循环。

原生页面沿用壳层传入的 API base（正式为 `/api/v1`），表单请求使用 `/platform/ai-provider-settings` 相对路径；旧独立页未传 base 时才回落 `/api/v1`。禁止重复拼接 `/api/v1/api/v1`。浏览器回放按精确 pathname 匹配，不以宽泛 URL 通配符掩盖契约错误。

### 新路由的 HTTP 状态门禁

SPA 的 `error_page 404 /index.html` 会显示页面却仍保留 HTTP 404，不能据此签收“刷新通过”。本次另获明确授权后，使用 `python -B scripts/deploy-account-baota.py --ai-settings-route-only`，只在已锁定 SHA 的 `/www/wwwroot/ai选品/config/nginx-spa-routes.conf` 后追加 `location = /platform-admin/ai-settings`，其内沿用 `try_files /index.html =404;`，不重生成旧正则、不新增通配符。
沿用既有项目锁与站点29身份核验，校验现有全局 Nginx 配置，原子追加后再次 `nginx -t`，最后使用项目既有宝塔托管二进制 `/www/server/nginx/sbin/nginx -s reload` 平滑重载。不要调用宝塔通用 ServiceReload：其异常兜底可能强杀并重启。配置检查失败只在内存中恢复原字节，不创建备份；重载后的未知结果不得盲目再重载。
验收必须是直达 URL HTTP200、正文 SHA 与已验收前端一致；Nginx master PID/启动时间、Node/Python 身份、全量 backend、release.env 和站点主配置均不变。此入口不操作数据库、其他来源或采集并发。

## 配置历史、模型下拉与实际调用测试（本次本地增强）

- 每次保存和历史切换新增版本，保留供应商、地址、模型、时间、操作者及加密密钥快照。历史 GET 只返回脱敏元数据；选择历史版本、确认境内处理后显式切换，旧密钥只由后端解密并用于原绑定地址，绝不回显。已有旧格式仍可读；历史从启用本增强后开始记录，不伪造此前记录。
- 填写或编辑供应商地址和密钥，确认数据处理范围后点“获取供应商模型列表”，后端对该编辑地址发起受保护的 GET /models，模型 ID 可直接下拉选择，也可手动填写。最多显示供应商返回的前1000个有效唯一 ID，并提示截断；不会启动、加载、卸载或管理模型进程。
- “测试当前供应商与模型”仅调用 POST /chat/completions：当前选择模型、固定合成指令、max_tokens32、streamfalse，期望返回 SCOUTOPS_AI_OK。分别显示 HTTP 状态、耗时和推理是否通过；HTTP200但正文异常、401、超时、网络故障不能算通过。不发送商品/客户正文，不回显供应商错误正文或密钥，不自动重试、保存、恢复业务或重放死信。
- 获取列表与调用测试使用编辑草稿，不改变运行配置，也不清空尚未保存的输入密钥；保存/切换完成后清空密码框。仅已保存版本会影响后续任务，在途快照不变。
- 当前配置与历史在原有受限单文件里统一 AES-GCM 加密、同锁、原子写入。安全上限1MiB/1000条历史，达到上限拒绝新写入并保持原字节，不自动裁剪或删除。新写入采用 schema2 信封，继续兼容读旧 schema1；旧版只认识 schema1，会拒绝新文件，防止旧写入器静默丢弃历史。未来回退须保留兼容历史的读取/写入器，不能直接退回旧凭证模块；本轮只验证独立副本回退，不操作正式配置。
- 新增同源超级管理员接口：GET /history、POST /restore、POST /models、POST /test（均位于 /api/v1/platform/ai-provider-settings 下）。复用原 optimistic version、origin、SSRF/DNS固定和15秒探测上限。所有接口 no-store；旧 /check 保留，仍只检查已保存配置的模型列表。
- 本轮尚未发布。需要前后端同版本更新并按现有门禁仅重启 ai选品 Node；不修改 Python、数据库结构、1688、并发或重试，不操作 AI 节点。旧版独立发布器固定来源门禁不能直接用于本增强；正式发布前必须适配精确模块计划和配置历史保全校验，不绕过门禁。

前端独立发布还必须核对本次已编译的3个 AI 后端文件 SHA（settings.js/.d.ts、ai-provider-routes.js）与正式磁盘一致，并确认真实 /history 未登录返回401而非404；任何不符都在上传前或写前拒绝。不能把新 UI 发给旧 API。编译仅在本地执行，此前端命令仍不写后端、不重启服务。


### 历史、模型列表与测试同版本发布

专用入口：`python -B scripts/deploy-account-baota.py --ai-settings-history`。从干净且与远端 main 一致的源码本地构建，只替换3个 AI 配置模块及已批准的2个趋势修复模块，前端仅更新原生 AI 设置入口，旧采集 UI/其他新功能不混入。复用原正式协调器、SSH 指纹、宝塔对象和四次连续全零门禁，只重启 `ai选品` Node 一次。不得附带迁移、清理或恢复来源参数。

本次发布前唯一额外准入是已确认的趋势队列 `Unknown column 'o.organization_id' in 'field list'`：快照必须新鲜、无背压/卡住/发布快照故障、不得有其他队列近期错误或熔断；MySQL/Redis、API/Worker就绪检查仍保留。它只允许安装已批准的读取链修复，不替代原全版本发布门禁；重启后只使用原严格健康检查，没有 SQL 错误豁免。

自动采集开关关闭时，在下游历史扫描和主品身份修补前直接返回 idle；最终每账号锁定准入仍保留。账号原生机会模式的熔断恢复候选只读 `account_id` 和归属账本，图片从同主品、同历史链的既有证据读取并在事务内复核；不查询已移除的组织字段，不修改来源状态或重放死信。其他周期补采链不是此次启用验收对象，自动采集保持关闭。

发布持有现有配置写入器的 `.json.lock` 排他锁，并保留已核实的配置文件不存在状态；若发布前管理员保存了配置则拒绝，先重新只读核实，不覆盖或猜测迁移。全后端清单、旧前端资源、Python身份和受限环境散列均需核对。没有部署备份；发生重启后的不确定结果，只报实际阶段与维护 owner，禁止盲目再执行。HTTP401只证明新接口注册且受权保护，不等于真实供应商调用验收。
