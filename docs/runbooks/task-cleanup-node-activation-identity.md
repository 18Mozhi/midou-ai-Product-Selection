# 任务清理：Node 版本身份与安装后启动顺序

## 本地实现，不是正式操作放行

新增 `task_cleanup_node_inventory` 核对固定 backend 全部文件与已钉住的候选 manifest，唯一不遍历的是根 `node_modules` 依赖目录；未知、缺失、漂移、软链、硬链或不可读目录均拒绝。必须包含实际 Supervisor、Worker、依赖锁和维护脚本。不能只凭旧 `release.env` 或少量覆盖模块推断当前全版本，也不自动删除多余文件来使比较通过。

`complete_task_cleanup_node_identity` 只有在完整 Node 包已对应批准版本、原 `release.env` 字节 SHA 和候选配置 SHA 均匹配、原持锁会话 fence 持续通过时才更新版本身份。它只改既有六个公开字段：`BUILD_SHA`、`APP_VERSION`、`RELEASE_SOURCE_LOCAL_SHA`、`RELEASE_SOURCE_REMOTE_SHA`、`RELEASE_SOURCE_REMOTE_BRANCH`、`RELEASE_SOURCE_REPOSITORY`。两端均须为原退休账号结构与0197迁移身份，候选须为同一干净 main 提交。其他行、注释、未知字段和换行逐字节保留；不输出原配置，也不改变采集服务配置、数据库设置、Python 或前端。

仅在受限 config 目录排他创建新配置临时文件，写入/fsync后原子替换原 `release.env`，保留原所有者和权限；不是备份，不保留原配置副本。独立 `task-node-identity-BUILD.jsonl` 排他记录准备、替换意图及完成，只有前后散列、旧/新公开 build 与整包指纹，无未知配置或秘密。异常仅清除本实例实际创建的临时文件，不删除碰撞文件、不重放、不承诺目录项断电持久化。替换后失败保留部分状态及日志，禁止自动启动旧版或混合模块。

## 实际协调顺序

`coordinate_task_cleanup_node_runtime` 是**兼容结构已经安装后的 Node 运行包阶段**，不是迁移、删除或全需求完成入口。调用方须已验证并绑定候选及 Python 边界，依次：

1. 建立本实例暂停，通过真实四零门禁仅停止 Node。
2. 专用数据库会话取得原锁，先验证已安装兼容结构、保留业务与证据。
3. 同连接 fence 保护逐模块安装，再完成上述版本身份。
4. 再次全量读取保留表与文件指纹；验证 release 响应、数据库子进程正常退出和锁释放。
5. `activate_task_cleanup_node_only` 重新核对配置散列及整个 backend，才调用原 Node-only 启动路径。只有真实账号路由、新 Worker 版本/推进心跳、同 Python 身份及连续四零均通过，才解除自己的暂停。

父协调器记录 `task_cleanup_database_released`，未成功结束专用持锁会话不能启动。中途失败不调用旧恢复流程。返回明确包含 `task_cleanup_complete=false`，不把运行包阶段当作永久任务清理完成。

启动消费者仍是原宝塔直接 Node 命令及原 API/Supervisor/Worker 的 `BUILD_SHA`/来源字段，未改命令、服务、端口、超时、并发或配置名。Python 原启动命令只读 product_scout.env，不读取本次更新的 Node release.env。当前本地开发无需重启；只有未来获准正式操作时，才由既有宝塔路径仅启动 Node。

## 验证与未完成项

```powershell
python -B tests/unit/test_baota_account_node_identity.py
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
python -B tests/unit/test_baota_task_cleanup_boundary.py
```

真实临时文件测试覆盖整包核对、精确元数据变更、未知行不泄漏/不改字节、Python/前端/证据/依赖保留、碰撞不删、替换前后失败状态、会话未释放禁止启动及协调顺序。Windows仅替代POSIX权限/chown；启动/会话用显式适配器，不能冒称Linux生产发布或真实采集验收。临时目录自动清理，无常驻进程。

独立元数据审计/兼容日志、显式 mutation 模式与统一内部协调已在 [显式授权与统一协调](task-cleanup-approved-coordination.md) 接通；仅 Node 包/传输入口和正式批准/预检仍未完成，以及正式 MySQL5.7 权限/结构/EXPLAIN/容量、业务归属和证据保全、维护窗口/迁移/删除放行。现有打包数据库入口继续固定只读；候选v6仍禁止正式执行、删除语句仍空。完整六项来源/UI/自动开关/清理/1688/Cookie验收未完成。本轮没有正式读取或写配置、上传、暂停、重启、迁移、删除或重放。

无新增配置字段、环境变量、API、前端或Python输入；OpenAPI与.env.example不变。已有两个Node-only安装/会话说明中的“启动身份待完成”由本说明更新，本地实现不构成发布授权。
