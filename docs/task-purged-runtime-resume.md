# 已清理任务后的运行包续跑

适用状态：旧 task-cleanup 审计已依次确认 completed_postcheck_verified / purge_intent / purged / node_install_intent，但安装器尚未开始写入（无安装日志，完整线上文件清单与旧版逐字节相同）。任务已经清理，禁止再次执行清理或重基；安装意图不能改写成完成。

## 已有运行身份与前置检查

原部署实现明确采用既有 www 身份；正式端实测 UID/GID 为 1001/1001。原新安装器把线上 backend 与 root 私有候选目录错误地一律要求为 root，造成清理后安装失败。本路径不是任意属主豁免：独立受限批准绑定 runtime_owner={user:www,uid:1001,gid:1001}，原生 pwd/grp 再核实该身份；线上 backend 及成员只接受 root 或这一个精确身份。ROOT、config、私有候选仍必须 root，所有目录/文件拒绝组或全局可写、符号链接、跨设备、额外链接和散列漂移。既有文件 UID/GID/模式原样保留，新文件继承已核实父目录身份；不递归 chown，不改线上目录、环境文件、AI 私密目录或 Python 权限。

preflight_task_cleanup_node_install 与实际安装器共用同一只读检查链，检查全部候选/目标文件及父目录。现有完整清理路径也必须在进入数据库动作前先运行它；不能把可预见的目录错误留到提交删除之后。该检查不写文件、不创建安装日志、不连接数据库；协调器单独提供真实停写边界回调。

## 唯一动作与同进程批准

显式入口：scripts/deploy-account-baota.py --task-cleanup-purged-runtime-node-only；必须提供 --expected-previous-sha、--plan-sha256、--task-cleanup-operation、--task-cleanup-operation-sha256、--task-cleanup-approval-sha256、--task-cleanup-purged-runtime-receipt-templates、--task-cleanup-purged-runtime-receipt-templates-sha256。仅沿用 operation-v1 参数结构；拒绝重基/DBA/其他发布动作和混合模板。新的受限 task-purged-runtime-approval-v1 绑定 action=task_purged_runtime_only、真实新协调器 PID/父子关系、窗口、暂停拥有者、Python 身份、现存 www 身份与精确源版本。

预留同一实际进程 → 签发排他批准 → 上传干净远端 main 同版本 Node 包 → 一次 execute 帧。旧6条清理审计、旧 postcheck 批准、26触发器与撤权审计、91条 SQL 回执和两份旧未知日志全按原 SHA 只读保留。专用 DBA 保持 locked/USAGE，仅通过既有原生通道只读复核，不再次授权。

Node 内部只接受 --internal-check-purged-runtime-approval / --internal-approved-purged-runtime-stdio（build / cleanup SHA / runtime SHA）。该模式没有 applyCompatibility 或 purgeHistory 能力。stdin 不能选择动作、表、SQL、凭据、主机或属主。

## 数据与安装门禁

1. 原 pause 文件 SHA/maintenanceId、Python 原 PID/start_ticks/11源码 SHA、四次新鲜停止态 OS/租约/入口/会话全零；不伪造存活 Worker 快照。
2. 原清理已提交审计链严格完整；当前九个执行表必须全空。原 224 表完整原始定义、外键/索引/触发器、已解除的活动关联和必需历史编号仍严格核验。
3. capturePurgedTaskOriginalPreservation 只读使用原历史编号映射回原活动关联字段，剔除迁移新增列；仍捕获真实空执行表，不制造旧任务。comparePurgedTaskOriginalPreservation 将215个保留表的全部原字段、归属账本及所有原证据文件指纹与原 rebase_begin.before 比对，明确不比较已按授权删除的九个执行域。任何差异拒绝安装；不以旧父任务存在为条件，也不写回数据。
4. 对当前完整保留表（包括新增历史上下文字段）和全部文件再取完整基线；安装后在同一个持锁连接做全量比对。此前已确认的事务保全事实保持原审计，不回填旧安装意图。
5. 仅安装 Node 固定运行包、逐文件散列/属主/边界检查和完整版本身份更新。0条DDL、0条业务DML、0次任务删除；无自动重试。失败保留 pause 和审计，不启动旧混合版本。
6. 全量保全和完整安装回执通过、释放连接后，只通过原宝塔路径启动 ai选品 Node；真实健康/权限/Worker四次全零后才解除本次拥有的 pause。相同提交的前端与六项业务验收仍分别执行，运行包启动不代表全部完成。

无新增环境变量、业务 API、数据库结构、并发、Python输入或1688操作；.env.example/OpenAPI不变。这里只修改内部运维生产者/消费者和数据只读验证。没有数据库/证据/文件备份或线上回退副本；本地源码回退验证不能恢复已删除任务。

本地事务对照测试可用 SCOUTOPS_NODE_INSTALL_SOURCE 指向独立源码副本；这是测试专用入口，不是运行配置，不写入 .env.example 或正式环境。
