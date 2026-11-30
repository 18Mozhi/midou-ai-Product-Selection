# 任务清理：仅 Node 的专用持锁会话

`BaoTaRelease.task_cleanup_database_session(pristine_schema, schema_sha)` 已连接内部 `serve-task-cleanup-node-only.mjs`。本实例必须先具有原暂停和边界身份；新会话重验已在 stage 时钉住的 manifest 字节散列、build 及所有 backend 文件，临时复用固定 backend 的依赖链接，握手完成后删除该链接。finally 只删除自己尚持有的链接，并关闭本次子进程；不停止或启动生产服务。

会话持有原 `scoutops:account-retirement:production` 锁。每个命令、安装 fence、兼容执行器及清理事务回调都在**同一个 MySQL 连接**检查原锁、其他会话、真实 Node0/Python 同 PID/start_ticks/11文件源版本、暂停拥有者、待补回执0、租约和自动创建0，并重验原121回执、组织退役结构和归属封存计数。不能使用独立 `boundary.collect()` 数据库连接，也不使用旧要求 Python 停止的 account database_session。

`TaskCleanupProcess` 提供 `verify_pristine()`、`verify_retained()` 和 `task_cleanup_fence(identity)`；现有仅 Node 安装器通过这个 fence 接入会话。安装后必须再次 `verify_retained()` 全量比较保留表/证据文件指纹，才能成功 release。意外 EOF、身份漂移、读回失败、部分 DDL 或未知 COMMIT 均不自动重放、启用来源或启动 Node；锁在 finally 释放，不代表服务已安全恢复。

这里的审计回调应写入经批准的独立元数据日志，不能在两次保全快照之间直接修改业务审计表；正式业务审计衔接仍待完成。

内部 `serveTaskCleanupSession` 已连接实际兼容执行器和清理事务：只有调用方显式传入独立的 mutation policy、审计回调及兼容日志，才能走 apply/purge；从绑定或命令内容不能取得授权。默认 policy 禁止修改。**默认 `--internal-verify-stdio` 仍禁止修改；新增独立批准模式及完整协调见 [显式授权与统一协调](task-cleanup-approved-coordination.md)。没有正式批准/预检回执时不能进入该模式。** 新增5秒连接上限、初始绑定1MiB/命令4KiB协议上限，仅用于这次内部维护子进程；不改业务超时、重试和并发，无新增环境变量或依赖。

## 验证

```powershell
node --test tests/unit/task-cleanup-node-only-session.test.mjs tests/unit/task-cleanup-node-only-probe.test.mjs tests/unit/task-compatibility-runner.test.mjs tests/unit/collection-task-history-purge.test.mjs
python -B tests/unit/test_baota_account_task_cleanup_session.py
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
python -B tests/unit/test_account_release_package.py
```

会话测试使用实际协议状态机和锁SQL，替代 Linux进程采集、原回执及迁移引擎来核对同连接与顺序；底层真实兼容/清理引擎另跑原定向测试。Python使用真实临时文件、SHA、消息流，替代子进程、select和Windows无权创建的单个依赖软链。不能据此宣称正式MySQL5.7迁移或Linux生产会话已验收。临时目录finally清理，不启动常驻服务。

## 尚未完成

仍须完成 Node 启动 BUILD_SHA 的受限原字节衔接、同版本完整协调入口、正式 MySQL5.7 权限/结构/EXPLAIN/容量和保全实证，以及具体维护窗口、迁移和删除放行；不能用这个只读CLI代替永久清理授权。共享 `release.env`、候选v6禁止正式执行和空删除语句保持不变。本轮未上传、暂停、重启、改库、删任务或读取真实Cookie。完整六项需求和生产UI/来源/Cookie/1688验收继续保留。

无公开API、前端/Python输入或用户调节项，OpenAPI与`.env.example`无变化。新增内部协议只在本地测试，目前无需重启；未来只能经既有SSH/协调发布与宝塔维护路径执行，不提供直接手工运行命令。
