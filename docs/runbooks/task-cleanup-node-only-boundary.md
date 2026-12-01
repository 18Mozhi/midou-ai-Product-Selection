# 任务清理：Node-only 停写边界（本地守卫，未正式停写）

## 只读实测与结论边界

2026-12-01 北京时间约00:52–00:59，按本项目当前规则，只通过固定 .220 SSH、既有 Windows 凭据引用和已登记 ed25519 指纹检查。未上传文件、写业务库、执行暂停/停止/重启、修改Python/1688/AI或并发。

- 宝塔确认固定网站29、Node/Python项目路径及两条备份任务停用；Node3进程（总管、API、Worker），Python1进程，4101监听。
- 三次独立只读事务：自动调度/规则、排队等待、执行中、浏览器领取、调度/档案有效租约均0；历史任务20,440条仍在，**没有永久清理**。
- Python PID/start_ticks稳定，单线程、无执行子进程、无未知项目进程；待补完成回执及隔离回执均0。
- 归一化LF后，正式Python完整11个模块与当前源码一致。原始字节散列不同是Windows换行差异，不能据此误报运行版本漂移。
- 结合真实进程socket inode与本业务账号可见PROCESSLIST，只输出聚合：API侧7条、Worker4条，Python0、未归属0；不读取/打印SQL正文或Cookie。此范围不是其他DBA账号全局会话证明。
- `release.env` 仍记录旧总管基准SHA，不能把它当成后来单模块更新的完整运行身份；正式放行仍须逐模块核验。

Python领取/心跳/完成通过固定Node回环API；主循环先flush完成回执再领取，有租约才执行Node Playwright子进程。子进程可能写证据，完成API失败也可能写spool，所以“Python没直连MySQL”或“某次租约为零”都不够证明停写。原领取暂停会阻止新领取，Worker维护暂停会阻止新派发，但仍需实际排空。本文结论是**有条件支持Node-only设计**，不是正式停写验收或运行授权。

## 本地实现

`scripts/baota-account-cutover-control.py` 增加纯函数 `verify_node_only_cleanup_observation`，以及内部 `writer_control_source('quiesce_node_only')` / `writer_control_source('activate_node_only', build_sha)`。CLI仍只有只读inspect，旧账号切换流程仍使用原quiesce，不自动切到新分支。

未来固定协调器必须提供实时 `verify_node_only_boundary(phase, previous)` 回调，并用纯函数校验真实采样，而不是手工拼零值。缺回调/身份/备份停用等条件时，一次服务操作也不发生。停止分支只调用宝塔 `NodeModel.stop_project`，启动分支只调用 `NodeModel.start_project`，均不调用Python启动/停止/重启。停止后Node/API/Worker及4101必须全部消失，Python保持同一PID/start_ticks。启动分支另须 `verify_node_only_resume_boundary`、相同已安装SHA、真实健康/账号模式/旧组织路由退役检查，再核对原Python及拥有者；不因此解除暂停或恢复来源。

内部观测包含固定root、observed_at、完整批准Python源码SHA集合、回环API条件、Python身份/线程/子进程、未知进程、spool pending/quarantine/temporary计数、归属后的业务数据库连接计数、原pause_owner，以及停止前四次原口径drain_samples。不是公开API、权限授予或新的环境配置。

- 所有即时观测≤5秒，四次全零样本≤12秒、间隔1.5–4秒、字段及整数类型严格一致，拒绝三次/重复/伪布尔计数。
- 必须持有原领取暂停的同一维护拥有者；所有业务租约和Worker活跃数全零。
- Python完整11模块必须匹配已批准干净源码的归一化SHA；只有一个、单线程、无子进程。来源API只能为已核实回环4101；spool含临时文件均0，不清除回执来凑零。
- 停止前所有业务可见连接须归属已核实Node/API/Worker，Python和未归属均0；停止后非协调会话必须0。随后还须由真正迁移连接取得并持续验证原生产锁，不把该纯函数当作SQL锁。
- 停止后再次核对同一Python和pause_owner；后续每个迁移/清理门禁仍须重采这些条件。失败保持受阻，不自动恢复Node、不碰Python、不去掉别人暂停、不重放回执或死信。

进程启动的秒级btime换算曾误把源码ctime判断为启动后变化；用uptime修正后，11个文件均落在启动时刻±50ms不确定区间。磁盘SHA匹配不能单独证明内存加载版本，正式协调器仍需启动/源码来源证据及全过程存活检查，不将此时间近似当作版本验收。

本轮只测试模拟宝塔动作。没有调用新停止分支，没有创建正式暂停标记。旧协调器会停Python，因此不能用旧入口冒充Node-only发布。

## 验证与剩余工作

`python -B tests/unit/test_baota_account_cutover_control.py`

`python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"`

覆盖新分支只操作Node、缺失/失败探针零动作、后置失败不重启、四次新鲜全零、源码/进程/回执/连接/拥有者漂移，以及原双进程发布的原有行为。模拟测试不代表真实服务停止/恢复或DB迁移通过。

后续仍须接入固定正式协调器的真实探针、源码/包身份、审计、原锁、兼容迁移、Node-only安装及启动读回；不得重用旧全包安装器覆盖Python。实际MySQL5.7权限/结构/EXPLAIN/容量、业务及文件保全、同版本真实采集验收和具体维护窗口/DDL/永久删除授权仍须单独放行。没有新增依赖、生产服务、API、环境变量或并发设置；OpenAPI/.env.example、前端和Python输入契约不适用。本地提交无需重启。
