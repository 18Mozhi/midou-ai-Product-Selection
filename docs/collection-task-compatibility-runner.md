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
