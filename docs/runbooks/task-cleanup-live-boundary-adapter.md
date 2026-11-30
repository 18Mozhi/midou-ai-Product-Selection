# Node-only 清理：真实边界采集与协调器回调

## 已接通的路径（本地提交，未执行正式控制）

`task-cleanup-node-only-probe.mjs` 的 `readTaskCleanupNodeBoundary(db, {coordinatorPid})` 读取固定生产根目录、Linux `/proc`、Python完整11模块LF散列、安全白名单配置、待补/隔离/临时回执数量、原暂停拥有者、实际监听和进程socket归属，以及业务账号可见连接及原自动创建/任务/租约计数。只使用SELECT；不创建暂停、领取任务、发送来源请求、写证据或输出Cookie/令牌。只排除采集器自身及经过直接父进程PID约束的协调父进程，不隐藏任意其他项目写入者。调用者须用原专用只读连接或正在持锁的迁移连接，不另开一个会破坏零其他会话门禁的数据库连接。

`baota-task-cleanup-boundary.py` 的 `NodeOnlyTaskCleanupBoundary` 是真正调用Node探针的适配器，不接受手填零值代替采集：

1. 固定Node20和项目目录，按候选manifest钉住探针SHA；不接受外部任意路径。文件读回后，Node再散列并从冻结字节加载，仅复用固定backend的mysql2依赖。数据库连接上限5秒、单次探针总上限20秒；超时拒绝继续，不改业务任务的超时、重试或并发，也不新增环境开关。
2. 保留原 `BaselineClaimDrain` 的拥有者、同Worker身份、四次完整全零和新鲜心跳。采集真实进程/回执/连接后再调用上轮纯守卫。
3. Node停止前后验证同一Python PID/start_ticks和原pause_owner；启动后先验证新Worker的版本/心跳，再重新四次排空。API健康不能替代Worker门禁。
4. 恢复只能延续本实例已经确认的停止阶段；缺失暂停、身份漂移、积压或来源不匹配均拒绝。没有自动启动/停止Python、恢复来源、重放回执或死信的代码路径。

`BaoTaRelease.prepare_task_cleanup_boundary` 从已经验证的临时候选manifest取得探针SHA并构造适配器；`_panel` 将它实际绑定到 `quiesce_node_only` / `activate_node_only` 两个回调，后者已绑定新的build_sha。未准备适配器时，不能调用新控制分支。旧账号双写入者协调流程、CLI放行和默认quiesce/activate不变。

正式SSH源码封装包含该适配器，受限错误回执只保留 `account_` / `task_cleanup_` 机器码、不回显原始异常或认证材料；现有包的脚本闭包包含探针，避免只改调用方不带消费者。此变动不会使旧全包安装器变为Node-only安装器：**不能运行旧流程覆盖Python**。

## 本轮证据与边界

- 复用 `scheduler/mysql-rank-join-order/PYTHON-PRODUCTION-DEPLOY.json`：此前获批的Python传输修复实际重启后PID969748；本轮仍观测同PID/start_ticks。安装的传输SHA及完整11模块，均匹配不可变提交 `c8e43939db39be95ac0a6f5bc83cfcc4d9491c25`。这是历史启动来源与近期存活/文件读回的组合证据，不是本轮重启。
- 正式端21个Node模块重新散列，全部匹配已保存的逐模块发布回执；不能仅凭旧release.env基准SHA推断所有运行模块版本。
- 新探针源代码通过严格验指纹SSH的stdin在固定节点实际运行，使用业务账号 `START TRANSACTION READ ONLY`，未上传或安装文件。读回Node3/Worker1/Python1；Python无子进程、三类spool数量0；Node/API7与Worker4条可见DB连接，Python/未归属0；调度、规则、排队/执行和采集租约均0。原pause_owner为null，因此**当前实测不满足停止门禁**。
- 没有暂停、重启、发布、DDL、永久删除或真实Cookie读取。磁盘散列与历史回执结合使用，不将近启动ctime估计当成内存版本证明。

## 验证

`node --test tests/unit/task-cleanup-node-only-probe.test.mjs`

`python -B tests/unit/test_baota_task_cleanup_boundary.py`

`python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"`

`python -B tests/unit/test_account_release_package.py`

测试覆盖真实采集器代码的只读操作和无敏感值输出、残余子进程/回执/未知连接的如实返回、软链/PID漂移/错库拒绝；适配器实际文件SHA、候选与固定目录切换、原排空器、Node-only停止/启动回调及factory manifest绑定。测试替代进程模型不能代表真实停写已通过；本轮额外的正式只读探针也不是正式迁移或发布验收。测试临时目录均由finally清理，未启动常驻服务。

## 尚未完成与操作交接

还须完成独立的Node-only运行包安装和持锁数据库会话，把已经完成的兼容执行器、永久清理事务、审计及数据库/文件/索引读回串成同版本正式入口；现有旧 `database_session` 和全包 `install_fixed_runtime` 都仍要求双进程停止，不能直接复用为Node-only。迁移中边界检查应在同一持锁连接使用导出的Node探针，不额外开探针数据库会话。

没有新公开API、环境变量、服务、依赖或Python输入字段；OpenAPI/.env.example不适用。新增的是内部采集器/回调与包闭包，不会自动加载进正式业务进程。本地无需重启；未来仍需干净源码、真实MySQL5.7权限/结构/EXPLAIN/容量、原业务和文件保全及具体维护窗口/迁移/删除放行。完整六项需求尚未完成。
