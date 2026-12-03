# 任务保全兼容迁移执行器（本地实现，未接入正式端）

## 范围

`runTaskCompatibility(db, options)` 只消费原编译器产生的固定70条 ALTER、回填 UPDATE、TRIGGER 和 INDEX 语句，不接受外部 SQL，不改候选 v6，不删除任务，也不接入启动或HTTP路由。默认 `mode="verify"` 只核对原始结构及采集原数据指纹；未来协调器获批后才可明确使用 `mode="apply"`。

options 为内部参数：`pristineSchema`、`expectedSchemaSha256`、`evidenceRoot`、`assertWritersStopped`、可选 `journal`。复用原业务账号/库、MySQL5.7、本连接生产锁及零其他业务会话，协调器必须每次实际核实所有写入者停止。原生账号v25、关闭自动创建、无排队/执行/有效租约在第一条 DDL 前检查。不会获取锁、读取凭据、停服务、改并发、自动恢复来源或重放死信。

## 执行与读回

1. 拒绝非原始 autocommit/外键检查状态。通过 `SHOW GRANTS FOR CURRENT_USER` 只解析数据库级或全局 TRIGGER/ALL PRIVILEGES，不能把无权限看到的空触发器列表当成不存在；不回显、保存 GRANT 的账号或认证部分，不授予权限。只具表级授权而无法满足此保守校验时拒绝，不能自行加权。[MySQL5.7 触发器可见性](https://dev.mysql.com/doc/mysql-infoschema-excerpt/5.7/en/information-schema-triggers-table.html)。
2. 重新读取字段、外键、触发器、索引和存储引擎，核对原始字段/关系，拒绝历史字段已存在、半迁移、未知触发器、自动列副作用和索引撞名。所有70步的预期元数据转换先离线编译完成。
3. 复用 `captureTaskCompatibilityPreservation(stage="before")` 保存原有行、归属、证据文件的脱敏指纹。回填字段不是额外任务历史副本。
4. 每条 SQL 前持久化 `started`（序号与SQL SHA），执行一次，重新采集实际元数据，与该步预期结构逐项比较，确认后再写 `verified`。沿用原 `executeMigrationStatement`，本路径 `retryDelaysMs=[]`，DDL 锁错误或回执不明都不自动重试。
5. 最后复用清理组件的严格已安装结构、索引/触发器、回填/归属门禁，再采 `stage="after"` 比较原数据/文件不变，写入 `complete`。不会自动调用永久清理。

`assertTaskHistoryWritersDrained` 与 `assertTaskHistoryCompatibilityInstalled` 仅从既有清理组件抽出复用；不注册新API或改变数据库契约。

## 持久日志和中断

`createTaskCompatibilityJournal(absolutePath)` 使用现有Node文件API：只以 `wx` 新建0600 JSONL，逐条 append + fsync，执行器再读取全日志核对；不覆盖旧文件。路径由未来固定节点协调器明确给定，不能生成新部署目录、业务备份或拉取到别的环境。调用者 finally 必须 close。记录只有操作/SQL/元数据散列和脱敏保全指纹，无商品正文、原数据行或Cookie。

已有日志（完成或中断）一律拒绝自动重跑。即使换空日志，实际结构若已部分迁移也会拒绝。错误的 `completed_steps` / `uncertain_step` 供人工读回定位，不是续跑授权。DDL可能已经提交；不调用 rollback 制造回退假象，也不按缺回执自动重放。应保持写入者停止，重新核实实际结构并经过专门恢复门禁。正式协调器/中断恢复路径尚未接入，因此本地完成不等于正式可运行。

## 本地验证、发布及剩余门禁

`node --test tests/unit/task-compatibility-runner.test.mjs tests/unit/task-cleanup-preservation.test.mjs tests/unit/collection-task-provenance-plan.test.mjs`

新测试用明确的 MySQL 元数据/DDL 模型和真实临时 JSONL 验证编排、70步、每步读回、日志损坏/未持久化、DDL回执丢失、结构漂移及拒绝盲重跑；原真实本地行/FK/事务/文件指纹测试继续执行。**模型不代表 MySQL5.7 DDL、权限、锁、格式规范化或真实吞吐验收**；不可将它报告成已对正式库迁移。临时日志目录由 finally 删除。无新增依赖、生产服务、环境配置或公开API；OpenAPI/.env.example/前端/Python消费端不适用。

本轮仅本地开发和提交，未连接正式库、未发布、未重启、不动Python/1688/AI/并发，候选v6仍false/empty。下一阶段须将执行器接入固定宝塔协调器，核实全写入者停写边界能否符合现有“只重启Node、不动Python”的限制，并完成真实MySQL5.7只读结构/EXPLAIN/容量和同版本业务门禁；具体正式迁移、删除、服务操作仍需放行。不能直接运行旧协调器并据此停Python，也不通过新服务或新数据库绕过验证。

## MySQL 5.7 外键计划拆分（仅本地验证）

正式旧计划在 index=2 的外键替换步骤停止，只记录 started，未记录 verified。后续只读全库目录对照确认：只有 automatic_source_schedules.historical_last_task_id 新增，原外键、索引、列及表集合未变；旧版 Node 经另行授权核验恢复。没有取得原服务端底层错误码，不能把以下已确认的计划兼容缺陷声称为唯一生产根因。

MySQL 5.7 的同一 ALTER 内 DROP/ADD FOREIGN KEY 需要 INPLACE，但开启 foreign_key_checks 时 ADD FOREIGN KEY 只能用 COPY：[ALTER TABLE 官方文档](https://docs.oracle.com/cd/E17952_01/mysql-5.7-en/alter-table.html)、[5.7 官方手册 Foreign Key Operations](https://downloads.mysql.com/docs/refman-5.7-en.pdf#page=2745)。不得关闭外键检查绕过。

本地编译器把每张保留表的外键替换拆为三条：DROP FOREIGN KEY → MODIFY COLUMN → ADD CONSTRAINT。十三张保留表对应前向计划 70→96 条。每条继续沿原持锁会话独立 started/fsync/执行/fence/元数据读回/verified，不能把三条伪装成原子事务。受保护的清理前逆向计划同样拆分，原删除规则及空值属性恢复后，才独立删除历史列；42→81 条。删除后的逆向仍拒绝，不重建已删除任务。

运行器在首条 DDL 和保全采样之前预编译整个计划，并额外拒绝任何混合 DROP/ADD FK ALTER。新计划不修改最终表结构、归属规则、溯源字段、证据指纹或九表清理边界。不新增环境变量、依赖、公开 API、CLI、并发或超时；OpenAPI、env.example、前端、Python 输入不变。

新增 tests/unit/task-provenance-mysql57-fk-plan.test.mjs 覆盖开启外键检查时的文档限制模型、17条引用的分步顺序及逆向恢复顺序；它不是实际 MySQL 执行。原兼容运行器测试继续覆盖真实临时日志、每步元数据、未知回执与禁重放。正式 MySQL 的耗时、容量和整体保全仍须独立核验。

**原073发布与迁移仍暂缓。** 原日志的 statement hash 属于旧70条计划，不能被新96条计划复用、改写或重置。部分 DDL 的显式对账/有审计续跑路径尚需完成；任何缺外键、未知 DDL/COMMIT 或目录差异均不得启动混合运行包或删除任务。本轮不连接正式库、不上传、不控制服务。未来上线必须取得新的具体授权并重新绑定实际源码、清单、计划和预检；不能因本地测试通过自动续跑。

## 中断日志只读对账（不能续跑）

`reconcileTaskCompatibilityJournal` 是现有运行器中的纯同步分析函数；没有 CLI、数据库连接、文件读写、服务控制或正式协调器注册。调用方必须独立传入原日志字节及其预期 SHA、原计划语句及原 schema/forward SHA、初始目录和其预期摘要、待比对目录。不得用新96条计划分析旧70条日志。

它严格核验 begin→started→verified 的连续前缀、每条 SQL SHA、每个 verified 的目录摘要，以及未知尾步骤；拒绝跳号、重复、未知字段/记录、complete 终态、错计划、目录漂移、无效 UTF-8 和不完整尾行。内部诊断边界为日志和目录各8MiB、计划最多1000步、单条语句65536字符；不是业务请求超时、并发或可调运行配置。

只返回已记录的 verified 步数、未知步骤和目录匹配位置。不输出 SQL、before 保全载荷、证据或密钥。始终 `can_resume=false`、`can_purge=false`、`preservation_verified=false`。元数据一致无法证明 UPDATE 回填成功；即使未知 ALTER 的前后目录都匹配，也必须保留 `uncertain_execution=unknown`，不制造完成回执。未知外键删除同样不能授权启动旧版。

本轮通过 SFTP 只读双读实际073兼容日志，SHA保持 d3bb3f5516404c29508cd5f294ce9f1aa3eb79aa4f366fa860c46c0f0499973d；原073源码编译的70条语句与日志 forward SHA逐条绑定。目录来自2026-12-03 15:20 UTC的封存只读采样，不是最新正式结构。初始目录候选仅剔除唯一已确认新增的历史列；原第0、1步目录回执均精确匹配。结果为 verified_steps=2、uncertain_step=2，未知步骤前后目录均吻合，执行状态仍未知。没有把原始日志另存为本地备份，也没有连接业务数据库或修改远端文件。

新增 `node --test tests/unit/task-compatibility-reconciliation.test.mjs` 覆盖上述绑定、异常拒绝和不可变性。合成测试及实际日志的离线对照不能替代新维护边界、当前完整保全、原账本与业务归属重验，亦不能解决已恢复旧版后数据持续变化的问题。真正有审计的重基准/续跑执行器仍待开发和单独放行，原日志不改写、不截断，完整发布继续暂缓。没有新增生产环境变量、配置、公开API/路由、前端/Python输入或依赖，OpenAPI与env.example无需变化。

## 中断后的新审计链提案（仍无执行入口）

`proposeTaskCompatibilityRebase` 只生成离线提案，不创建审计文件、不执行 SQL、不接入正式协调器。仅支持已核实的本项目原70步日志：verified_steps=2、unknown index=2，且未知步骤前后目录完全等价。它重新调用只读对账，绑定新96步计划 SHA；精确限制 automatic_source_schedules 的历史列和外键前缀，不接受其他中断情形。

新旧 ALTER 子句集合必须完全相同，所有回填/触发器等非 ALTER 语句及顺序必须逐字节相同；原70步、新96步，以及从封存现有结构开始的剩余91步，必须得到同一最终目录 SHA。允许描述新计划 index0..4 的“已核实结构采纳候选”，绝不声称这些语句已执行，更不把原未知index2改为成功。新旧日志不能混用，也不能按新计划覆盖旧日志。

输出只含摘要、候选索引和必须重新满足的门禁，不返回 SQL 或保全载荷。当前执行、当前数据匹配、保全、续跑和清理标志始终为 false，调用方传入 authorized/fresh 等字段也不能改变。未来至少需要：新的具体批准、同连接真实停写 fence、当前完整归属、当前完整表定义、全量数据/证据文件保全、历史编号逐字节匹配，以及关联旧日志 SHA 的新追加式审计。编号匹配必须检查当前 automatic_source_schedules 的 last_task_id 与 historical_last_task_id 的 BINARY 空值安全相等；非零差异拒绝采纳，不自动重填或覆盖历史列。

本轮对真实旧日志和封存目录的离线提案得到候选5步、剩余91步，最终目录摘要6622b26ebbb08e0c6284dcfe0a51d29451696bcbb043ce4f460674a46f72865c与原计划一致；原未知执行仍是unknown。目录依然为旧封存采样，不能证明当前结构、数据或业务链已保全。没有正式数据库查询、迁移、清理或服务操作，仅只读SFTP日志。

验证：`node --test tests/unit/task-compatibility-rebase-proposal.test.mjs`，覆盖原073语句摘要绑定、新计划摘要、DDL/回填/触发器变动拒绝、未知DML拒绝、非法执行声明不生效、输入不可变与不输出 SQL。既有兼容、保全、清理及授权会话回归仍必须通过。无新 CLI、生产环境变量、API、前端/Python输入、依赖、数据库结构；OpenAPI与env.example不变，本轮无需重启。真正的新审计续跑执行器尚待确认上述规则后开发，正式发布继续暂缓，不能用这个提案替代执行或完整六项验收。

注意：目录推演只覆盖现有 columns/fks/triggers/indexes/engines 字段，未包含列默认值、FK UPDATE_RULE 等完整定义；提案显式标注此范围，current_table_definition_verified 恒为 false。未来采纳前还必须只读核对完整表定义（含默认值、更新规则及表选项），不能以现有目录摘要替代。

## 2026-12-04 本地执行器进展

用户已确认上述审计规则，仅允许本地开发验证。新程序接口和固定单列保全路径见 [续跑执行器](task-compatibility-rebase-executor.md)。离线提案仍不执行；正式会话/审批/完整定义适配器尚未接入，原日志保持未知，生产操作继续暂缓。
