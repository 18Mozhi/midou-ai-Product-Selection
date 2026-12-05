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
