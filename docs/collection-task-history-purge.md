# 任务历史清理事务组件（本地实现，未接入正式协调器）

## 范围与调用顺序

`scripts/lib/collection-task-history-purge.mjs` 是兼容迁移**完成并读回验证之后**的内部清理组件，不是 CLI、HTTP 路由、自动迁移或发布授权。`runCollectionTaskHistoryPurge(db, options)` 默认 `mode="verify"`，只验证并返回脱敏指纹；只有未来正式协调器在获批后显式调用 `mode="purge"` 才进入删除事务。它不读取凭据、不创建连接、不改候选文件，也不获取、释放锁或启动、停止服务。

options 使用内部调用参数：`pristineSchema` 是原只读结构材料，`expectedSchemaSha256` 必须等于原编译器计算值，`evidenceRoot` 是当前节点本地证据根目录，`assertWritersStopped` 必须由正式协调器每次重新确认所有项目写入者已停止。继续使用本连接的原 `scoutops:account-retirement:production` 锁、业务账号和零其他业务会话校验。**关闭自动创建、领取暂停文件或一张状态回执均不等于全项目停写。** 本轮不接入旧协调器，不因此停 Python；如果当前只允许重启 Node，不能把该授权解释为允许停 Python 或执行永久清理。

正式协调器还须在保全基线之前记录获批的审计意图、核对已安装同版本生产者/消费者、完成 MySQL5.7 EXPLAIN/容量门禁、并一直持有停写边界。组件没有实现这些外部操作，也没有新增权限字段或业务 API。失败时不能自动重启旧写入者。

## 删除前的硬门禁

- 固定 `product_scout`、MySQL5.7、业务账号，外键检查开启，九个执行表均为 InnoDB。
- 实际重新读取外键，严格对应原12条内部关联及17条已改 SET NULL 的留存关联，未知关联拒绝；历史列、可空活动列和查询快照列类型及 ASCII 归属类型按原计划核对。
- 逐条核对兼容触发器正文和三个历史查询索引；执行表有未知触发器则拒绝，不能让 DELETE 偷删业务数据。
- 自动调度、规则保持关闭；排队/等待、执行中或有效租约拒绝。原来源状态、AI、并发和死信不恢复。
- 原回填、四项来源/归属断言全部为零，留存行与物理证据文件可核验。候选 v6 仍为 `production_executable=false`、`deletion_statements=[]`，不得偷偷改标志或把组件完成说成正式可执行。

## 原子删除与保全

`withTaskCleanupPreservationTransaction` 用一个实际读写事务先采全库留存表/原 ID/归属/审计/文件指纹，再执行删除，再在**提交前**重采并核对九表清零。不会在删除中途开启另一个快照或调用会回滚父事务的只读采样函数。

固定顺序：dead letters → browser jobs → scheduler leases → operations → outbox → events → attempts → subqueries → tasks。任务 `replay_of_task_id` 是 RESTRICT 自关联，在同一事务内先解除，不修改留存历史编号或关闭外键检查。逐表 DELETE 的实际数量必须等于基线数量；仅这九张执行表属于删除范围。

任何指纹、文件、数量、归属、锁或停写门禁失败，在提交前回滚 DML；旧任务仍保留。COMMIT 回执丢失时返回 `cleanup_commit_outcome_unknown_do_not_retry`，不能谎称已回滚或自动再删；回滚自身失败则保持未知并继续停写。成功永久删除后没有数据回退承诺，也不创建业务备份或伪造任务。

DDL 与该事务严格分开：兼容 ALTER/TRIGGER 仍由尚待完成、批准的协调路径执行；不能靠事务回滚恢复它们。MySQL5.7 DDL 会隐式提交，外键级联也不会触发子表触发器，故历史字段必须事前回填，不能等删除时补救。[MySQL5.7 隐式提交](https://docs.oracle.com/cd/E17952_01/mysql-5.7-en/implicit-commit.html)、[MySQL5.7 外键](https://docs.oracle.com/cd/E17952_01/mysql-5.7-en/create-table-foreign-keys.html)。

## 本地验证与运维交接

`node --test tests/unit/task-cleanup-preservation.test.mjs tests/unit/collection-task-provenance-plan.test.mjs tests/unit/browser-evidence-preservation.test.mjs`

本地 Node22 内置 SQLite 合成夹具执行真实 RESTRICT/CASCADE/SET NULL、事务回滚、全库留存指纹与实际合成文件 SHA；MySQL元数据和复杂来源断言使用明确适配器，另外保留原直接 SQL 测试。**不代表 MySQL5.7 DDL、锁、权限、元数据可见性、真实吞吐或正式库清理已验收**，不改变生产 Node20。没有新增运行环境变量、依赖、端口或服务；OpenAPI/.env.example 不适用，前端/Python不消费本内部模块。

本轮仅本地提交；未发布、未重启、未停 Python、未改正式库、未恢复来源或重放死信。后续仍须完成兼容迁移执行器、协调器接入、真实读回/容量/同版本业务验收和具体正式迁移及删除授权。部署本组件不等于允许调用它。


## 已执行 SQL 的后置核验续跑

参见 [显式零 SQL 续跑门禁](task-completed-postcheck-continuation.md)。清理后只读核验不要求已删除的父任务存在，但九表全空、活动关联解除、必需历史编号、完整结构和全量结果/证据/审计指纹必须通过。
