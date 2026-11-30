# 任务清理：仅 Node 的逐模块安装路径

## 本地实现，尚非可执行正式发布入口

`BaoTaRelease.install_task_cleanup_node_only(database, changes, manifest_sha)` 已接入现有协调器，调用 `baota-account-runtime-install.py` 同名安装函数。必须已有本实例的暂停拥有者、边界身份，以及专用 `kind=task_cleanup_node_only` 会话和 `task_cleanup_fence(identity)`；旧账号数据库会话不满足条件。这个回调必须在原持锁连接上做真实边界、业务保全和结构复核，不能另开 `boundary.collect()` 连接。

安装只消费已验证候选目录 `config/account-release-BUILD/backend` 中明确批准的 Node 编译 `.js/.d.ts`、内部 `.mjs`，以及固定三项源码公开资产（route-catalog.json、env.example、openapi.yaml，见 [仅Node包](task-cleanup-node-package.md)）。每项 `changes[path]` 必须包含 `before`（当前原始字节 SHA256，新增文件为 null）及 `after`，并匹配批准的 manifest 字节散列、build 和文件记录。新增目标必须确实不存在；已有目标不能漂移。不接受删除、相对越界、软链、硬链、依赖、Python、前端、任意源码、真实环境配置或 release.env 路径。

所有文件先预检；每次替换前调用原会话 fence 并再验原字节和候选字节。候选文件落盘后原子移入固定 backend 路径，逐项和最终读取散列。`config/task-node-install-BUILD.jsonl` 仅保存批准散列及 prepared/replace_intent/replaced/installed 元数据，不保存原文件、证据或密钥，不生成备份。日志排他创建、逐行 flush/fsync；候选文件 fsync。**整组文件并非原子事务，也不承诺断电目录项持久化**。异常时保留日志和实际安装状态，停止推进、不重试、不自动恢复服务；未消耗的候选与固定模块需按日志和散列人工核对。

该模块不安装依赖、不调用旧全包安装器、不控制任何服务，也不写共享 `release.env`。返回 `requires_activation_identity=true`，不可直接作为新 build 已启动的证明。尚需完成专用持锁数据库会话和 Node 启动 BUILD_SHA 衔接、完整兼容迁移/保全/清理/审计链，才可能申请同版本维护窗口和正式执行。不能调用旧 installer 或旧 database_session 代替，因为它们会停止或替换 Python。

## 本地验证和使用边界

```powershell
python -B tests/unit/test_baota_account_node_only_install.py
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
```

覆盖真实临时文件的替换与新增、其他运行面原字节保留、散列/路径/碰撞拒绝、同会话 fence 委托、中途失败后部分状态及不重放。Windows 测试仅替代不能表达的 POSIX 权限和 `/proc` 挂载读取；旧安装器挂载拒绝测试保留，不能据此宣称 Linux 正式安装已验收。临时目录自动清理，未运行后台服务。

本轮无公开 API、环境变量、依赖、Python 输入或业务 UI 契约变动，因此 OpenAPI、`.env.example` 和前端消费方无变化。没有可供用户调整的新参数；正式采集管理仍用既有管理员入口。当前无需重启；本地实现不等于允许正式安装或重启。完整六项需求保持未完成，候选 v6 的禁止正式执行及空删除语句不变。
