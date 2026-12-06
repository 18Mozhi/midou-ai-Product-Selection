# 新审计链续跑执行器：仅本地实现与验证

## 当前授权与边界

2026-12-04 用户确认“允许，按此规则仅本地开发验证”：旧日志第3步继续未知、不改写；新审计链只记录采纳已核实结构，未来重新停写并验证归属、完整表定义、全量保全、历史编号逐字节一致后，才可继续91步。不是正式发布、重启、迁移或清理批准。本轮不访问正式端、业务库或 AI 节点，不创建服务、数据库副本或备份。

`createTaskCompatibilityRebaseExecutor(policy)` 为纯程序接口工厂，没有 CLI、环境开关、默认授权或正式协调器注册。旧 `runTaskCompatibility` 仍拒绝部分结构及旧日志重放。离线提案本身仍保持 execution_enabled/can_resume/can_purge=false。

## 独立策略与同连接门禁

工厂分别捕获并绑定 authorize、assertWritersStopped、verifyOwnership、verifyDefinitions、readOriginalJournal 方法；加载的操作 JSON、authorized/fresh 布尔值不能替代策略。操作 schema 和原计划在异步调用前克隆，之后外部修改不改变执行快照。

授权绑定固定 action=task_compatibility_rebase、新源码 build SHA、原日志/原计划/新计划/新旧完整定义摘要、证据根目录及新日志绝对路径。新日志由原排他0600创建器创建，路径与方法只读冻结；不同空日志属于不同授权绑定，不能拿同一个审批范围自动重跑。

每个 fence 都在传入的同一个数据库连接重验 MySQL5.7/product_scout 身份、原生产 advisory lock、无其他会话、autocommit=1、foreign_key_checks=1、写入者停止，以及旧日志原字节 SHA。再次核实原自动创建/租约全零和 TRIGGER 可见性。原日志只通过只读能力读取，不提供写接口。

所有策略方法必须由未来正式协调器的受限适配器实际执行。authorize 必须返回独立审批对应的绑定摘要，ownership 必须返回 runtime_ownership_verified；definitions 必须在 before/after 阶段核验当前完整定义并匹配各自独立固定摘要。完整定义包括默认值、FK UPDATE_RULE、表选项等，不能只比较旧目录字段或回显预期摘要。**本轮这些外部策略在执行器测试中是显式模型，不是已完成的正式适配器或生产实证。** 新源码、完整定义预检/投影与真实审批适配仍须接入和验证，不能宣称发布就绪。

## 保全、采纳与执行

`captureTaskRebasePreservation` 复用真实全表/原始行/实际证据文件指纹逻辑，迁移前仅允许 automatic_source_schedules.historical_last_task_id 这一已存在历史列，其余兼容新增列必须不存在；不能由参数扩大名单或选择阶段。原普通 before/after 接口不放宽。该列必须和 last_task_id 通过 BINARY 空值安全逐字节比较，原有列和全表/文件照常进入保全摘要；任一冲突拒绝，不重填。

新执行器从同连接读取当前目录，重新用旧日志和原计划生成提案，不信任调用方封存目录代表当前状态。完整定义、归属、历史编号与全量保全通过并重验后，新日志写入 rebase_begin 和 state_adopted；后者不是已执行/verified 回执，旧 index2 始终 unknown。

仅执行新96步中的 index5..95，每一步 fence→started写入/fsync/读回→SQL一次→fence→精确目录读回→verified。最终再核实兼容结构、来源血缘、完整定义、归属、历史编号，做真实迁移后全量保全与比较。新审计使用 sequence/previous_sha256 链，每条追加后读回；不记录 SQL、正文、Cookie 或密钥。

所有91步和最后门禁都通过才写 complete，返回 rebase_compatibility_verified；仍 can_purge=false，不能启动 Node、清理任务或重放死信。任何失败、DDL 回执丢失、元数据/保全/定义漂移均停止，无自动重试、回滚或重放。新日志读回不明时，不再伪造一条“修复日志链”；已存在日志拒绝再次执行。

## 本地验证与后续

- `node --test tests/unit/task-compatibility-rebase-executor.test.mjs`：真实本地临时0600日志和哈希链、同一合成 MySQL 接口、91步精确顺序、未知旧结果保留、所有门禁拒绝、失去回执/读回、不重试/不重放/不清理。没有真实 MySQL 或网络。
- `tests/unit/task-cleanup-preservation.test.mjs` 新用例使用既有内存 SQLite 行夹具与真实临时证据文件，只适配元数据/SQL语法；覆盖单列允许、其余部分结构拒绝、大小写字节差异拒绝与前后原始行/文件保全。不是 MySQL5.7 的 DDL 演练。
- 两个既有测试夹具函数仅移动为共享 helper，旧兼容和提案测试继续全量运行，避免新旧引擎各自伪造不同语义。

尚未接入正式会话/审批适配器或发布 CLI。本轮无生产执行命令、服务重启、来源恢复、任务清理；没有新生产环境变量、公开API/路由、前端/Python输入或依赖，OpenAPI与env.example不变。正式迁移、清理、重启与同版本发布仍须新的具体放行，六项业务目标未签收。

## 完整表定义只读适配器（本地验证，未接入正式协调器）

`task-complete-definitions.mjs` 提供 captureTaskCompleteDefinitions 与 createTaskCompleteDefinitionsVerifier。在同一传入连接上检查 MySQL5.7/product_scout 身份、CONNECTION_ID 和 sql_quote_show_create=1，读取整个可见库的表清单和每张表 SHOW CREATE TABLE，连续读取两次逐字节比对。每次 SQL 前后调用独立 assertStable；失败立即停止。仅执行 SELECT/SHOW，不创建表或修改会话。表清单为空、视图、重复或不安全名称、缺失/畸形返回、连接变化均拒绝。

SHOW CREATE 原字符串不裁剪、不规范空白，包含默认值、FK ON UPDATE、索引和表选项（含 AUTO_INCREMENT）；任何变化都拒绝，不自动忽略计数器。已有执行器的停写、锁、会话、触发器及全量行/证据保全门禁仍须保留。适配器不是触发器、存储过程或数据库内容保全器，也不证明业务账号能看到未授权对象。

before/after 快照必须由独立受限预检及已审批的完整定义投影提供；工厂克隆快照并重新计算摘要，验证时同时对比阶段摘要、审批 binding 摘要和实时读取摘要，不能只回显 expected_sha256。它不自行预测迁移后定义，不把当场读取结果自动批准为预期值。完整定义投影、真实审批/停写策略和协调器接入仍未完成，不能正式续跑。

验证：`node --test tests/unit/task-complete-definitions.test.mjs`，使用明确模拟的 MySQL 查询返回，覆盖默认值、ON UPDATE、表选项、表集合、连接和停写门禁漂移，不是实际 MySQL DDL 或正式验收。没有新 API、配置、环境变量、依赖或重启要求，OpenAPI/env.example 不变。

## 独立审批与同连接策略接线（本地开发）

`runApprovedTaskRebase`（scripts/lib/task-rebase-approved-session.mjs）固定选择 task_compatibility_rebase，接收调用者已经持锁的同一个 db；不创建连接、不获取/偷换锁、不控制进程，也未注册到旧 CLI、部署脚本或 HTTP 路由。不能使用旧 task-cleanup-approval-v1 的宽范围审批替代新的续跑审批。

只读取正式固定 config 下 task-rebase-BUILD-approval.json、task-rebase-BUILD-definitions.json、release.env，以及 task-cleanup-ORIGINALBUILD-compatibility.jsonl。所有文件必须实际普通单链接、非符号链接、当前身份所有、无组/其他权限、真实路径一致、最多16MiB且原始SHA匹配；根目录/config不得可被组或其他身份写入。新 task-rebase-BUILD-compatibility.jsonl 在门禁后 wx/0600创建，仅它可写，关闭后无论成功失败均不删除或复用。

独立审批协议 task-rebase-approval-v1 必需字段：protocol、action（只能 task_compatibility_rebase）、production_root、build_sha、original_build_sha、binding_sha256、boundary_sha256、definition_snapshots_sha256、release_before_sha256、approval_event_sha256、approved_by、window_start、window_end。窗口为Z结尾UTC时间，必须当前有效。binding_sha256使用执行器既有字段顺序的 JSON.stringify；boundary_sha256绑定完整边界输入原JSON字段顺序；两者均不能通过重新排序或加载参数扩大动作。definitions文件为带原始snapshot与sha256的before/after对象；此模块只消费独立审批的完整投影，不生成或批准预期定义。

每次授权重验受限审批/定义/旧release.env原始字节、MySQL目标与原会话锁。停写策略复用 readTaskCleanupNodeBoundary、assertTaskCleanupStoppedBoundary、verifyInstalledAccountRuntime；实际归属策略读取当前cutover后调用 verifyAccountRuntimeOwnership，均使用同一db。完整定义只读SQL期间使用轻量审批/锁检查，执行器在定义核验整体前后仍执行完整停写门禁。原日志只有受限读操作，摘要变化即拒绝；新动作不包含purge、恢复来源、死信重放或重启。

`node --test tests/unit/task-rebase-approved-session.test.mjs` 使用真实临时受限文件、实际完整定义读取核验及实际新日志创建器；只将Linux文件属性适配到Windows，并显式模拟停写/运维/归属收集器和核心执行器接线。覆盖14项接线与拒绝用例，不冒充实际MySQL、/proc或91步集成执行。核心91步仍由独立执行器测试覆盖。测试临时目录在finally清理。

尚缺完整before/after定义的实际受限预检/精确投影及生产协调器注册。现有封存全局catalog为columns/fks/indexes/tables（engine）/triggers及任务数量、调度摘要，并无完整SHOW CREATE，不能据此虚构默认值、UPDATE_RULE或表选项。本轮不连接正式端补证，不创建正式审批或执行任何生产动作；上述能力只本地实现/验证，没有新公开API、环境变量、依赖、前端/Python契约或重启要求。

## 审批到真实续跑执行器的本地闭环回放

同一个测试文件现在保留14项独立接线测试，并新增6项使用真实 createTaskCompatibilityRebaseExecutor 的组合回放。独立审批文件、新旧日志文件、fsync/读回/185条哈希链、完整定义核验器以及实际 assertTaskCleanupStoppedBoundary 均走真实实现；真实执行器在模拟数据库上严格执行新计划index5..95共91条，旧unknown和can_purge=false不变。模拟数据库使用既有共享夹具，完整SHOW CREATE响应是明确的合成渲染，不是MySQL实测结果或可供正式审批的定义投影。

负面闭环覆盖：第一条SQL回执丢失、第一条后写入者重新出现、迁移后保全变化、完整定义变化、审批撤销；均没有complete，不自动重试/清理/复用日志，原日志字节不变。停写收集数据、运行态/归属查询以及行/文件保全在这些组合测试中仍是显式模型；已有真实SQLite行和临时证据文件保全测试继续独立运行，不能把本次回放称为生产MySQL或Linux进程实测。

`--observe`现输出local_only_real_executor_modeled_database及91步结果；不是正式续跑命令。正式结构读取授权尚未收到，本轮只做本地回放，不连接SSH、业务库或外部服务，未改变生产代码、API、配置、依赖或重启要求。

观察入口额外修复：--observe不注册node:test用例，避免process.exit中断并行测试的finally。新增一个单独临时根目录下的子进程回归，必须只输出91步JSON且目录最终为空；不再比较全局TEMP，避免其他验证进程正常删除自身目录造成假失败。该回归与6项组合回放合计新增7项，当前文件共21项。

## 2026-12-05 完整定义投影与正式执行放行

用户已明确“正式迁移、清理和发布 都放行，你继续完成目标”。此前仅本地/只读的授权限制已解除；不再重复申请同一放行。执行仍须补齐协调器接入、同版本构建与真实停写/归属/全量保全/逐字节溯源门禁，保留商品结果、证据和审计；Python、1688、并发不扩大操作，旧unknown日志不改写，不重跑旧发布入口。

projectTaskCompleteDefinitions 为纯离线投影，只接受本项目固定96步编译器、独立before摘要和原schema摘要，从已核实前5步等价结构投影剩余91步。只解析受影响表的明确MySQL5.7 SHOW CREATE形状；原关联列必须匹配已知char36/ascii、可空性、默认值/注释为空及外键RESTRICT更新语义。不支持的属性或字符集、重复历史列、索引冲突均提前拒绝，不能为通过门禁丢弃默认值/注释或扩大SQL语法。

仅替换编译器指定列与外键、追加指定历史列及3个索引；未改列、原有索引、其他外键、无关表和全部表选项原字节保留。外键按MySQL SHOW CREATE名称顺序排列。输出完整before/after快照及摘要，仍can_resume/can_purge=false；它不是执行或审批接口，也不生成旧步骤成功回执。触发器和业务行/证据仍由既有独立门禁校验，不属于SHOW CREATE快照。

已用正式端只读取得的224表定义和原52114105 schema运行离线投影：预计12表完整定义改变（首表剩余仅触发器，无表定义变化），212表定义保持原字节；不是MySQL DDL实测结果。维护停写后仍须重新取得当前before并核对/绑定，不能将运行时快照当成停写与保全证据。

验证：node --test tests/unit/task-definition-projection.test.mjs。真实快照保留在本地受控审计目录，不提交生产结构到公开仓库。无新增依赖、环境变量、公开API、前端或Python契约；OpenAPI/env.example不变。本阶段尚未发布或重启，后续由唯一正式协调入口执行，不创建备份/隔离环境。

## 显式正式协调入口接入

新增唯一正式协调器动作 --task-cleanup-rebase-node-only，必须同时提供 --task-cleanup-operation、--task-cleanup-operation-sha256、--task-cleanup-approval-sha256、--task-cleanup-rebase-approval-sha256、--expected-previous-sha、--plan-sha256。它与其他发布动作互斥；缺任一回执摘要参数或混用旧动作时在读取凭据、上传和停写前拒绝；回执正文在正式协调器停写前校验。不是直接运行旧迁移的恢复按钮。

该动作只接受 task-cleanup-operation-v2-rebase；除旧v1字段外增加 rebase_options，其中严格只有 expectedRuntimeJournalSha256、expectedReplacementForwardSha256、expectedBeforeDefinitionsSha256、expectedAfterDefinitionsSha256、reconciliationInput。普通 --task-cleanup-node-only 仍只接受v1，加载JSON不能选择或嵌套动作。所有源码、前后文件差集、构建、正式节点、独立审批和维护窗口要求不变。

Node在读取stdin前根据精确argv选择 --internal-check-rebase-approval 或 --internal-approved-rebase-stdio（BUILD/CLEANUP_SHA/REBASE_SHA）。停写前只读核验两份独立回执及受限原文件，不开数据库、不创建审计日志。执行时同一持锁连接调用 runApprovedTaskRebase，然后继续既有保留数据核验、purge、安装意图、安装fence、完整回读和释放；旧 verify_pristine/apply_compatibility 不进入此分支。原unknown日志不写，新审计保留 rebase_intent/rebase_compatibility_verified，不伪造旧步骤成功。

续跑结果必须同时是 rebase_compatibility_verified、91步、原结果unknown且can_purge=false；这仅证明兼容阶段，删除仍由另一份既有cleanup审批及独立保全门禁授权。回执未知、参数漂移、错误结果和重复动作均不得进入清理或安装。后置已安装版本检查复用cleanup审批，不拿已改变的release.env伪装成旧版文件。

打包器静态依赖闭包包含新Node模块，并显式携带离线投影器；Node归档缺续跑策略、完整定义核验、投影器或核心执行器即拒绝。构建门禁新增相应回归，不引入依赖或新服务。Python进程仍保持原身份；新增Python代码是宝塔协调器而不是采集运行包，不发布或重启采集Python。

验证包括 Node argv/会话顺序与拒绝用例、真实文件的停写前只读回执检查，以及Python真实协调器方法/CLI参数拒绝/归档检查的本地测试。数据库、/proc、宝塔服务动作在这些测试中仍为模型；不能当成正式迁移、删除或发布已完成。正式回执与同版本包尚须实际生成、验证，并在真实停写边界重新核验全量保全与归属后才运行。无新增环境变量、公开HTTP API、前端/Python任务字段；OpenAPI/env.example不变，运行时仅按原授权控制Node。

旧全局运行日志同样不能伪造ready：正式端已知尾项仍是中断发布的prepared，因此新路线增加expectedRuntimeJournalSha256和独立回执task-rebase-approval-v2的runtime_journal_sha256。v1续跑回执不再被新入口接受（它从未正式执行），v2在停写前和每次授权fence逐字节重验旧全局日志。普通旧发布入口仍要求最后runtime_ready，不放宽。

新路线先精确固定原日志，创建独占0600 task-rebase-BUILD-runtime.jsonl，记录本次prepared/database_verified及原尾项事实；迁移、清理和安装期间不改旧全局日志。只有实际Node新版和数据库释放均已验证后，才在新审计记录runtime_ready，并向旧全局日志追加本次真实ready新事实，旧行/旧DDL未知回执一律不改写。新审计每步fsync/读回、SHA链接前缀，拒绝篡改/复用；容量在前置阶段核验。这个分支是新操作事实，不是补造上次成功。

## 现行发布身份文件权限兼容

正式端既有发布器将无秘密的 config/release.env 设为0640，新续跑门禁须接受该精确路径的0640或原有仅属主权限，仍核验属主、单硬链接、非符号链接、真实路径和逐字节SHA。此例外不能用于其他文件；独立审批、定义快照和新旧审计仍只允许属主权限。禁止通过修改正式文件权限绕过校验；0644、0660及其他组写/公开读权限均拒绝。未改变生产权限、公开API、环境变量、数据库或Python契约。

## MySQL 5.7 触发器能力前置门禁

正式任务迁移需要创建溯源触发器。协调入口在上传、领取暂停和停机前，以现有 product_scout 身份只读核对 @@global.log_bin、@@global.log_bin_trust_function_creators 和 SHOW GRANTS。仅当 binlog 已关闭、信任开关已开启或已具有全局 SUPER 时才满足创建前置条件；库级 ALL PRIVILEGES 不能冒充全局 SUPER。缺失能力时报 task_cleanup_trigger_creation_requires_DBA_review，未知/矛盾响应同样拒绝。此检查绝不执行提权、SET GLOBAL、关闭 binlog、DDL 或服务控制；尤其不是建议给业务账号增加 SUPER。任何共享 MySQL 安全设置变更必须另外放行。

只读返回仅包含数据库身份及能力布尔值，不输出完整 GRANT 或凭据。原有两份独立审批及全部停写、归属、完整定义、保全和溯源门禁不变；未满足前置条件不得重放之前未知步骤。验证：python -B tests/unit/test_baota_task_cleanup_trigger_preflight.py；覆盖原始 Node 解析器的库级/全局授权区分、只读响应拒绝及上传前调用顺序。无新增公开 API、环境变量、依赖或 Python 采集契约；只改本地发布入口，无运行服务重启要求。

## 顺序非root DBA代建：仅本地验证

最新用户授权保持安全设置，先核实专用身份并本地补齐双身份路径。新增createTaskCompatibilityDbaRebaseExecutor及task-dba-trigger-coordinator，按原91步顺序仅为26条触发器提供独立受控DBA能力，65条其他语句仍由原业务持锁连接执行；原普通fence不放宽，两个未知日志均逐字节绑定，can_purge=false。当前没有真实DBA认证或生产CLI接入授权，不临时开启全局信任、不授予业务SUPER、不执行正式迁移/删除/发布。契约、身份发现结果及验证范围见 docs/task-dba-sequential-rebase.md。
