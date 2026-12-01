# 任务清理：显式授权、独立审计与统一协调

## 交付边界

本轮增加的是内部 Node/Python 发布组件，不是后台公开接口、业务权限变更或正式授权签发器。没有创建正式授权/预检回执，也没有连接业务库、迁移、清理、发布或重启。旧发布默认分支不变；新的 [仅 Node 包与入口](task-cleanup-node-package.md) 已接通，真实干净候选和正式预检仍须完成，不能运行旧全包流程替代。

## 授权与预检必须独立于候选

Node 在读取 stdin 或候选内容前根据内部 CLI 分别绑定 verify、只读 check 或显式 approved-mutation 动作。默认 `--internal-verify-stdio` 不变；绑定中的 `policy`、布尔值或命令不能提权。新动作要求调用方在参数中另行钉住 build 和批准回执 SHA。候选v6的禁止正式执行/空删除语句没有改变。

`verifyTaskCleanupAuthorization` 只读核对固定生产根目录受限 config 中的两类独立回执；不创建它们，也不把测试或 JSON 中的“通过”当作真实验收：

- `task-cleanup-approval-BUILD.json`，`protocol=task-cleanup-approval-v1`：精确 root/build；`actions` 为 compatibility、purge_history、node_only_restart；真实批准者 `approved_by` 和原批准事件 `approval_event_sha256`；UTC `window_start/window_end`；`manifest_sha256`、`schema_sha256`、`account_plan_sha256`、`module_changes_sha256`、`release_before_sha256`、`python_sources_sha256`、`preflight_sha256`；`python_identity` 中原 PID/start_ticks。
- `task-cleanup-preflight-BUILD.json`，`protocol=task-cleanup-preflight-v1`：同 build/schema/manifest、status=passed，mysql57、metadata_visibility、schema、explain、capacity、ownership、retention、maintenance 八项明确通过。每项必须有已检查的真实依据，布尔摘要本身不能证明完成。

两者须为原路径下当前执行身份持有的私有普通文件，单链接、无软链，且字节匹配独立批准的 SHA。批准须在明确窗口内；后续每个 fence 和审计事件再次核对窗口及批准/预检原字节。原 release.env 在创建 mutation policy 时另验字节。这里是既有运维授权的受限传递，不替代用户审批、管理员身份核实或真实 MySQL5.7/容量/证据核验；测试中的 fixture-operator、临时 root 和通过摘要均无正式授权效力。

Python `verify_task_cleanup_approval` 在暂停前调用真实只读 Node 子进程检查它们，并绑定本次实际模块变更摘要。安装后从完整固定 backend 再只读核对窗口，避免从已消耗的候选目录加载缺失模块。独立 Node 检查不连接数据库，不能消费原持锁会话。

## 独立审计与不可重放

`createApprovedTaskCleanupPolicy` 排他创建 `task-cleanup-BUILD-audit.jsonl` 和 `task-cleanup-BUILD-compatibility.jsonl`，仅记批准引用、摘要、执行阶段/计数与兼容步骤，不记录业务行、配置、Cookie或SQL正文。审计按序号/前一条 SHA 链接，逐条写入、fsync并读取原字节；篡改、已有日志、过期或版本不符均拒绝，不截断、删除或复用旧日志。兼容引擎使用第二个真实持久日志，独立于审计。

异常记录 interrupted 及白名单机器原因；未知 COMMIT 保持未知，不写“回滚成功”、不重放。释放锁的次级失败不遮盖原始未知 COMMIT/DDL 错误。日志只证明实际记录的阶段；closed 不表示来源恢复或整个采集管理已验收。审计文件独立于业务表，因此不会在保全指纹之间偷偷修改原安全审计。

## 统一内部协调路径

`coordinate_task_cleanup_release` 已串联真实生产组件（本轮只在本地模型中执行）：

1. 独立批准只读核对，失败不能暂停服务。
2. 建立自身暂停，真实四次全零，仅停止 Node，保持 Python 原身份。
3. 同一个持锁会话：原结构复核 → 带持久日志的兼容迁移 → 全量保留表/证据读回 → 单事务永久清理及九表为空验证。
4. 记录安装意图 → 逐模块 Node 安装 → 完整 backend 与版本身份衔接 → 再读保留数据和九表为空。
5. 成功结束会话并确认锁释放 → 再核批准窗口 → 原 Node-only 启动、账号路由、新 Worker 推进心跳及四零门禁 → 只解除自己的暂停。

任何中途失败均停止推进，不启动旧版或混合包、不重放死信或删除事务、不操作 Python/1688/并发。完整授权操作不能只迁移就报告成功，必须完成清理、安装意图及最终读回。返回仍明确 `collection_management_complete=false`；内部 task_cleanup_complete 仅指该调用实际完成的清理/Node阶段，不能用本地模型返回值签收正式库或完整六项需求。

## 验证与后续

### 已有正式发布日志的连续性

正式入口在上传包或暂停之前额外复用原严格 `verify_public(previous)` 健康门禁，成功后仍核对新版本健康；现有依赖导致的 `degraded` 不能在迁移/永久删除之后才发现，也不作为例外放行。

显式 `--task-cleanup-node-only` 复用原项目文件锁，不再把“已有正常发布日志”直接等同于中断。只有这个显式分支允许锁内检查已有日志；普通账号首次发布仍拒绝已有状态，旧恢复分支不变。

候选在固定暂存区解包之前，协调器只读核对 `config/account-release-state.json`：路径必须规范、私有普通单链接文件、归属当前执行身份、完整 UTF-8/JSONL 且不超过 64KiB；每条保持原 phase/build_sha/plan_sha 结构，最后一条必须精确为本次 previous SHA、原账号计划 SHA 和 `runtime_ready`。只放行已确认的正常终态；部分发布、版本漂移、缺失、异常权限或格式均拒绝，不删除日志或重建历史。上传包本身仍受原预检约束，这一步不签发发布或迁移授权。

独立批准通过后、暂停前，再核对同一份原字节，然后只追加三个真实阶段：`task_cleanup_prepared`；持锁迁移/清理/安装和最终保全读回完成且数据库会话释放后，追加 `task_cleanup_database_verified`；最后只有原 Node-only 启动、Worker/路由/四零及自身暂停解除已通过，才追加新版本的 `runtime_ready`。每次追加前后核对受限文件及精确字节前缀，逐次 fsync/readback，不重写任何旧记录，不产生备份。

这让后续静态发布能读到真实新 Node 身份，而不是继续拿旧版 `runtime_ready` 或把中途失败误当完成。异常/断连/追加回执不明仍停止推进，已有非就绪阶段不能自动重放；[前端同版本全后端校验](account-same-version-frontend.md)、公开健康与六项业务验收仍独立保留，不因日志就绪而跳过。没有新增 CLI 参数、环境变量、公开 API、数据库结构或采集并发配置；只在下一次已授权的正式协调发布时生效，本地修复不需要重启。

```powershell
node --test tests/unit/task-cleanup-approved-policy.test.mjs tests/unit/task-cleanup-node-only-session.test.mjs tests/unit/task-cleanup-node-only-probe.test.mjs tests/unit/task-compatibility-runner.test.mjs tests/unit/collection-task-history-purge.test.mjs
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
python -B tests/unit/test_baota_task_cleanup_boundary.py
python -B tests/unit/test_account_release_package.py
python -B tests/unit/test_baota_account_task_cleanup_journal.py
```

测试使用真实临时文件、排他创建、摘要链、兼容日志与真实 CLI 只读子进程；Windows权限/软链元数据、业务连接和服务操作由显式模型替代。原兼容、保全和清理引擎另跑定向测试。不得称为真实 MySQL5.7迁移/生产发布验收。临时目录和子进程测试后清理，无常驻服务。

无新增依赖、环境变量、数据库结构定义、公开 API、前端或 Python 采集输入；OpenAPI/.env.example不变。新增的只是内部 CLI 与运维元数据协议，已同步生产/消费方、功能图和测试。没有新的用户调节项；当前无需重启。

下一步是仅 Node 包/传输入口及真实只读预检，随后才可提出同版本维护窗口、正式迁移和删除放行；不得自行补造批准事件、签发 passed 回执或发布。完整六项来源/UI/自动开关/清理/1688/Cookie的正式验收继续保留。
