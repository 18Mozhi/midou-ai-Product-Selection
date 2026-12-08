# 账号切换：正式协调发布入口

正式协调器独立校验当前运行的 0076 采集积压处理基线及完整构建 SHA；旧增量发布工具的 0075 常量不作为迁移授权。两者任一不符均在上传和停写前拒绝。

正式入口：`python -B scripts/deploy-account-baota.py --execute --expected-previous-sha <当前正式构建SHA> --plan-sha256 <账号迁移清单SHA256>`。只接受干净的、与批准 `origin/main` 一致的本地提交和确切在运行的基线，不要用旧发布命令绕过。

入口从本地构建，严格校验 SSH 主机，独占上传并复核候选，准备依赖与路由，停止宝塔写入端，在同一 MySQL 会话审核及迁移。安装过程中数据库锁仍持有；正向验真后，替换固定运行目录、刷新 Nginx、启动宝塔新版。新版 Node 还必须返回账号模式标记并证明两个旧组织入口没有注册，才启动 Python 及记录 `runtime_ready`。最后校验公开版本、健康和路由。业务记录、审批及证据保全由迁移执行器检查。没有备份副本、隔离环境或新增常驻进程。

停服前使用正式基线已有的领取暂停工具，以本次唯一标记暂停新领取。必须观测同一个存活 Worker 连续四次无活跃队列或有效租约；宝塔停止 Python 后、停止 Node 前再次核验。计数不全、心跳过期、进程更换或暂停归属变化均不进入迁移。旧写入端确认停止后，在替换旧工具前仅撤销本次暂停；迁移前失败可在证明原版和旧结构未变后恢复原运行状态，不接管其他操作者的暂停。沿用原发布排空采样次数和间隔，不运行或依赖备份。

新版启动后，只有同一正式 Worker 进程使用本次构建和账号模式、且其两次有效队列快照时间确实前进，才记作 `runtime_ready`。等待有界，不创建任务做探针，不需要调整配置或额外重启。Worker 证明失败时保留当前发布阶段供核对，不自动重跑迁移或启动旧版；快照通过也不等于真实采集结果已经完成。

发布阶段写入受限 `config/account-release-state.json`，不得删除阶段记录来强行重跑。在发出正向请求之前，只有确认原版 SHA、旧表和审批类型仍 intact、且正向回执为 0，才恢复原来正在运行的组件。进入 `applying_database` 后失败，不自行启动旧版，不自动重跑任何迁移，先核对实际数据库和日志。

账号发布的 Nginx SPA 路由从同一功能路由表排除旧组织、工作区与资源授权页。直接访问旧收藏地址应返回 404；已打开的 SPA 在收到账号模式回执后同样退役这些路由。选品、个人中心和平台账号入口保留。无新增配置；由协调发布刷新 Nginx 并安装新版前端，不手动编辑正式配置。

本地验证：`python -B tests/unit/test_baota_account_release_coordinator.py`。正式入口已实跑到源码门禁；当前工作树混有未提交改动，命令以 `account_release_source_must_be_clean` 退出，未连接 SSH、上传、停机或迁移。

采集运行预检：`python -B scripts/deploy-account-baota.py --inspect-crawler` 只能走固定正式节点和业务账号的只读连接。若有孤立 `running` 记录或独立活跃租约，正式入口在上传及停机前拒绝发布；停写会话也在前置 DDL 与归属回填前重查，避免不可逆迁移后 API/Worker 才因同一状态拒绝启动。此前只读实测 4 条旧 `running`、0 条独立活跃租约。用户明确授权删除后，在一个事务内重查完成回执、外键和结构化引用，删除这 4 条记录及专属的 22 条租约获取／心跳记录（无其他记录依赖）；未删除采集任务、结果或业务审计，未补造终态。正式回读孤立运行和独立活跃租约均为 0。此次清理未部署账号迁移。

## 2026-11-25 已批准的维护暂停首次加载

用户已确认当前维护窗口，只重启 `ai选品` Node；Python、1688、并发与数据库不变。
既有领取暂停只拦采集，不能让旧Worker的其他队列排空，因此新增精确首次加载入口，不降低常规四次全零标准。

`python -B scripts/deploy-account-baota.py --collection-maintenance-bootstrap --expected-previous-sha 1b622274a6871d9d1ac3986223359b539a82aa76 --expected-module-sha256 189741ab72172b40773d501bfa24c13be157fc751b2f127ca9de007980b8562d`

入口仅在严格匹配当前旧模块、干净已验证且origin/main同提交的代码上执行：

1. 通过已有工具创建本次独占领取暂停，核对相同存活Worker和新鲜心跳，连续四次确认所有业务任务/租约为零。
   首次加载前允许旧Worker仍运行未领取业务的轮询；这是用户专门批准的首次加载边界，不适用于后续正常发布。
2. 只原子替换Worker入口与queue-scheduler两个模块，经宝塔重启Node加载维护暂停；仍持有原暂停。
3. 新Worker每tick在派发前检查原暂停文件；不终止已有运行，不更改轮询间隔/并发/优先级/错峰，继续发布真实心跳与活跃数。
   文件不可读或类型异常均暂停，不假报任务完成；只有文件不存在才允许新派发。
4. 连续四次验证包含全部Worker活跃数、趋势活跃数和业务租约的完整全零，最终再次复核，才继续安装Amazon健康/采集引擎两个固定模块。
   只再次重启Node，保持暂停，再验证四次完整全零和最终快照后，才撤销本次自己的暂停。
5. 发布失败若已可能加载新版，保留拥有者标记及采样回执供续接，不强行解锁、重放租约或重启Python。

协调器一次远端操作上限900秒（覆盖两次有界Node重启及排空），不改变业务任务超时、重试或并发。
不新增环境变量、依赖、接口字段或数据库结构；原暂停路径不变。API/OpenAPI和Python任务输入无变化。
正常运行无暂停文件时行为不变；维护后去除本次标记即可恢复原调度，无需额外调参或重启。
随后必须真实核验Node和Python各自的搜索及同一商品详情；任何验证页仍转人工，四步未全过不得审计恢复来源。

首次实际调用在远端Shell参数长度处失败，Python安装逻辑未执行；已核对Node/Python原PID、两个Worker旧哈希及无暂停标记。协调器现仅将两阶段源码包用标准库zlib无损压缩，再交原远端执行器，并在连接前限制最终base64参数不超过120000字节；不上传临时脚本、不改变任何安装或排空判定。UTF-8往返、完整两阶段清单和超长拒绝均有本地测试。

## 任务部分迁移的新审计链续跑

仅在用户已放行迁移、保全清理及同版本发布后使用 --task-cleanup-rebase-node-only；不要对存在部分结构的正式库重新执行 --task-cleanup-node-only。新增动作还要求 --task-cleanup-rebase-approval-sha256，旧cleanup回执不能代替续跑回执；操作文件为 task-cleanup-operation-v2-rebase。具体字段和只读预检见 docs/task-compatibility-rebase-executor.md。Node内部新模式只由正式协调器选择，不能由操作正文开启。

新流程在同连接完成旧日志不变与剩余91步核验，再进入原保全、删除、安装和完整回读；仅控制Node，Python/1688/并发不变，无备份或自动重放。缺少实际绑定的回执/投影/包或前置门禁失败不得发起停写和DDL；执行中受阻则保留真实阶段，不重试或补造回执。这次入口实现不等于正式端已经执行。

新续跑回执使用task-rebase-approval-v2，并固定旧全局运行日志SHA；操作rebase_options还含expectedRuntimeJournalSha256。旧全局prepared不被改成ready，新独立runtime审计记录本次操作；仅真正激活并核验新Node后，才追加本次runtime_ready事实。原DDL未知日志永不改写。详细容量、文件权限与每步读回见续跑执行器文档。

### 触发器创建能力只读预检

任务兼容迁移入口在上传与停写前调用 verify_task_cleanup_trigger_capability，仅读取当前业务身份的 MySQL 5.7 binlog/信任变量和授权。库级 ALL 不等于全局 SUPER；缺失能力须进入 DBA 审核，不能跳过触发器、扩大业务权限、关闭 binlog 或自行调整共享全局设置。独立审批、所有数据保全和未知日志规则不变。详见 docs/task-compatibility-rebase-executor.md。该本地入口检查无需重启任何生产服务。

## 顺序非root DBA代建：仅本地验证

临时权限现另需--task-cleanup-dba-maintenance-approval-sha256，不能把创建锁定账号的批准当作提权许可。受限维护审批固定同版本/专用账号/UUID/引用/UTC窗口及本机管理通道源码SHA；上传前开启生命周期，结束finally锁定并撤权，只有实际USAGE/无连接/安全设置核验和回执均成立才成功。核心迁移仍不使用root；不改binlog或全局信任、不重启MySQL，不动Python、1688和并发。正常EOF/取消/到期收尾不等于能保证SIGKILL、掉电或管理连接故障时恢复，未知状态必须保留审计并阻止签收。参数及恢复边界见docs/task-dba-sequential-rebase.md。本段仅描述本地已实现路径，正式执行仍另行确认。

最新本地路径已补--task-cleanup-dba-rebase-node-only和独立--task-cleanup-dba-approval-sha256，Node内部check/mutate精确分派与Python审批摘要回读已连通；旧动作及操作JSON不能启用。上传/停写前通过同版本SSH内存只读身份门禁；锁定USAGE身份必须失败，不能默认解锁或提权。实际执行仍须另行确认维护窗口和账号临时授权/收尾，未发布、未迁移。命令模板与字段见docs/task-dba-sequential-rebase.md；下文关于“尚未接入”的文字为此前阶段状态，不代表最新本地实现。

2026-12-06补充：已另行批准创建本项目专用锁定USAGE-only身份及0600引用；这不等于迁移临时提权。task-rebase-approved-session现提供独立DBA审批程序入口，连接器与双身份首DDL前门禁已接入本地回放。原CLI和Python正式协调器仍不选择此路径；仍须补齐显式分派、正式前重新确认及临时授权收尾，不能直接调用内部函数绕过发布规则。首门禁失败必须零业务DDL；审批、引用和两份未知日志每步固定，任何差异拒绝。详细审批字段与边界见docs/task-dba-sequential-rebase.md。

最新用户授权保持安全设置，先核实专用身份并本地补齐双身份路径。新增createTaskCompatibilityDbaRebaseExecutor及task-dba-trigger-coordinator，按原91步顺序仅为26条触发器提供独立受控DBA能力，65条其他语句仍由原业务持锁连接执行；原普通fence不放宽，两个未知日志均逐字节绑定，can_purge=false。当前没有真实DBA认证或生产CLI接入授权，不临时开启全局信任、不授予业务SUPER、不执行正式迁移/删除/发布。契约、身份发现结果及验证范围见 docs/task-dba-sequential-rebase.md。

### 同 PID 预留审批接入

当审批绑定真实协调 PID 而上传前临时授权又依赖审批摘要时，必须使用 --task-cleanup-dba-rebase-node-only 配合 --task-cleanup-dba-receipt-templates 与其精确 SHA。baota-task-dba-reserved.py 先以已提交源码预留实际 PID/owner 和审批链，收到显式 execute 前不上传、停写或迁移；原权限生命周期、上传前检查及原协调器顺序不变。禁止伪造 PID、复用退出进程的审批或绕过预检，失败保留未知回执。格式、有效窗口、收尾及本地验证边界见 docs/task-dba-sequential-rebase.md。

专用 DBA 没有 SELECT，摄取全零事实由原持锁业务连接采样，显式绑定其账号及 CONNECTION_ID；DBA 连接仅采身份/PROCESSLIST。任何无法核实的原连接或非零计数均停止，不扩大临时权限。内部参数及验证见 docs/task-dba-sequential-rebase.md。

已完成语句后的校验失败不等于可以重跑迁移：全部 verified 且 uncertain_step=null 时，保留 interrupted 原日志及其中 before 指纹，只能走另行实现并验证的显式后验协调路径。MySQL5.7 的相关 ON 别名改为同表 PK 锚点/WHERE 关联，原溯源谓词不减；索引重新输出顺序纳入完整字节预期，不以归一化绕过。详情见 docs/task-dba-sequential-rebase.md。

## 已执行 SQL 的后置核验续跑

原日志 91 条 SQL 均已确认而后置核验失败时，禁止再次执行 rebase。必须走 [显式零 SQL 续跑门禁](../task-completed-postcheck-continuation.md)，保留原未知/中断记录，重新停写与全量保全后再按原清理和 Node 发布路径推进。清理后的只读核验使用真实清理阶段，不再要求已删除父任务存在，完整保全与结构保护不降低。

## 清理已经提交、安装尚未开始

禁止重跑清理。走[零DDL/DML的运行包续跑](../task-purged-runtime-resume.md)，保留旧 purged 事实与未知安装意图，精确绑定原生 www 身份、前置只读安装检查、历史编号只读投影的全量原数据保全，再同版本安装及启动 Node。

## 网页与浏览器助手同版静态发布

`--frontend-only --expected-previous-sha <实际 Node SHA>` 在干净已批准 main 上，仅额外接受本项目助手的六个精确源文件及 `apps/web/public/browser-helper/scoutops-browser-helper.zip`。先用现有 `assertBrowserHelperArchive` 校验 ZIP 与六份源码一致，构建包／提交包 SHA 相同，才将助手固定路径纳入静态包。服务器持原发布锁验证 Node 版本、健康、站点、受限版本文件和包 SHA；助手必须有精确摘要，缺失、漂移或未知静态路径均拒绝。版本化资源和助手先安装并读回，最后切换 index；公开访问同时逐字节核验助手 ZIP。没有后端上传、数据库操作、备份或服务重启。Chrome 已加载的旧插件不是网站发布能静默替换的对象，其加载与原生权限仍单独验收。

本地验证：`python -B tests/unit/test_baota_account_helper_static.py`、既有 static_release 和 same_version_frontend 测试；真实文件夹具证明可更新 Vue／助手而 Node 文件、release.env 和协调审计状态不变，错误摘要在任何替换前拒绝。
