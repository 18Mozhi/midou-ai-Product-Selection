# 已完成 SQL、后置核验失败的专用续跑

此路径仅处理原重基日志包含 185 条完整回执：采纳 0..4 的已核实结构、5..95 的 91 对 started/verified、末尾 interrupted 且 uncertain_step=null。原先第 2 步与后续第 5 步的未知历史不改写，原日志不得标为 complete。它不是通用断点重放器。

## 动作与权限

只有 `scripts/deploy-account-baota.py --task-cleanup-completed-node-only` 选择该动作。必须同时给出 `--expected-previous-sha`、`--plan-sha256`、`--task-cleanup-operation`、`--task-cleanup-operation-sha256`、`--task-cleanup-approval-sha256`、`--task-cleanup-completed-receipt-templates`、`--task-cleanup-completed-receipt-templates-sha256`。操作输入沿用 task-cleanup-operation-v1，禁止 rebase_options、DBA 授权参数及混合动作；凭据、主机、SQL执行器不能来自输入。

- 干净实际远端 main 同版本本地编译、Node-only 包、全部文件差集、固定主机指纹不变。
- 新的 task-completed-postcheck-approval-v1 独立授权绑定当前维护窗口、用户授权事件、当前 cleanup 授权、实际协调器 PID/父子关系、Python 原身份、暂停文件原拥有者、原迁移/DBA/撤权/清理审计和结构指纹。
- 先预留同一个真实协调器进程，签发其 PID 绑定回执，上传经核实包后只给该进程一次 execute 帧。不是签发后重启另一个协调器。
- 原专用账号保持 locked/USAGE。仅用已核实的本机原生管理通道只读核实该账号与会话，禁止 GRANT/UNLOCK、业务 root 查询、安全开关变化。业务检查只用 product_scout。
- 不调用迁移、重基或触发器执行器；SQL 执行数必须为 0。Node 内部入口为 `--internal-check-completed-approval` / `--internal-approved-completed-stdio`，精确附带 build、cleanup SHA、post SHA。

## 停写与保全顺序

原 Node 已停机时，严格核对原 pause 文件 SHA/maintenanceId，不伪造 Worker 快照；以四次间隔 2 秒的新鲜 OS、业务会话、入口和租约全零检查采纳原暂停边界。Python PID/start_ticks、11 个源码 SHA、单线程、无子进程/待发送文件等原门禁仍成立。

单一业务连接持有原 advisory lock：原 91 条字节级 SQL 回执和两份未知旧日志 SHA → 当前 224 表完整原始定义（不排序忽略差异）→ 归属及历史字段 → 原 rebase_begin.before 对当前全量业务行/全部证据文件指纹 → 重新核验定义/归属/历史/停写 → 新审计 completed_postcheck_verified。任意差异不进入删除。

随后沿用原完整保全事务：全量清理前指纹、外键开启、九个执行表按原顺序删除、每表影响行数比对、清理后结构与所有活动关联空值及必需历史编号检查、全量结果/证据/溯源/业务审计指纹比对，再 COMMIT。失去 COMMIT 回执保持未知，绝不自动重试。

清理后禁止再要求已经删除的父任务存在：`verify_after_purge` 只读模式严格检查结构/外键/索引/触发器不变、九表为空、所有活动任务关联 NULL、原必填关联的历史编号非空以及浏览器保留证据断言。它不代替前后全量指纹比对，也不能授权删除。会话自行根据真实 purged 状态选择阶段，stdin 不接受阶段字段。

继续原 Node 固定包安装、每段停写/结构/授权栅栏、最终全量保全、释放唯一连接，然后只通过原宝塔路径启动 ai选品 Node，真实 Worker 四次全零和权限/健康检查通过后才移除本次拥有的 pause。前端按相同提交另走原 frontend-only 路径，六项业务验收独立进行，Node-ready 绝不代表六项目标完成。

## 审计与不适用项

新审计、批准和定义放在受限 config/task-completed-BUILD-* 与 task-cleanup-BUILD-*；排他创建、0600、无符号链接、单链接、SHA/读取回执。原日志只读保留。完成 runtime_ready 才追加新的事实，不回填旧未知步骤。

无新增环境变量、网络 API、前端/Python 输入契约或数据库结构，因此 .env.example/OpenAPI 无变更；这是运维内部生产者与消费者的同版本变更。无新增服务、数据库/文件备份或线上回退副本。源码回退仅用于本地验证，不得逆向恢复已清理的任务或删除证据。


## 清理已经提交、安装尚未开始

禁止重跑清理。走[零DDL/DML的运行包续跑](task-purged-runtime-resume.md)，保留旧 purged 事实与未知安装意图，精确绑定原生 www 身份、前置只读安装检查、历史编号只读投影的全量原数据保全，再同版本安装及启动 Node。
