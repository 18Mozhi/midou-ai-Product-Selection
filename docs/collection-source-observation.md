# 采集来源持续实测与来源页

## 当前范围

来源巡检、采集管理页面、本平台 1688 操作入口及任务保全清理已随 `bcbb9986` 正式发布；真实 Cookie 读取、保存、绑定不由元数据握手替代验收，来源恢复仍按原门禁执行。六项目标的最终验收不能仅凭构建或页面加载签收。

### 过期检查的提示顺序

来源页 `reason` 必须先判定恢复证据是否过期，再选择来源专属操作提示。1688 即使还保留旧的 `runtime_recovery_gate_met=true`，也不能让“健康检查已通过”覆盖“上次检查已过期”；过期时不展示确认恢复入口。新鲜证据仍沿用原审计恢复说明，不改校验时限或门禁。

定向验证：`node --test tests/unit/collection-source-health-freshness.test.mjs tests/integration/collection-source-monitor-ui.test.mjs`。同输入回放使用测试已有的 `SCOUTOPS_OWNED_SOURCE_CENTER` 指定独立 Vue 源码副本，运行 `node tests/unit/collection-source-health-freshness.test.mjs --observe-source-freshness`；它不发出来源检查、不连接业务库、不产生写入。此修复仅需前端发布，不需要 Node/Python 重启，也不修改环境变量、API、数据库、1688 状态或并发。

## 实测与安全边界

复用现有 API、已注册公开 HTTP 适配器和原健康记录，不创建额外服务、浏览器作业、采集任务、证据或数据库结构。包括原来手动采集但有真实公开 HTTP 健康合同的来源；不只检测两条常用来源。未注册、登录态、导入合同不能冒充真实网络通过。核心 Amazon 与 1688 浏览器检查仍须显式手动进行，本监视器不读取 Cookie、不创建验证会话、不解除来源暂停、不重放死信。

每轮只选一条最久未检查且已到期的来源，沿用已批准且未过期的来源使用条款、固定目标、robots、HTTP 状态、解析与超时保护。来源可以保持停用，仅检查并记录真实健康，不改变启用状态。blocked 来源停止自动重试，修复后由管理员显式复核。不同来源依次检查；实际时效取决于来源数量、网络和原超时，不能保证所有来源同时完成，页面必须显示实际时间和过期结果。

进程内单次在途控制及 MySQL 5.7 命名锁避免多个 API 同时探测；网络操作期间不持有业务行锁或事务。退出等待当前有界探测结束再关闭连接。RSS 的 robots 请求也绑定同一健康检查取消信号，避免主超时结束后遗留脱管探测。出现数据库/外部异常时只暴露固定错误码，不打印 URL、正文、Cookie 或凭据。

原自动恢复器在自动采集关闭时也必须停住：探测前检查开关，恢复事务在原账号生产者锁后再用当前锁定读复核，防止“检查期间管理员关闭，检查结束又恢复”。只限制自动恢复；显式人工审计恢复保留原权限与门禁。

## 页面与读取

来源页使用 `GET /api/v1/platform/provider-adapters/status`，仅 `provider:configure` 可读，认证权限与原列表相同；一条 provider/health/circuit 元数据连接查询，不在每次刷新扫描原始证据、浏览器证据或 24 小时任务历史。详细诊断仍用原接口，不删审计或高级排障数据。

所有来源在同一清晰列表中提供名称搜索、状态筛选、20 条分页及真实检查时间。停用状态与健康结果分开；来源配置比上次检查新或使用授权失效时，不把旧通过结果当作当前可采集；健康回写在短事务中复核来源版本，检查期间配置变化则拒绝写入旧结果。缺失、未来或超过目标检查间隔的记录不进入“可采集”。保留当前筛选和页码。页面可见且激活时每 10 秒读回事实；隐藏、离开或卸载停止，重新可见立即读取；无重叠请求，读取超时 12 秒。401/403 清除受保护快照并停止自动读取；手动刷新成功后恢复。读取失败保留旧快照但明确不是最新，禁止基于未知状态提交检查；计时继续推进，不因读回失败把旧通过状态永久冻结为可采集。自动刷新不提交健康检查、恢复或重放。

## 配置与运维交接

`config/env.example` 中：

- `PROVIDER_HEALTH_MONITOR_ENABLED=true`：现有正式 API 内启用观察；本地/测试进程不会自动启动。
- `PROVIDER_HEALTH_MONITOR_POLL_MS=1000`：上一轮结束后等待时间，1000–60000 毫秒；不是采集队列并发。
- `PROVIDER_HEALTH_MONITOR_INTERVAL_MS=300000`：每来源目标最小重测间隔，60000–86400000 毫秒；也是页面过期判定依据。

复用已有自动来源系统身份，无新增账号/凭据/白名单/依赖。不调整采集并发、Python 或 AI。上线时必须由既有协调入口把新 API 模块、运行配置包和 Vue 静态文件一致发布，再仅由宝塔重启 Node；这不是已获发布授权，本阶段不执行。旧五模块发布配方不能冒用为本次 API/config 发布入口。

## 验证

- `npm run build:config && npm run build:api`、`npm run typecheck:web`。
- `node --test tests/unit/provider-health-monitor.test.mjs`：覆盖真实适配器到本地 HTTP robots/feed/解析、只记录健康、命名锁、无重叠、关闭等待、轻量查询、恢复竞态、权限与配置边界。
- 既有 RSS、Amazon、1688 恢复与传输健康回归；不对外站实际采集。
- `node --test tests/integration/collection-source-monitor-ui.test.mjs tests/integration/collection-operator-center.test.mjs tests/integration/collection-intake-toggle-ui.test.mjs`：真实 Vue 的列表、过期判定、翻页搜索、定时读回、隐藏停读、权限变化清除、管理员开关与手动操作连续性。

本地夹具不是正式端实测。正式验收仍需检查监视器真实心跳、不同来源新时间戳、真实外部失败、任务总数/来源暂停状态未被监视器改变，以及正式数据库查询负载。
