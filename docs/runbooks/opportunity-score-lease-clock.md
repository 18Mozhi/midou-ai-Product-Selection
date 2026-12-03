# 评分租约：保持同一时间基准

## 已观察的阻塞

正式机 Node 与 MySQL SYSTEM 会话为 America/New_York；采样 UTC 11:24 对应会话 06:24。原 `mysql2` 连接池没有设置 timezone，实际依赖默认 local；评分租约由 Date 参数写入约 06:26，却用 `UTC_TIMESTAMP(3)` 即约 11:24 检查。新领取的 120 秒租约因此立即被判断过期。只读观察有 13 条 leased、最高 421 次尝试；调度返回 `opportunity_score_lease_lost` 并阻挡六项采集改造的严格发布门禁。不是据此推断 AI 离线。

## 最小修复与不变条件

仅修改评分计算与失败结算的两个租约比较：使用调用当时的新 Date 参数，沿用 claim 和 mysql2 同一序列化基准。池等待/行锁后重新取时间，不复用进入函数时的旧时间。仍为严格大于到期时间，并保留 id、商品、规则、触发任务、状态、租约所有者和 attempt_count 条件；过期、错误所有者、错误尝试均不得通过。

不修改系统/MySQL/连接池时区、不换持久化日期格式、不延长租约、不调并发、不重放死信，不自动更新已有任务或其他业务模块。没有新增 API 字段、环境变量或配置项，OpenAPI 与 .env.example 不变。

## 精确恢复阻塞模块

`python -B scripts/deploy-account-baota.py --opportunity-score-clock-only` 从已验证、干净、同远端 main 的来源构建，只替换 `apps/worker/dist/opportunity-scoring-worker.js`，钉住实际旧 SHA。复用原协调器排他锁、原固定模块安装槽（内部历史参数名 admin_ai，不执行 AI 操作）、宝塔对象核验、原子替换及连续四零；仅重启 ai选品 Node，不动 Python/前端/受限配置/数据库/1688。

仅此无迁移单模块修复的前置准入允许刚刚实测的评分 lease_lost 降级：快照必须新鲜，API/Worker 可用，无背压、卡住、其他近期失败或熔断；其他降级全部拒绝。安装后恢复原严格 available 检查，不豁免六项全版本发布、迁移和永久删除门禁。未知安装/重启回执保留原暂停和实际阶段，不盲目重跑或回退。上传包清理兼容宝塔 Python 3.7。SSH 内存加载脚本采用标准库 zlib 压缩并验证完整往返，避免超过主机单参数长度；不落地额外远端脚本。

## 验证与后续

- `node --test tests/unit/opportunity-scoring-clock.test.mjs`：真实评分类与 mysql2 参数序列化，UTC、纽约、上海，有效/过期/等待后到期/错误 owner/错误 attempt；仅合成连接，不连接业务库。
- `npm run build:worker` 后运行 calculation-result-account-owner、primary-source-support、selection-pipeline-completion 回归，保留原归属与失败审计边界。
- `python -B -m unittest discover -s tests/unit -p test_score_clock_release.py`：精确文件、降级准入拒绝、固定 CLI 与原保护器。
- 正式修复后只读观察自然领取的租约与结果，不能把包构建或刚重启后的空告警当作真实任务通过。不手动重放。

修复后必须从同一实际 main 重新打包完整 Node；旧 33aed60a5 包不再是含本修复的最新版。六项来源/UI/自动开关/保全清理/1688/Cookie 验收继续逐项完成，不能用本模块签收整个目标。

正式四零排空后，调度器会因领取暂停把到期队列显示为背压，原健康检查因此误拒绝。仅本单模块路径在 180 秒内、原暂停所有者未变、再次全零且失败/超时计数未增时，允许这一暂停引起的背压；评分错误必须与排空前已验证的同一条回执完全相同。任何活跃任务、其他新错误、计数变化、暂停漂移或超时仍拒绝。首次准入和安装后严格 available 不变；完整迁移/清理门禁不适用此例外。

Node 重启后仍持有领取暂停时，先重新四零、验证新 Worker 零错误、精确模块/原 Python/受保护文件与原暂停归属；只允许暂停本身导致的背压。随后只解除自己的原暂停，再等待严格 available，才创建成功回执。不能在暂停背压存在时提前签收，也不能因这类后置失败再次重启。已安装但缺回执的本次 b652b1ace 实例按完整读回核对收尾，未重装或二次重启。
